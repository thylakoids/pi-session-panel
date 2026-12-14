import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, isKeyRepeat, matchesKey, stripTerminalSequences, truncateToWidth, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import { active, type Agents, type AgentRow } from "./agents.ts";
import { isFocusToggle } from "./editor.ts";
import { ConversationView } from "./conversation.ts";
import { formatElapsed } from "./format.ts";
import { spinnerGlyphAt } from "./panel.ts";
import type { ChatLine, SideThread } from "./side.ts";

export type Tab = "side" | "agents";
const clean = (s: string) => stripTerminalSequences(s).replace(/[\r\n\t]+/g, " ");
const icons = { starting: "◌", waiting: "?", finishing: "…", failed: "!", done: "✓", interrupted: "■" };
const pad = (s: string, n: number) => s + " ".repeat(Math.max(0, n - visibleWidth(s)));

/** One sidebar per Main. Never bind an in-progress gesture or an approval to a new launch. */
export class RightPanel {
  tab: Tab = "side";
  private focused = false;
  private close?: () => void;
  private hiddenByCtrlD = 0;
  private side: SideThread;
  private readonly agents: Agents;
  private readonly main: () => void;
  private readonly changed: () => void;
  private readonly createView: (submit: (s: string) => void) => ConversationView;
  private sideView: ConversationView;
  private readonly drafts = new Map<string, ConversationView>();
  private selected?: string;
  private selectedName?: string;
  private readonly answers = new Map<string, ConversationView>();
  private detail = false;
  private first = 0;
  private followSelection = true;
  private hits = new Map<number, string>();
  private lines: ChatLine[] = [];
  private historyId?: string;
  private loadedTerminal = false;
  private reading = false;
  private dirty = false;
  private sending = false;
  private error = "";
  private confirm?: string;
  private replying?: { id: string; requestId: string; index: number; input: ConversationView };
  private pastedTo?: ConversationView | null;
  private width = 0;
  private timer?: ReturnType<typeof setInterval>;
  private readonly ctx: ExtensionContext;

  constructor(tui: TUI, theme: Theme, ctx: ExtensionContext, side: SideThread, agents: Agents,
    main: () => void, changed: () => void) {
    this.ctx = ctx;
    this.side = side;
    this.agents = agents;
    this.main = main;
    this.changed = changed;
    this.createView = submit => new ConversationView(tui, theme, submit);
    this.sideView = this.createView(text => void this.side.ask(ctx, text));
  }

