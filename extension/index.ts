import { execFileSync } from "node:child_process";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir, SessionManager } from "@earendil-works/pi-coding-agent";
import { createGestureEditor } from "./editor.ts";
import { WorkspaceLayout } from "./sidebar.ts";
import { RightPanel, type Tab } from "./right.ts";
import { Agents } from "./agents.ts";
import { sideHistory, SideThread } from "./side.ts";
import { SessionsPanel } from "./panel.ts";
import { discardEmptySession, closedScanDir, insertClosed, scanClosed, sessionFileId, type ClosedIndex } from "./closed.ts";
import { readClosedCache, writeClosedCache, type CachedClosedRow } from "./closed-cache.ts";
import { configPath, readConfig, writeConfigExample } from "./config.ts";
import { createNamer, generateSessionTitle } from "./naming.ts";
import { createRowsSource } from "./live.ts";
import { readRecord, readRegistry, registryDir, removeRecord, writeRecord, type RegistryRecord } from "./registry.ts";
import type { SessionRow } from "./types.ts";
import { currentClient } from "./tmux-focus.ts";
import { checkPendingLaunch, parallelWorkspace, presentWorkspace, returnToSource, withResumeLock } from "./workspace.ts";
import { readProcessIdentity } from "./process-identity.ts";
import { stopRegisteredSession } from "./exit.ts";
import { createExitControl, requestInterrupt, type ExitController, type PanelView } from "./exit-control.ts";