  resetSide(thread: SideThread) {
    this.side = thread;
    this.sideView = this.createView(text => void thread.ask(this.ctx, text));
    if (this.tab === "side") this.pastedTo = undefined;
    this.confirm = undefined;
  }
  get hasSideDraft() { return this.sideView.hasDraft; }
  get hasDraft() {
    return this.sideView.hasDraft || [...this.answers.values(), ...this.drafts.values()].some(d => d.hasDraft);
  }
  get visible() { return Boolean(this.close); }
  private get row() { return this.agents.rows.find(row => row.id === this.selected); }
  private get view() {
    if (this.tab === "side") return this.sideView;
    if (this.replying) return this.replying.input;
    return this.row && this.drafts.get(this.row.name);
  }
  private get composer() {
    if (this.tab === "side") return this.sideView;
    const row = this.row;
    if (!this.detail || !row || row.readOnly) return;
    if (!row.question) return this.drafts.get(row.name);
    if (row.question.method === "input" || row.question.method === "editor") return this.replying?.input;
  }
  // Legacy terminals do not report key-up. Keep a repeated Ctrl+D from quitting Main.
  consumeHideRepeat(data: string) {
    if (!this.hiddenByCtrlD || isKeyRelease(data)) return false;
    if (matchesKey(data, "ctrl+d") && (isKeyRepeat(data) || performance.now() - this.hiddenByCtrlD < 500)) {
      this.hiddenByCtrlD = performance.now();
      return true;
    }
    this.hiddenByCtrlD = 0;
    return false;
  }
  hide() { this.close?.(); }
  mount(close: () => void) { this.hiddenByCtrlD = 0; this.close = close; return this; }
  dispose() {
    this.close = undefined;
    this.pastedTo = undefined;
    this.setFocused(false);
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.lines = [];
    this.historyId = undefined;
    this.changed();
  }
  setFocused(value: boolean) {
    this.focused = value;
    this.confirm = undefined;
    if (this.view) this.view.editor.focused = value && Boolean(this.composer);
  }
  invalidate() {
    this.sideView.invalidate();
    for (const v of this.drafts.values()) v.invalidate();
    this.replying?.input.invalidate();
  }
  show(tab: Tab, name?: string) {
    this.tab = tab;
    this.replying = undefined;
    this.confirm = undefined;
    this.error = "";
    if (tab === "agents") {
      const requested = this.agents.rows.find(row => row.name === name);
      this.choose(requested ?? this.row ?? this.agents.rows.find(active) ?? this.agents.rows[0], Boolean(requested));
    }
    this.update();
  }
  private choose(row: AgentRow | undefined, detail: boolean) {
    this.followSelection = true;
    if (this.selected !== row?.id) {
      this.lines = [];
      this.historyId = undefined;
      this.replying = undefined;
      this.error = "";
      this.selected = row?.id;
      this.selectedName = row?.name;
    }
    this.confirm = undefined;
    this.detail = detail && !!row;
    if (row && !this.drafts.has(row.name)) {
      this.drafts.set(row.name, this.createView(text => this.send(text)));
    }
  }
  update() {
    for (const id of this.answers.keys()) {
      if (!this.agents.rows.some(row => row.question?.id === id)) this.answers.delete(id);
    }
    if (this.replying && (this.row?.id !== this.replying.id || this.row?.question?.id !== this.replying.requestId)) this.replying = undefined;
    if (this.confirm && (!this.row || !active(this.row))) this.confirm = undefined;
    if (!this.close) return;
    if (this.tab === "agents") {
      if (!this.row) {
        const replacement = this.agents.rows.find(r => r.name === this.selectedName);
        this.choose(replacement ?? this.agents.rows.find(active) ?? this.agents.rows[0], Boolean(replacement && this.detail && this.sending));
      }
      void this.load();
    }
    const animate = this.tab === "agents" && this.agents.rows.some(active);
    if (animate && !this.timer) this.timer = setInterval(this.changed, 120);
    if (!animate && this.timer) { clearInterval(this.timer); this.timer = undefined; }
    this.changed();
  }
  private async load() {
    if (this.reading) { this.dirty = true; return; }
    const id = this.selected, feed = this.agents.feed;
    if (!id || !feed || (this.historyId === id && this.row && !active(this.row) && this.loadedTerminal)) return;
    const terminal = !!this.row && !active(this.row);
    this.reading = true;
    try {
      const lines = await feed.history(id);
      if (this.close && this.selected === id && this.tab === "agents") {
        this.lines = lines.map((line, i) => {
          const old = this.lines[i];
          return old?.kind === line.kind && old.text === line.text ? old : line;
        });
        this.loadedTerminal = terminal;
        this.historyId = id;
      }
    } catch (e) { if (id === this.selected) this.error = String(e); }
    finally {
      this.reading = false;
      this.changed();
      if (this.dirty && this.close && this.tab === "agents") { this.dirty = false; void this.load(); }
    }
  }
  private async action(id: string, run: () => Promise<void>, text?: string) {
    if (this.sending || this.selected !== id) return;
    const draft = this.view;
    this.sending = true;
    this.error = "";
    try { await run(); }
    catch (error) {
      if (draft && text && !draft.hasDraft) draft.editor.setText(text);
      if (id === this.selected) this.error = String(error);
      else this.ctx.ui.notify(String(error), "error");
    } finally { this.sending = false; this.update(); }
  }
  private send(text: string) {
    const row = this.row, feed = this.agents.feed;
    if (!row || !feed) return;
    void this.action(row.id, () => feed.send(row.id, text, row.state === "interrupted"), text);
  }
  private startReply(row: AgentRow) {
    const q = row.question!;
    let input = this.answers.get(q.id);
    if (!input) {
      input = this.createView(s => this.answer(s));
      if (q.method === "editor" && q.message) input.editor.setText(q.message);
      this.answers.set(q.id, input);
    }
    this.replying = { id: row.id, requestId: q.id, index: 0, input };
  }
  private answer(value: string | boolean | null) {
    const reply = this.replying, feed = this.agents.feed;
    if (!reply || !feed || this.row?.question?.id !== reply.requestId) return;
    void this.action(reply.id, async () => {
      await feed.respond(reply.id, reply.requestId, value);
      this.answers.delete(reply.requestId);
      if (this.replying === reply) this.replying = undefined;
    }, typeof value === "string" ? value : undefined);
  }
  private stop() {
    const row = this.row;
    if (!row || !active(row) || this.sending || row.state === "finishing") return;
    this.followSelection = true;
    if (this.confirm !== row.id) { this.confirm = row.id; return; }
    this.confirm = undefined;
    void this.action(row.id, () => this.agents.feed!.interrupt(row.id));
  }
  private move(delta: number) {
    const rows = this.agents.rows;
    const i = rows.findIndex(r => r.id === this.selected);
    this.choose(rows[Math.max(0, Math.min(rows.length - 1, i + delta))], false);
    this.update();
  }
  pointer(x: number, y: number, wheel = 0, focusOnly = false) {
    this.confirm = undefined;
    const hit = this.hits.get(y);
    if (wheel) {
      if (hit && !this.replying) {
        this.followSelection = false;
        this.first += Math.sign(wheel);
      }
      else this.view?.scroll(wheel);
      return;
    }
    if (y === 0) {
      if (focusOnly) return;
      if (x >= this.width - 3) { this.hide(); return; }
      if (this.tab !== "side" && x >= 2 && x <= 10) this.show("side");
      else if (this.tab !== "agents" && this.agents.feed && x >= 13 && x < 13 + ("Agents " + this.agents.rows.length).length) this.show("agents");
      return;
    }
    if (hit) {
      const row = this.agents.rows.find(r => r.id === hit);
      if (row && (!focusOnly || row.id !== this.selected)) { this.choose(row, !focusOnly); this.update(); }
    } else if (!focusOnly && this.tab === "agents" && this.row) this.detail = true;
  }

  handleInput(data: string) {
    if (isKeyRelease(data)) return;
    const view = this.view, composer = this.composer;
    if (this.pastedTo !== undefined || data.includes("\x1b[200~")) {
      this.confirm = undefined;
      this.pastedTo ??= composer ?? null;
      this.pastedTo?.editor.handleInput(data);
      if (data.includes("\x1b[201~")) this.pastedTo = undefined;
      return;
    }
    const row = this.row;
    if (isKeyRepeat(data) && (matchesKey(data, "tab") || matchesKey(data, "return"))) return;
    if (isFocusToggle(data)) { if (!isKeyRepeat(data)) this.main(); return; }
    if (matchesKey(data, "escape")) {
      if (isKeyRepeat(data)) return;
      if (this.confirm) this.confirm = undefined;
      else if (this.tab === "agents" && this.replying) this.replying = undefined;
      else if (this.tab === "side" && this.side.busy) this.side.stop();
      return;
    }
    // Empty composers exit the pane, never the thread. In text Ctrl+D stays Delete.
    const list = this.tab === "agents" && !this.detail;
    const exit = !composer?.hasDraft && matchesKey(data, "ctrl+d");
    if (exit || (list && matchesKey(data, "q"))) {
      if (isKeyRepeat(data)) return;
      if (exit) this.hiddenByCtrlD = performance.now();
      this.hide();
      return;
    }
    if (matchesKey(data, "ctrl+c")) {
      if (isKeyRepeat(data)) return;
      if (composer?.hasDraft) { this.confirm = undefined; composer.editor.setText(""); }
      else if (this.replying) this.answer(null);
      else if (this.tab === "side") { if (this.side.busy) this.side.stop(); }
      else if (this.detail) this.stop();
      return;
    }
    if (this.tab === "agents" && this.detail && !this.replying && matchesKey(data, "shift+tab")) {
      this.confirm = undefined;
      this.detail = false;
      return;
    }
    if (matchesKey(data, "tab") && this.agents.feed && !this.replying && !composer?.hasDraft) {
      this.show(this.tab === "agents" ? "side" : "agents"); return;
    }
    if (list && matchesKey(data, "x")) {
      if (!isKeyRepeat(data)) this.stop();
      return;
    }
    this.confirm = undefined;
    if (matchesKey(data, "left") && !composer?.hasDraft) { if (!isKeyRepeat(data)) this.main(); return; }
    if (matchesKey(data, "pageUp")) { view?.scroll(-view.page); return; }
    if (matchesKey(data, "pageDown")) { view?.scroll(view.page); return; }
    if (this.tab === "agents") {
      if (!row || this.sending) return;
      const q = row.question;
      if (this.replying && q) {
        const choices = q.method === "confirm" ? [false, true] : q.options;
        if (choices?.length) {
          if (matchesKey(data, "up")) this.replying.index = Math.max(0, this.replying.index - 1);
          if (matchesKey(data, "down")) this.replying.index = Math.min(choices.length - 1, this.replying.index + 1);
          if (matchesKey(data, "return") && !isKeyRepeat(data)) this.answer(choices[this.replying.index]!);
          return;
        }
      } else if (!this.detail) {
        if (matchesKey(data, "up") || matchesKey(data, "k")) this.move(-1);
        if (matchesKey(data, "down") || matchesKey(data, "j")) this.move(1);
        if (matchesKey(data, "return") || matchesKey(data, "right")) {
          this.detail = true;
          if (q) this.startReply(row);
        }
        return;
      } else if (row.readOnly) return;
      else if (q) {
        if (matchesKey(data, "return") && !isKeyRepeat(data)) this.startReply(row);
        return;
      }
    }
    if (composer) {
      composer.editor.disableSubmit = this.tab === "side" ? this.side.busy : this.sending;
      composer.editor.handleInput(data);
    }
  }