/** Run one tmux command, surfacing its stderr as the error message. */
function runTmux(args: string[]): string {
  try {
    return execFileSync("tmux", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr?.trim();
    throw new Error(stderr || `tmux ${args[0]} failed`);
  }
}

export default function (pi: ExtensionAPI) {
  // A worker belongs to its parent, not the list of main workspaces.
  if (process.env.PI_SUBAGENT_ID && process.env.PI_SUBAGENT_SESSION) return;
  const agentDir = getAgentDir();
  const registry = registryDir(agentDir);

  /** This process's own state, mirrored into the registry on every change. */
  const self: RegistryRecord = {
    pid: process.pid,
    processIdentity: readProcessIdentity(process.pid),
    cwd: process.cwd(), state: "idle", updatedAt: Date.now(), pane: process.env.TMUX_PANE,
  };

  let ctx: ExtensionContext | undefined;

  // ── automatic naming ────────────────────────────────────────────────────────
  writeConfigExample(agentDir);
  const maybeName = createNamer({
    pi,
    model: () => readConfig(agentDir).titleModel,
    syncName: () => syncSession(),
    onNamed: (name) => {
      self.name = name;
      publish();
    },
    onBroken: (reason) => {
      if (!ctx?.hasUI) return;
      ctx.ui.notify(`Session naming is off: ${reason}. Fix titleModel in ${configPath(agentDir)}.`, "warning");
    },
  });

  const publish = () => {
    self.updatedAt = Date.now();
    try {
      writeRecord(registry, self);
    } catch {
      // A read-only or missing agent dir must not break the session.
    }
  };

  let exitController: ExitController | undefined;
  let exitGeneration = 0;
  const closeExitControl = () => {
    exitGeneration++;
    self.exitControl = undefined;
    exitController?.close();
    exitController = undefined;
  };
  const openExitControl = () => {
    closeExitControl();
    const generation = exitGeneration;
    void createExitControl({
      target: () => ({ pid: self.pid, sessionFile: ctx?.sessionManager.getSessionFile(), mainRun: self.mainRun,
        idle: Boolean(ctx && self.state === "idle" && canReplace(ctx)) }),
      shutdown: () => ctx?.shutdown(),
      interrupt: () => ctx?.abort(),
      present: view => {
        if (ctx?.mode !== "tui" || !self.pane || view.pane !== self.pane || !view.server ||
            view.server !== process.env.TMUX?.split(",").at(-2)) throw new Error("Not on this tmux server.");
        if (mounted) {
          // A detached workspace can be one poll behind the session we just clicked.
          rowsSource.refresh();
          dock.leftWidth = view.width;
          mounted.restorePosition(view);
          if (view.focusList) dock.focus("left");
          else dock.chat();
          dock.redraw();
          return;
        }
        // Dispatch the registered extension command, never paste into the editor.
        if (!pi.getCommands().some(c => c.name === "sessions" && c.source === "extension")) throw new Error("No sessions command.");
        incoming = view;
        pi.sendUserMessage("/sessions", { expandPromptTemplates: true });
      },
    }).then(controller => {
      if (generation !== exitGeneration) { controller.close(); return; }
      exitController = controller;
      self.exitControl = controller.registration;
      publish();
    }).catch(() => {
      // Socket setup must not prevent Pi from starting. Without a channel,
      // only the existing verifiable Linux registration can authorize exit.
    });
  };

  /** Keep the record's session file and name in step with the real session. */
  const syncSession = (force = false) => {
    const file = ctx?.sessionManager.getSessionFile();
    const record = readRecord(registry, self.pid);
    if (file && record?.sessionFile === file && record.name && record.name !== self.name) pi.setSessionName(record.name);
    const name = ctx?.sessionManager.getSessionName();
    if (force || file !== self.sessionFile || name !== self.name) {
      Object.assign(self, { sessionFile: file, name });
      publish();
    }
  };

  const syncActivity = (force = false) => {
    if (!ctx) return;
    const background = self.mainRun ? undefined : agents.busy ? "Agents" : side?.busy ? "Side" : undefined;
    const state = self.mainRun || background ? "working" : "idle";
    if (!force && self.state === state && self.background === background) return;
    self.state = state;
    self.background = background;
    self.workingSince = state === "working" ? self.workingSince ?? Date.now() : undefined;
    syncSession(true);
  };

  // ── closed index ────────────────────────────────────────────────────────────
  let closedIndex: ClosedIndex | null = null;
  let closedCache: CachedClosedRow[] = [];
  /** The scan in flight, so a second request joins it instead of being dropped. */
  let scanInFlight: Promise<void> | null = null;
  const closedEdits = new Map<string, SessionRow | null>();
  let scanController = new AbortController();
  /** Whether the current closedIndex came from a real scan, not the cache. */
  let fresh = false;

  /** Custom --session-dir indexes must never seed each other. */
  const cachePath = (context: ExtensionContext) => {
    const directory = closedScanDir(context.sessionManager);
    const suffix = directory ? "-" + createHash("sha256").update(directory).digest("hex").slice(0, 16) : "";
    return join(agentDir, "session-panel", "closed-cache" + suffix + ".json");
  };

  const editClosed = (key: string, row: SessionRow | null) => {
    if (!closedIndex) return;
    closedIndex = row ? insertClosed(closedIndex, row) : { ...closedIndex, rows: closedIndex.rows.filter(r => r.key !== key) };
    closedCache = row ? closedCache.map(entry => entry.row.key === key ? { ...entry, row: { ...entry.row, ...row } } : entry)
      : closedCache.filter(entry => entry.row.key !== key);
    if (scanInFlight) closedEdits.set(key, row);
  };

  const runScan = (context: ExtensionContext): Promise<void> => {
    // Refresh callers join the same scan.
    if (scanInFlight) return scanInFlight;
    scanInFlight = (async () => {
      const dir = closedScanDir(context.sessionManager);
      const signal = scanController.signal;
      const result = await scanClosed(dir, closedCache, signal);
      signal.throwIfAborted();
      closedIndex = { rows: result.rows, loadedAt: Date.now() };
      closedCache = result.cache;
      for (const [key, row] of closedEdits) editClosed(key, row);
      fresh = true;
      writeClosedCache(cachePath(context), closedCache);
      rowsSource.refresh();
    })().finally(() => {
      scanInFlight = null;
      closedEdits.clear();
    });
    return scanInFlight;
  };

  // ── rows ────────────────────────────────────────────────────────────────────
  const rowsSource = createRowsSource(() => readRegistry(registry).live, () => closedIndex?.rows, self);

  // ── panel ───────────────────────────────────────────────────────────────────
  let mounted: SessionsPanel | undefined;
  let incoming: PanelView | undefined;
  const dock = new WorkspaceLayout();
  const agents = new Agents();
  let right: RightPanel | undefined;
  let side: SideThread | undefined;
  let status = "";
  const keepWorkspace = () => Boolean(agents.busy || side?.busy || side?.hasContext || right?.hasDraft);
  const canReplace = (context: ExtensionContext) => !self.mainRun && !keepWorkspace() && context.isIdle()
    && !context.hasPendingMessages?.() && !context.ui.getEditorText?.();
  const updateStatus = () => {
    const shown = right?.visible ? right.tab : undefined;
    const next = [side?.busy && shown !== "side" && "Side working · /side",
      agents.pendingOnly && "Agents pending · /subagent"].filter(Boolean).join("  ");
    if (next !== status) {
      status = next;
      ctx?.ui.setStatus?.("workspace-activity", next || undefined);
    }
  };
  const refreshRight = () => {
    updateStatus();
    dock.redraw();
  };
  function newSide(snapshot?: ReturnType<typeof sideHistory>) {
    return new SideThread(() => pi.getActiveTools(), () => {
      syncActivity();
      if (right?.visible && right.tab === "side") dock.redraw();
      else updateStatus();
    }, snapshot);
  }
  function replaceSide(snapshot?: ReturnType<typeof sideHistory>) {
    side?.dispose();
    side = newSide(snapshot);
    right?.resetSide(side);
    syncActivity();
    refreshRight();
  }
  function showRight(context: ExtensionContext, tab: Tab, name?: string) {
    if (context.mode !== "tui") return;
    const thread = side ??= newSide();
    if (dock.has("right")) {
      right?.show(tab, name);
      dock.focus("right");
      return thread;
    }
    void dock.open(context, "right", true, (tui, theme, close) => {
      right ??= new RightPanel(tui, theme, context, thread, agents, dock.chat, refreshRight);
      right.mount(close);
      right.show(tab, name);
      return right;
    }).catch(error => context.ui.notify(String(error), "error"));
    return thread;
  }
  async function showSide(context: ExtensionContext, text = "") {
    if (context.mode !== "tui") return;
    text = text.trim();
    const clear = text === "clear";
    if (clear || /^new(?:\s|$)/.test(text)) {
      const hasContent = side?.hasContext || right?.hasSideDraft || side?.busy;
      if (hasContent && !await context.ui.confirm(clear ? "Clear Side chat?" : "Start a new Side?",
        side?.busy ? "Stop Side and discard its conversation and draft?" : "Discard this Side conversation and draft?")) return;
      if (clear) {
        if (side) replaceSide();
        if (right?.tab === "side") right.hide();
        return;
      }
      // Pin the branch before releasing the old conversation, even for a deferred question.
      replaceSide(sideHistory(context.sessionManager.getBranch()));
      text = text.slice(3).trim();
    }
    const thread = showRight(context, "side");
    if (!thread || !text) return;
    if (thread.busy) {
      context.ui.setEditorText("/side " + text);
      context.ui.notify("Side is busy. Kept your question in Main.", "warning");
      return;
    }
    void thread.ask(context, text);
  }

  // Pi replaces the entire extension instance on resume. Only the new instance
  // may mount the sidebar, using the fresh command context from withSession.
  const resumePanel = (next: ExtensionCommandContext, view: PanelView) => {
    if (next.sessionManager.getSessionFile() !== self.sessionFile) return;
    incoming = view;
    showPanel(next);
  };
  function showPanel(context: ExtensionCommandContext) {
    const focus = !incoming || incoming.focusList === true;
    if (dock.has("left")) { if (focus) dock.focus("left"); return; }
    // A docked sidebar must not hold Pi's command loop while the editor is active.
    void openPanel(context, focus).catch(error => context.ui.notify(String(error), "error"));
  }

  async function openPanel(context: ExtensionCommandContext, focus: boolean): Promise<void> {
    if (context.mode !== "tui") {
      context.ui.notify("The sessions panel needs interactive mode.", "warning");
      return;
    }
    if (!closedIndex) {
      closedCache = readClosedCache(cachePath(context))?.rows ?? [];
      closedIndex = { rows: closedCache.map(entry => entry.row), loadedAt: Date.now() };
    }
    if (!fresh) void runScan(context).catch(() => { /* Keep cached rows; retry on next open. */ });
    rowsSource.refresh();
    const initial = incoming;
    incoming = undefined;
    if (initial) dock.leftWidth = initial.width;
    const view = (focusList: boolean) => ({ width: dock.leftWidth, ...mounted!.position(), focusList });
    await dock.open(context, "left", focus, (tui, theme, close) => {
      const panel = new SessionsPanel({
        rows: () => rowsSource.rows,
        rowsVersion: () => rowsSource.version,
        close,
        focusChat: dock.chat,
        actions: {
          focus: async (row, focusList) => {
            if (row.current) return;
            if (!self.pane || !row.pane) throw new Error("Both sessions need tmux.");
            const record = liveTarget(row);
            await presentWorkspace(self.pane, currentClient(self.pane, runTmux), record, view(focusList), runTmux, scanController.signal);
          },
          reopen: (row, focusList) => withResumeLock(registry, row.sessionFile!, async () => {
            checkClosed(row);
            const position = view(focusList);
            if (self.pane && ctx) checkPendingLaunch(row.sessionFile!, runTmux);
            if (!canReplace(context)) {
              if (!self.pane) throw new Error("Parallel resume needs a root Pi in tmux.");
              return parallelWorkspace({ run: runTmux, registry, agentDir, source: self.pane, row, view: position,
                sessionDir: closedScanDir(context.sessionManager), signal: scanController.signal });
            }
            const finishHandoff = dock.hold();
            try {
              const result = await context.switchSession(row.sessionFile!, {
                withSession: async next => {
                  // Release and remount in one turn, before the next terminal paint.
                  finishHandoff();
                  process.emit("pi-session-panel:resume", next, position);
                },
              });
              if (result?.cancelled) throw new Error("Session switch cancelled.");
            } finally {
              finishHandoff();
            }
          }),
          interrupt,
          exit,
          remove: removeSession,
          rename,
          generateName: (row, signal) => {
            if (row.state === "closed") checkClosed(row);
            return generateSessionTitle(context, row.sessionFile, readConfig(agentDir).titleModel, signal);
          },
          rescan: () => runScan(context),
        },
      });

      mounted = panel;
      if (initial) panel.restorePosition(initial);
      let lastPoll = performance.now();
      let focused = focus;
      const timer = setInterval(() => {
        const width = dock.width("left");
        if (!width) return;
        const now = performance.now();
        if (now - lastPoll >= (focused ? 250 : 1000)) {
          rowsSource.refresh();
          lastPoll = now;
        }
        if (panel.needsRedraw(theme, width, dock.height)) tui.requestRender();
      }, 50);
      return {
        setFocused: value => {
          focused = value;
          if (value) { rowsSource.refresh(); lastPoll = performance.now(); }
          panel.setFocused(value);
        },
        render: (colors, width, height) => panel.render(colors, width, height),
        handleInput: data => panel.handleInput(data),
        pointer: (x, y, wheel, focusOnly) => panel.pointer(x, y, wheel, focusOnly),
        invalidate: () => panel.invalidate(),
        dispose: () => { clearInterval(timer); panel.dispose(); mounted = undefined; },
      };
    });
  }

  // ── actions ─────────────────────────────────────────────────────────────────
  // A cached path can be reused, or reopened between the last poll and a keypress.
  const checkClosed = (row: SessionRow) => {
    if (!row.sessionFile || !row.sessionId || sessionFileId(row.sessionFile) !== row.sessionId) {
      throw new Error("Session file changed or disappeared. Refresh with R.");
    }
    if (readRegistry(registry).live.some(record => record.sessionFile === row.sessionFile)) {
      throw new Error("Session is running again. Refresh with R.");
    }
  };

  const liveTarget = (row: SessionRow) => {
    const record = readRecord(registry, Number(row.key.slice(5)));
    if (!record || record.pane !== row.pane || record.sessionFile !== row.sessionFile ||
        record.exitControl?.token !== row.exitControl?.token || record.exitControl?.endpoint !== row.exitControl?.endpoint) {
      throw new Error("Target changed. Refresh with R.");
    }
    return record;
  };

  // The target owns the turn. Injecting Escape into a pane could interrupt Side or dismiss a dialog.
  const interrupt = (row: SessionRow) => {
    const live = row.current ? self : liveTarget(row);
    if (live.state !== "working" || live.background !== row.background || live.mainRun !== row.mainRun) {
      throw new Error("Activity changed. Refresh with R.");
    }
    if (live.background) {
      if (!row.current || !ctx) throw new Error("Open the workspace to inspect " + live.background + ".");
      showRight(ctx, live.background === "Agents" ? "agents" : "side");
      return;
    }
    if (!live.mainRun) throw new Error("Reload the target Pi before interrupting Main.");
    if (row.current) return ctx?.abort();
    if (!live.exitControl) throw new Error("No control channel. Reload the target Pi.");
    return requestInterrupt(live.exitControl, live, live.mainRun);
  };

  const exit = async (row: SessionRow) => {
    await stopRegisteredSession(registry, row);
    if (discardEmptySession(row.sessionFile)) {
      editClosed(`closed:${row.sessionFile ?? row.key}`, null);
      rowsSource.refresh();
      return;
    }
    // Refresh an existing history entry too; live files are already in the index.
    if (closedIndex) {
      const closed: SessionRow = {
        ...row, current: false,
        state: "closed",
        sessionId: row.sessionFile ? sessionFileId(row.sessionFile) : undefined,
        key: `closed:${row.sessionFile ?? row.key}`,
        updatedAt: Date.now(),
        workingSince: undefined,
        pane: undefined,
        processIdentity: undefined,
        exitControl: undefined,
      };
      editClosed(closed.key, closed);
    }
    rowsSource.refresh();
  };

  const removeSession = (row: SessionRow) => {
    if (!row.sessionFile) throw new Error("This session has no file to delete.");
    if (row.state !== "closed") throw new Error("Only a closed session can be deleted.");
    checkClosed(row);
    unlinkSync(row.sessionFile);
    editClosed(row.key, null);
    rowsSource.refresh();
  };

  const rename = (row: SessionRow, next: string) => {
    if (!row.sessionFile) throw new Error("This session has no file to name.");
    if (row.state === "closed") checkClosed(row);
    if (row.sessionFile === self.sessionFile) pi.setSessionName(next);
    else SessionManager.open(row.sessionFile).appendSessionInfo(next);
    const key = "closed:" + row.sessionFile;
    const history = closedIndex?.rows.find(r => r.key === key);
    if (history) {
      const prefix = (history.sessionId ?? "") + " " + history.name + " ";
      const text = history.searchText;
      const unnamed = (history.sessionId ?? "") + "  ";
      const body = text?.startsWith(prefix) ? text.slice(prefix.length) : text?.startsWith(unnamed) ? text.slice(unnamed.length) : text;
      const searchText = text && (history.sessionId ?? "") + " " + next + " " + body;
      editClosed(key, { ...history, name: next, searchText });
    }
    // Let the target adopt the saved name on its next lifecycle event.
    const pid = Number(row.key.replace("live:", ""));
    if (pid === self.pid) {
      self.name = next;
      publish();
    } else if (Number.isInteger(pid)) {
      const live = readRecord(registry, pid);
      if (live?.sessionFile === row.sessionFile) {
        try {
          writeRecord(registry, { ...live, name: next, updatedAt: Date.now() });
        } catch {
          // Best effort: the file already carries the new name.
        }
      }
    }
    rowsSource.refresh();
  };

  // ── wiring ──────────────────────────────────────────────────────────────────
  pi.registerCommand("side", {
    description: "Open Side or ask a question. Use /side new [question] to branch or /side clear to discard.",
    handler: async (args, context) => showSide(context, args),
  });
  pi.registerCommand("sessions", {
    description: "Manage every running and closed pi session",
    handler: async (_args, commandContext) => showPanel(commandContext),
  });

  pi.on("session_start", (_event, context) => {
    maybeName.cancel();
    scanController = new AbortController();
    ctx = context;
    self.cwd = context.cwd ?? process.cwd();
    self.mainRun = undefined;
    syncActivity(true);
    openExitControl();
    // Naming must not delay startup.
    void maybeName(context);

    if (context.mode !== "tui") return;
    agents.connect(pi, () => {
      syncActivity();
      agents.updateWidget(context.ui);
      right?.update();
      if (!right?.visible) updateStatus();
    }, name => showRight(context, "agents", name));
    process.off("pi-session-panel:resume", resumePanel);
    process.on("pi-session-panel:resume", resumePanel);
    const GestureEditor = createGestureEditor({
      // Only command handlers receive switchSession. Use the same route as /sessions.
      onGesture: editor => {
        if (dock.has("left")) dock.focus("left");
        else editor.onSubmit?.("/sessions");
      },
      consumeHideRepeat: data => right?.consumeHideRepeat(data) ?? false,
      focusRight: () => {
        if (!dock.has("right")) return false;
        dock.focus("right");
        return true;
      },
      panelFocused: () => Boolean(dock.focusedEdge),
    });
    context.ui.setEditorComponent((tui, theme, keybindings) => new GestureEditor(tui, theme, keybindings) as any);
  });

  // Cancel before navigation can replace the naming context.
  const beforeReplace = async () => {
    maybeName.cancel();
    if (keepWorkspace() && ctx?.hasUI && !await ctx.ui.confirm("Replace workspace?", "This will stop its workers and discard Side and unsent drafts.")) {
      return { cancel: true };
    }
  };
  pi.on("session_before_switch", beforeReplace);
  pi.on("session_before_fork", beforeReplace);
  pi.on("session_before_tree", () => { maybeName.cancel(); });
  pi.on("session_tree", (_event, context) => {
    maybeName.cancel();
    void maybeName(context);
  });

  pi.on("before_agent_start", (event, context) => {
    // The prompt that triggered this run is not on the branch yet, so pass it in.
    if (event.messageType !== "user") return;
    syncSession();
    void maybeName(context, event.prompt);
  });

  pi.on("agent_start", () => { self.mainRun = randomUUID(); syncActivity(true); });
  pi.on("agent_settled", () => { self.mainRun = undefined; syncActivity(true); });

  pi.on("session_shutdown", event => {
    if (event?.reason === "quit" && self.pane) {
      try { returnToSource(self.pane, runTmux); } catch { /* Detached or origin already closed. */ }
    }
    if (status) ctx?.ui.setStatus?.("workspace-activity", undefined);
    status = "";
    ctx = undefined;
    agents.dispose();
    side?.dispose();
    side = undefined;
    dock.dispose();
    right = undefined;
    process.off("pi-session-panel:resume", resumePanel);
    closeExitControl();
    scanController.abort();
    maybeName.cancel();
    removeRecord(registry, self.pid);
  });
}