  private list(theme: Theme, inner: number, height: number) {
    const rows = this.agents.rows;
    if (!rows.length) return [theme.fg("dim", "No agents in this workspace.")];
    const stride = height < 19 ? 1 : 2;
    const count = Math.min(rows.length, Math.max(1, Math.floor(height / (3 * stride))));
    const selected = Math.max(0, rows.findIndex(r => r.id === this.selected));
    if (this.followSelection) this.first = Math.min(selected, Math.max(this.first, selected - count + 1));
    this.first = Math.max(0, Math.min(rows.length - count, this.first));
    const result: string[] = [];
    const now = Date.now();
    for (const row of rows.slice(this.first, this.first + count)) {
      const chosen = row.id === this.selected;
      const glyph = row.question ? "?" : row.state === "running" ? spinnerGlyphAt(now) : icons[row.state];
      const status = row.question ? "input" : row.state === "running" ? formatElapsed(now - row.startedAt) : row.state;
      const color = row.state === "failed" ? "error" : row.question || row.state === "waiting" ? "warning" : active(row) ? "accent" : "muted";
      const prefix = chosen && !this.detail && this.focused ? "❯ " : "  ";
      const name = truncateToWidth(clean(row.name), Math.max(1, inner - 5 - status.length), "…");
      const line = pad(prefix + theme.fg(color, glyph) + " " + (chosen ? theme.bold(name) : name), inner - status.length) + theme.fg(color, status);
      const info = row.question?.title || row.detail || row.task || row.model || "";
      const lines = stride === 1 ? [line] : [line, theme.fg("muted", "    " + clean(info))];
      for (const text of lines) {
        this.hits.set(2 + result.length, row.id);
        const full = truncateToWidth(text, inner, "…", true);
        result.push(chosen ? theme.bg(this.focused && !this.detail ? "selectedBg" : "customMessageBg", full) : full);
      }
    }
    return result;
  }

  render(theme: Theme, width: number, height: number): string[] {
    const inner = Math.max(1, width - 3);
    this.width = width;
    this.hits.clear();
    const agents = this.tab === "agents";
    const row = agents ? this.row : undefined;
    const tab = (s: string, on: boolean) => on ? theme.fg(this.focused ? "accent" : "muted", theme.bold(s)) : theme.fg("dim", s);
    const tabs = tab("Side chat", !agents) + (this.agents.feed ? "  " + tab("Agents " + this.agents.rows.length, agents) : "");
    const controls = theme.fg("muted", "  ›");
    const lines = [pad(tabs, inner - visibleWidth(controls)) + controls, theme.fg("borderMuted", "─".repeat(inner))];
    if (agents && !this.replying) lines.push(...this.list(theme, inner, height));
    const view = this.view;
    const q = row?.question;
    const reply = agents && q && this.replying?.requestId === q.id ? this.replying : undefined;
    const choices = q?.method === "confirm" ? ["Deny", "Allow"] : q?.options;
    const compose = Boolean(this.composer);
    const draft = compose && view?.hasDraft;
    if (view) view.editor.focused = compose && this.focused;
    let hint = "", info = "";
    if (agents) {
      if (row) {
        const position = (this.agents.rows.indexOf(row) + 1) + "/" + this.agents.rows.length;
        lines.push(theme.fg("borderMuted", "─".repeat(inner)), theme.bold(clean(row.name)) + theme.fg("dim", "  " + position));
        if (q && !reply) lines.push(theme.fg("warning", clean(q.title)));
        info = [row.workflow ? "workflow" : "worker", row.model].filter(Boolean).join(" · ");
      }
      hint = !this.focused ? "Ctrl+/ agents"
        : this.confirm && this.confirm === row?.id ? (this.detail ? "Stop agent? Ctrl+C again" : "Stop agent? x again") + " · Esc cancel"
        : this.sending ? "Sending…" : reply ? (draft ? "Enter reply · Ctrl+C clear" : "Enter reply · Ctrl+C decline")
        : !row ? "Tab side · q hide" : q ? (this.detail ? "Enter to answer · ⇧Tab list" : "Enter to answer · ↑↓ select")
        : !this.detail ? "↑↓ select · Enter chat · q hide"
        : row.readOnly ? "Read-only history · ⇧Tab list"
        : row.state === "interrupted" ? "Enter resumes interrupted agent"
        : (active(row) ? "Enter steer" : "Enter resume") + (draft ? " · Ctrl+C clear" : active(row) ? " · Ctrl+C stop" : "") + " · ⇧Tab list";
    } else {
      hint = !this.focused ? (this.side.busy ? "Working…  Ctrl+/ side" : "Ctrl+/ side")
        : this.side.busy ? "Esc stop · Ctrl+/ main"
        : draft ? "Ctrl+/ main · Ctrl+C clear" : "Ctrl+/ main · Ctrl+D hide";
      info = [this.side.model ?? this.ctx.model?.id, this.side.thinking ?? this.ctx.thinkingLevel].filter(Boolean).join(" · ");
    }
    const room = height - lines.length - 2;
    if (room > 0 && view) {
      const empty = agents ? [theme.fg("dim", this.historyId === row?.id ? "No messages yet." : "Loading…")]
        : ["", theme.fg("muted", "Ask about this conversation."), "", theme.fg("dim", "Answers stay here.")];
      let messages = agents ? this.lines : this.side.lines;
      if (q && reply) {
        messages = [{ kind: "user", text: q.title + (q.message ? "\n" + q.message : "") }];
        if (choices?.length) {
          const i = reply.index;
          const count = Math.min(5, choices.length, Math.max(1, room - 4));
          const first = Math.max(0, Math.min(i - Math.floor(count / 2), choices.length - count));
          messages.push({ kind: "tool", text: "↑↓  " + (i + 1) + "/" + choices.length });
          for (const [offset, option] of choices.slice(first, first + count).entries()) {
            const selected = first + offset === i;
            const label = selected ? clean(option) : truncateToWidth(clean(option), Math.max(1, inner - 2), "…");
            messages.push({ kind: "tool", text: (selected ? "❯ " : "  ") + label });
          }
        }
      }
      lines.push(...view.render(theme, inner, room, messages, empty, compose));
      if (view.remaining) info = "↓ " + view.remaining + " more";
    }
    while (lines.length < height - 2) lines.push("");
    const warning = Boolean(this.confirm || this.error);
    lines.push(theme.fg(warning ? "warning" : "dim", clean(this.error || hint)), theme.fg("dim", clean(info)));
    const divider = theme.fg(this.focused ? "accent" : "borderMuted", "│");
    return lines.slice(0, height).map(line => truncateToWidth(divider + " " + line, width, "", true));
  }
}
