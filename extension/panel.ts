import { decodeKittyPrintable, Input, isKeyRepeat, matchesKey, truncateToWidth as truncateGraphemes, visibleWidth, wrapTextWithAnsi, type KeyId } from "@earendil-works/pi-tui";
import { sameRows, type SessionRow, type SessionState } from "./types.ts";
import { formatAge, formatElapsed, padEndVisible, shortCwd, spinnerGlyphAt } from "./format.ts";
import { matchSearch, parseSearch } from "./search.ts";

/** Avoid grapheme segmentation for text that already fits. */
function truncateToWidth(text: string, width: number, ellipsis = ""): string {
  if (visibleWidth(text) <= width) return text;
  return truncateGraphemes(text, width, ellipsis);
}

export interface PanelActions {
  /** Generate an editable rename draft; never save it automatically. */
  generateName?(row: SessionRow, signal: AbortSignal): Promise<string>;
  /** Jump to the tmux pane. Only meaningful for live rows that live in tmux. */
  focus(row: SessionRow, focusList: boolean): void | Promise<void>;
  /** Interrupt the displayed Main turn or inspect background work. */
  interrupt(row: SessionRow): void | Promise<void>;
  /** Ask the session to exit cleanly. */
  exit(row: SessionRow): void | Promise<void>;
  /** Delete the JSONL on disk. */
  remove(row: SessionRow): void | Promise<void>;
  /** Resume a closed session in this Pi instance. */
  reopen(row: SessionRow, focusList: boolean): void | Promise<void>;
  rename(row: SessionRow, next: string): void | Promise<void>;
  /** Rescan the closed section from disk. */
  rescan(): void | Promise<void>;
}

export interface PanelOptions {
  rows(): SessionRow[];
  /** Immutable sources can skip the full comparison until this revision changes. */
  rowsVersion?(): number;
  actions: PanelActions;
  focusChat?(): void;
  close(): void;
}

/** Gap between two help columns: wide enough that they read as separate. */
const HELP_GAP = 4;

type Section = SessionState;
const SECTIONS: Section[] = ["working", "idle", "closed"];

const WIDE_INNER = 53; // 57 columns including margins and divider.
const FILTERS = ["All", "Live", "Closed"] as const;
const TITLE_COLORS = ["syntaxKeyword", "syntaxString", "syntaxVariable", "syntaxNumber", "syntaxType", "syntaxFunction"];

// Stable across sorting, rename and reopening. Only hash visible titles.
function titleColor(row: SessionRow): string {
  let hash = 2166136261;
  for (const char of row.sessionFile || row.sessionId || row.key) hash = Math.imul(hash ^ char.codePointAt(0)!, 16777619);
  return TITLE_COLORS[(hash >>> 0) % TITLE_COLORS.length]!;
}

/** Age shown on the right of a row. Working counts to the second, the rest coarsely. */
function ageOf(row: SessionRow, at = Date.now()): string {
  return row.state === "working"
    ? formatElapsed(at - (row.workingSince ?? row.updatedAt))
    : formatAge(row.updatedAt, at);
}

interface Node {
  kind: "header" | "row";
  section: Section;
  row?: SessionRow;
  id: string;
  position: number;
  index: number;
}

type RowNode = Node & { row: SessionRow };

function sameTarget(a: SessionRow, b: SessionRow): boolean {
  return a.key === b.key && a.sessionId === b.sessionId && a.sessionFile === b.sessionFile && a.processIdentity === b.processIdentity;
}

function createInput(value = "", prompt = "❯ "): Input {
  const input = new Input({ prompt });
  input.focused = true;
  input.setValue(value);
  input.handleInput("\x05"); // Start editing at the end using Input's public API.
  return input;
}

/** Uppercase aliases keep the displayed shortcuts while matching typed shift keys. */
type PanelKey = KeyId | "G" | "R";

interface PanelCommand {
  keys: PanelKey[];
  action: string;
  run(data: string): void | Promise<void>;
  /** True uses normal priority; numbers put primary actions first. */
  footer?: boolean | number;
  primaryKeys?: number;
  label?: string;
  fallback?: boolean;
}

const KEY_LABELS: Record<string, string> = {
  up: "↑", down: "↓", left: "←", right: "→", return: "enter", escape: "esc",
  pageUp: "pgup", pageDown: "pgdn",
};

function commandKey(command: PanelCommand, compact = false): string {
  const keys = compact ? command.keys.slice(0, command.primaryKeys) : command.keys;
  return command.label ?? keys.map((key) => KEY_LABELS[key] ?? key).join("/");
}

function bindingMatches(data: string, key: PanelKey): boolean {
  const keyId: KeyId = key === "G" ? "shift+g" : key === "R" ? "shift+r" : key;
  return (key.length === 1 && (data === key || decodeKittyPrintable(data) === key)) ||
    (key === "return" && (data === "\r" || data === "\n")) ||
    matchesKey(data, keyId);
}

export class SessionsPanel {
  private readonly options: PanelOptions;
  private selected?: RowNode;
  private focusVersion = 0;
  private query = "";
  private filter = 0;
  private focused = true;
  private hits = new Map<number, SessionRow>();
  private tabHits: { start: number; end: number; filter: number }[] = [];
  private scroll: "follow" | "wheel" | "reveal" = "follow";
  private browse?: { selected?: RowNode; start: number; scroll: "wheel" | "follow" };
  private searchInput = createInput();
  private searching = false;
  private confirmation: SessionRow | null = null;
  /** The rename draft and its caret, which the arrows move like any text field. */
  private rename: { row: SessionRow; input: Input; generation?: AbortController } | null = null;
  private help = false;
  /** First visible row of the key list, for panels too short to show it all. */
  private helpScroll = 0;
  /** Whether the key list is taller than the panel, so the hint can say j/k scrolls. */
  private helpOverflow = false;
  private revision = 0;
  private windowStart = 0;
  private error: string | null = null;
  private gDeadline = 0;
  private busy: string | null = null;
  private disposed = false;
  private pageSize = 10;
  private pasting = false;
  private sourceRows: SessionRow[] = [];
  private sourceVersion: number | undefined;
  private orderedRows: SessionRow[] = [];
  private projection: { query: string; nodes: Node[]; rows: RowNode[]; byId: Map<string, RowNode>; groups: Map<Section, SessionRow[]> } | null = null;

  constructor(options: PanelOptions) {
    this.options = options;
  }

  /** Rows after the search filter, grouped into the three sections in order. */
  private view() {
    if (this.projection?.query === this.query) return this.projection;
    const groups = new Map<Section, SessionRow[]>(SECTIONS.map(s => [s, []]));
    const parsed = parseSearch(this.query);
    const scores = new Map<SessionRow, number>();
    if (!parsed.error) for (const row of this.orderedRows) {
      if (this.query) {
        const match = matchSearch(row.searchText || [row.sessionId ?? "", row.name, row.cwd].join(" "), parsed);
        if (!match.matches) continue;
        scores.set(row, match.score);
      }
      groups.get(row.state)!.push(row);
    }
    if (scores.size) for (const group of groups.values()) group.sort((a, b) => scores.get(a)! - scores.get(b)!);
    const nodes: Node[] = [];
    const rows: RowNode[] = [];
    for (const section of SECTIONS) {
      if ((this.filter === 1 && section === "closed") || (this.filter === 2 && section !== "closed")) continue;
      if (groups.get(section)!.length) nodes.push({ kind: "header", section, id: "header:" + section, position: nodes.length, index: -1 });
      for (const row of groups.get(section)!) {
        const node: RowNode = { kind: "row", section, row, id: row.key, position: nodes.length, index: rows.length };
        nodes.push(node);
        rows.push(node);
      }
    }
    return this.projection = { query: this.query, nodes, rows, byId: new Map(rows.map(n => [n.id, n])), groups };
  }

  nodes(): Node[] { return this.view().nodes; }

  /** Keep selection stable; a removed row yields to its nearest neighbour. */
  private clampSelection(): void {
    const { rows, byId } = this.view();
    const id = this.rename?.row.key ?? this.selected?.id;
    const node = id !== undefined ? byId.get(id) : !this.query ? rows.find(n => n.row.current) : undefined;
    this.select(node?.index ?? this.selected?.index ?? 0);
    if (!rows.length) this.windowStart = 0;
  }

  private resetSelection(): void {
    this.scroll = "follow";
    this.selected = undefined;
    this.windowStart = 0;
    this.clampSelection();
  }

  private select(index: number): void {
    const { rows } = this.view();
    this.selected = rows[Math.max(0, Math.min(rows.length - 1, index))];
  }

  private selectFilter(filter: number): void {
    if (filter === this.filter) return;
    this.filter = filter;
    this.projection = null;
    this.resetSelection();
    this.revision++;
  }

  private move(delta: number): void { this.select((this.selected?.index ?? 0) + delta); }
  private jumpToEdge(edge: "first" | "last"): void { this.select(edge === "first" ? 0 : this.view().rows.length - 1); }

  private page(direction: -1 | 1): void {
    const { nodes, rows } = this.view();
    if (!rows.length) return;
    const current = this.selected?.position ?? 0;
    const target = current + direction * this.pageSize;
    const index = direction > 0 ? rows.findIndex(n => n.position >= target) : rows.findLastIndex(n => n.position <= target);
    this.select(index < 0 ? (direction > 0 ? rows.length - 1 : 0) : index);
    this.windowStart = Math.max(0, Math.min(this.windowStart + direction * this.pageSize, nodes.length - this.pageSize));
  }

  private async open(row: SessionRow, focusList: boolean): Promise<void> {
    const focusVersion = this.focusVersion;
    const actions = this.options.actions;
    if (await this.attempt(() => row.state === "closed" ? actions.reopen(row, focusList) : actions.focus(row, focusList))) {
      this.searching = false;
      if (!this.query) this.browse = undefined;
      if (!focusList && !this.disposed && this.focused && this.focusVersion === focusVersion) this.options.focusChat?.();
    }
  }

  /** x means three different things. See docs/adr/0002. */
  private async pressX(row: SessionRow): Promise<void> {
    await this.attempt(async () => {
      if (row.state === "working") await this.options.actions.interrupt(row);
      else if (row.state === "idle") await this.options.actions.exit(row);
      else this.confirmation = row;
    });
  }

  /** One registry drives dispatch, help and mode-specific footer hints. */
  private commands(helpControls = true): PanelCommand[] {
    const command = (keys: PanelKey[], action: string, run: PanelCommand["run"], footer: boolean | number = true, label?: string, primaryKeys?: number): PanelCommand =>
      ({ keys, action, run, footer, label, primaryKeys });
    if (this.help && helpControls) return [
      ...(this.helpOverflow ? [command(["up", "down", "j", "k"], "scroll", (data) => {
        this.helpScroll = Math.max(0, this.helpScroll + (matchesKey(data, "k") || matchesKey(data, "up") ? -1 : 1));
      })] : []),
      { keys: [], label: this.helpOverflow ? "any other key" : "any key", action: "close", footer: true, fallback: true,
        run: () => { this.help = false; this.helpScroll = 0; } },
    ];
    const clearSearch = () => {
      this.query = "";
      this.searchInput = createInput();
      this.searching = false;
      if (this.browse) {
        this.selected = this.browse.selected;
        this.windowStart = this.browse.start;
        this.scroll = this.browse.scroll;
        this.browse = undefined;
      }
      this.clampSelection();
    };
    const row = this.selected?.row;
    const open = () => row && this.open(row, false);
    const page = command(["pageUp", "pageDown"], "page", data => this.page(matchesKey(data, "pageUp") ? -1 : 1), false);
    const edit = (data: string) => this.editInput(data);
    const caret = command(["left", "right"], "caret", edit, !!this.rename);
    const edges = command(["home", "end"], "first / last character", edit, false);
    if (this.rename) return [
      command(["return"], "save", () => this.saveRename()),
      ...(this.options.actions.generateName ? [command(["ctrl+g"], "generate", () => { void this.generateRename(); })] : []),
      command(["escape"], "cancel", () => { this.rename?.generation?.abort(); this.rename = null; this.error = null; }),
      caret, edges,
    ];
    if (this.searching) return [
      command(["up", "down"], "pick", (data) => this.move(matchesKey(data, "up") ? -1 : 1)),
      page,
      command(["return"], "open", open),
      command(["escape"], "clear", clearSearch),
      caret, edges,
    ];
    return [
      ...(row ? [
        command(["up", "down", "j", "k"], "move", data => this.move(matchesKey(data, "k") || matchesKey(data, "up") ? -1 : 1), 40, undefined, 2),
        page,
        command(["home", "end", "g", "G"], "first / last", (data) => {
          if (matchesKey(data, "home")) this.jumpToEdge("first");
          else if (matchesKey(data, "end") || bindingMatches(data, "G")) this.jumpToEdge("last");
          else if (performance.now() < this.gDeadline) {
            this.gDeadline = 0;
            this.jumpToEdge("first");
          } else this.gDeadline = performance.now() + 500;
        }, false, "home/end/gg/G"),
        command(["return"], "open", open, 5),
        command(["r"], "rename", () => { this.rename = { row, input: createInput(row.name, "") }; }, false),
        command(["x"], row.background ? "inspect " + row.background : row.state === "working" ? "interrupt" : row.state === "idle" ? "exit" : "delete", () => this.pressX(row), false),
      ] : []),
      command(["tab", "shift+tab"], "filter", data => {
        this.selectFilter((this.filter + (matchesKey(data, "shift+tab") ? -1 : 1) + FILTERS.length) % FILTERS.length);
      }, false),
      command(["/"], "search", () => {
        this.browse ??= { selected: this.selected, start: this.windowStart, scroll: this.scroll === "wheel" ? "wheel" : "follow" };
        this.searching = true;
        this.searchInput = createInput(this.query);
      }, 6),
      command(["R"], "rescan closed", async () => {
        await this.attempt(() => this.options.actions.rescan());
      }, false),
      command(["?"], "keys", () => { this.help = true; this.helpScroll = 0; }, 20),
      command(["right"], "chat", () => this.options.focusChat?.(), 25),
      command(["q"], "hide", data => { if (!isKeyRepeat(data)) this.options.close(); }, 24),
      ...(this.query ? [command(["escape"], "clear filter", clearSearch, 28)] : []),
    ];
  }

  private keyHint(theme: any, key: string, action: string): string {
    return theme.fg("dim", key) + theme.fg("muted", " " + action);
  }

  private hint(theme: any, width: number): string {
    if (this.rename?.generation) return truncateToWidth(theme.fg("muted", "Generating name… · ") + this.keyHint(theme, "esc", "cancel"), width);
    if (this.busy === "open") return "";
    if (this.busy) return truncateToWidth(theme.fg("muted", `${this.busy}…`), width);
    if (this.confirmation) {
      const full = "x again to delete permanently";
      const action = width >= full.length + 13 ? full : "x delete";
      const separator = width >= action.length + 13 ? " · " : "  ";
      return truncateToWidth(theme.fg("error", action) + theme.fg("muted", separator) + this.keyHint(theme, "esc", "cancel"), width);
    }
    const parts: string[] = [];
    const compact = width < 44;
    const separator = compact ? "  " : theme.fg("muted", " · ");
    let used = 0;
    const commands = this.commands().filter(command => command.footer)
      .sort((a, b) => (typeof a.footer === "number" ? a.footer : 50) - (typeof b.footer === "number" ? b.footer : 50));
    for (const command of commands) {
      const gap = parts.length ? visibleWidth(separator) : 0;
      const key = compact && command.action === "open" ? "↵" : commandKey(command, true);
      let part = this.keyHint(theme, key, command.action);
      if (key === "?" && used + gap + visibleWidth(part) > width) part = theme.fg("dim", key);
      if (used + gap + visibleWidth(part) > width && command.keys.length > 1) {
        part = this.keyHint(theme, KEY_LABELS[command.keys[0]!] ?? command.keys[0]!, command.action);
      }
      const size = visibleWidth(part);
      if (used + gap + size <= width) { parts.push(part); used += gap + size; }
    }
    return parts.join(separator);
  }

  /** Fit help into columns, then scroll if the terminal is still too short. */
  private helpBody(theme: any, inner: number, rows: number): string[] {
    const keys = this.commands(false).map((command): [string, string] => [commandKey(command), command.action]);
    const keyWidth = Math.max(...keys.map(([k]) => visibleWidth(k))) + 2;
    const cell = (key: string, action: string) =>
      theme.fg("dim", padEndVisible(key, keyWidth)) + theme.fg("muted", action);

    // Separate columns by their widest cell plus a fixed gap.
    const widest = Math.max(...keys.map(([, a]) => keyWidth + visibleWidth(a))) + HELP_GAP;
    const byWidth = Math.max(1, Math.floor(inner / widest));
    const byHeight = Math.ceil(keys.length / Math.max(1, rows));
    const columns = Math.max(1, Math.min(byHeight, byWidth));
    const perColumn = Math.ceil(keys.length / columns);

    const maxScroll = Math.max(0, perColumn - rows);
    this.helpScroll = Math.max(0, Math.min(this.helpScroll, maxScroll));
    this.helpOverflow = maxScroll > 0;

    const lines: string[] = [];
    for (let row = this.helpScroll; row < perColumn; row++) {
      const cells: string[] = [];
      for (let col = 0; col < columns; col++) {
        const entry = keys[col * perColumn + row];
        if (entry) cells.push(cell(entry[0], entry[1]));
      }
      if (cells.length === 0) break;
      lines.push(truncateToWidth(cells.join(theme.fg("muted", " ".repeat(HELP_GAP))), inner));
    }
    return lines;
  }

  private async saveRename(): Promise<void> {
    const { row, input } = this.rename!;
    const next = input.getValue().trim();
    if (!next) { this.error = "A session needs a name."; return; }
    if (await this.attempt(() => next === row.name ? undefined : this.options.actions.rename(row, next))) this.rename = null;
  }

  private async generateRename(): Promise<void> {
    // Unlike saving, generation must not set busy: Esc needs to stay usable.
    const edit = this.rename;
    if (!edit || edit.generation || !this.options.actions.generateName) return;
    const controller = new AbortController();
    edit.generation = controller;
    this.error = null;
    this.revision++;
    try {
      const title = await this.options.actions.generateName(edit.row, controller.signal);
      if (this.disposed || this.rename !== edit || controller.signal.aborted) return;
      edit.input = createInput(title, "");
    } catch (error) {
      if (!controller.signal.aborted && this.rename === edit && !this.disposed) {
        this.error = error instanceof Error ? error.message : String(error);
      }
    } finally {
      delete edit.generation;
      this.revision++;
    }
  }

  private editInput(data: string): void {
    const input = this.rename?.input ?? this.searchInput;
    const before = input.getValue();
    input.handleInput(data);
    this.revision++; // Input owns its caret, undo and paste state.
    if (input.getValue() === before) return;
    this.error = null;
    if (this.searching) {
      this.query = input.getValue();
      this.resetSelection();
    }
  }

  async handleInput(data: string): Promise<void> {
    if (this.disposed) return;
    if (this.gDeadline && !bindingMatches(data, "g")) this.gDeadline = 0;
    if (this.pasting || data.includes("\x1b[200~")) {
      this.pasting = !data.includes("\x1b[201~");
      if (!this.busy && !this.rename?.generation && (this.rename || this.searching)) this.editInput(data);
      if (this.confirmation) { this.confirmation = null; this.revision++; }
      return;
    }
    if (this.busy) return;
    if (!this.rename && !this.searching && bindingMatches(data, "x") && isKeyRepeat(data)) return;
    if (this.rename?.generation && !matchesKey(data, "escape")) return;
    const editing = this.rename;
    const previous = this.selected?.row;
    this.refreshRows();
    if (editing && !this.rename) return;
    this.clampSelection();
    if (this.confirmation) {
      if (isKeyRepeat(data)) return;
      const target = this.confirmation;
      this.confirmation = null;
      this.revision++;
      if (bindingMatches(data, "x")) {
        const current = this.selected?.row;
        if (current?.state !== "closed" || !sameTarget(current, target)) return;
        this.busy = "delete";
        try { await this.attempt(() => this.options.actions.remove(current)); }
        finally { this.busy = null; this.refreshRows(); this.clampSelection(); this.revision++; }
        return;
      }
      if (matchesKey(data, "escape")) return;
    }
    if (!this.help && !this.rename && !this.searching && this.error) { this.error = null; this.revision++; }
    const command = this.commands().find((command) => command.fallback || command.keys.some(key => bindingMatches(data, key)));
    if (command) {
      this.revision++;
      const key = command.keys[0];
      const actsOnRow = !this.rename && (key === "return" || key === "r" || key === "x");
      if (actsOnRow || (!this.help && !this.rename && (key === "up" || key === "pageUp" || key === "home"))) {
        if (this.scroll === "reveal" || (actsOnRow && isKeyRepeat(data))) return;
        const { row, position } = this.selected ?? {};
        // Reveal a changed or off-screen target before accepting a fresh keypress.
        const changed = actsOnRow && previous && row && (!sameTarget(previous, row) ||
          (key === "x" && (previous.state !== row.state || previous.background !== row.background || previous.mainRun !== row.mainRun)));
        const hidden = this.scroll === "wheel" && position !== undefined &&
          (position < this.windowStart || position >= this.windowStart + this.pageSize);
        this.scroll = changed || hidden ? "reveal" : "follow";
        if (this.scroll === "reveal") return;
      }
      const pending = command.run(data);
      if (pending) await this.runPending(command.action, pending);
    } else if (this.rename || this.searching) this.editInput(data);
  }

  private async runPending(action: string, pending: Promise<void>) {
    this.busy = action;
    try { await pending; }
    finally { this.busy = null; this.refreshRows(); this.revision++; }
  }

  position() { return { filter: this.filter, start: this.windowStart }; }

  restorePosition(view: { filter: number; start: number }): void {
    if (this.isEditingText() || this.query || this.busy) return;
    this.selectFilter(view.filter);
    this.windowStart = view.start;
    this.selected = undefined;
    this.scroll = "follow";
    this.revision++;
  }

  setFocused(value: boolean): void {
    if (value === this.focused) return;
    this.focused = value;
    this.focusVersion++;
    this.gDeadline = 0;
    this.confirmation = null;
    this.revision++;
  }

  async pointer(x: number, y: number, wheel = 0, focusOnly = false): Promise<void> {
    if (this.busy || this.disposed || this.rename || this.confirmation) return;
    if (wheel) {
      if (this.help) this.helpScroll = Math.max(0, this.helpScroll + wheel);
      else {
        const limit = Math.max(0, this.nodes().length - this.pageSize);
        this.windowStart = Math.max(0, Math.min(limit, this.windowStart + wheel));
        this.scroll = "wheel";
      }
      this.revision++;
      return;
    }
    if (this.help) return;
    if (y === 1 && !this.searching && !focusOnly) {
      const tab = this.tabHits.find(hit => x >= hit.start && x < hit.end);
      if (tab) this.selectFilter(tab.filter);
      return;
    }
    const hit = this.hits.get(y);
    if (!hit) return;
    this.refreshRows();
    const node = this.view().byId.get(hit.key);
    if (!node || !sameTarget(node.row, hit)) return;
    this.scroll = "follow";
    this.selected = node;
    this.revision++;
    if (!focusOnly && !node.row.current && !this.pasting) {
      this.gDeadline = 0;
      await this.runPending("open", this.open(node.row, true));
    }
  }

  isEditingText(): boolean { return this.searching || this.rename !== null || this.help || this.confirmation !== null; }

  selectedKey(): string | null { return this.selected?.id ?? null; }

  errorText(): string | null { return this.error; }

  private async attempt(run: () => void | Promise<void>): Promise<boolean> {
    this.error = null;
    try { await run(); return true; }
    catch (error) { this.error = error instanceof Error ? error.message : String(error); return false; }
    finally { this.revision++; }
  }

  private frameCache: { key: string; theme: unknown; lines: string[] } | null = null;

  /** Snapshot all fields, including action credentials; callers may mutate their rows. */
  private refreshRows(): void {
    const version = this.options.rowsVersion?.();
    if (version !== undefined && version === this.sourceVersion) return;
    const rows = this.options.rows();
    this.sourceVersion = version;
    if (sameRows(rows, this.sourceRows)) return;
    const ranks = new Map<string, number>();
    for (const row of this.orderedRows) {
      if (row.state === "closed") break;
      ranks.set(row.state + row.key, ranks.size);
    }
    this.sourceRows = rows.map(row => ({ ...row, exitControl: row.exitControl && { ...row.exitControl } }));
    // Use the timestamp behind the Idle age label. Prior positions only break
    // ties in Idle and keep Working stable. Closed already has an ordered index.
    const rank = (row: SessionRow) => ranks.get(row.state + row.key) ?? ranks.size;
    this.orderedRows = [...this.sourceRows].sort((a, b) => {
      if (a.state !== b.state) return SECTIONS.indexOf(a.state) - SECTIONS.indexOf(b.state);
      if (a.state === "closed") return 0;
      if (a.state === "idle" && a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
      return rank(a) - rank(b);
    });
    if (this.rename) {
      const editing = this.rename.row;
      const target = this.sourceRows.find(row => {
        if (editing.sessionId && row.sessionId && editing.sessionId !== row.sessionId) return false;
        return editing.sessionFile ? row.sessionFile === editing.sessionFile : row.key === editing.key;
      });
      if (target) this.rename.row = target;
      else { this.rename.generation?.abort(); this.rename = null; this.error = "This session is no longer in the list."; }
    }
    this.projection = null;
    this.revision++;
  }

  private frameKey(theme: any, width: number, height: number, at: number): string {
    const browsing = !this.help;
    const working = browsing && this.nodes().slice(this.windowStart, this.windowStart + this.pageSize).some(n => n.row?.state === "working");
    return [width, height, theme?.name, theme?.appearance, this.revision,
      browsing ? Math.floor(at / 1000) : "", working ? spinnerGlyphAt(at) : ""].join("\0");
  }

  invalidate(): void { this.frameCache = null; }

  render(theme: any, width: number, height: number): string[] {
    const at = Date.now();
    this.refreshRows();
    const inner = Math.max(1, width - 4);
    const bodyHeight = Math.max(1, height - 5);
    const errorLines = this.error ? wrapTextWithAnsi(this.error, inner).slice(0, 2) : [];
    const available = bodyHeight - errorLines.length - (this.searching ? 1 : 0);
    this.pageSize = Math.max(1, inner >= WIDE_INNER ? available : Math.floor(available / 2));
    // Settle selection and scroll before caching the frame.
    this.clampSelection();
    this.scrollIntoView();
    if (this.scroll === "reveal") this.scroll = "follow";
    const key = this.frameKey(theme, width, height, at);
    if (this.frameCache?.key === key && this.frameCache.theme === theme) return this.frameCache.lines;
    const lines = this.renderFrame(theme, width, height, at, { inner, bodyHeight, errorLines });
    this.frameCache = { key, theme, lines };
    return lines;
  }

  private scrollIntoView(): void {
    const nodes = this.nodes();
    const budget = this.pageSize;
    const found = this.selected?.position ?? -1;
    if (this.scroll !== "wheel" && found >= 0) {
      if (found <= this.windowStart) {
        const heading = budget > 1 && nodes[found - 1]?.kind === "header";
        this.windowStart = heading ? found - 1 : found;
      }
      else if (found >= this.windowStart + budget) this.windowStart = found - budget + 1;
    }
    this.windowStart = Math.max(0, Math.min(this.windowStart, Math.max(0, nodes.length - budget)));
  }

  private highlight(theme: any, line: string): string {
    if (!this.focused) return theme.bg("customMessageBg", theme.fg("muted", line));
    if (this.rename || !theme.inverse) return theme.bg("selectedBg", line);
    return theme.inverse(theme.fg("syntaxKeyword", theme.bold(line)));
  }

  private renderFrame(theme: any, width: number, height: number, at: number,
    { inner, bodyHeight, errorLines }: { inner: number; bodyHeight: number; errorLines: string[] }): string[] {
    const wide = inner >= WIDE_INNER;
    this.hits.clear();
    const border = (s: string) => theme.fg("borderMuted", s);
    const total = this.nodes().length;
    const groups = this.view().groups;
    const liveCount = groups.get("working")!.length + groups.get("idle")!.length;
    const closedCount = groups.get("closed")!.length;
    const counts = [liveCount + closedCount, liveCount, closedCount];
    const labels = FILTERS.map((name, i) => name + " " + counts[i]);
    const compact = labels.join("  ").length + 2 > inner;
    this.tabHits = [];
    let column = 2;
    const tabs = FILTERS.map((name, filter) => {
      const active = filter === this.filter;
      const showCount = !compact || (active && 20 + String(counts[filter]).length <= inner);
      const text = showCount ? labels[filter]! : name;
      const label = active ? " " + text + " " : text;
      const end = column + visibleWidth(label);
      this.tabHits.push({ start: column, end, filter });
      column = end + 2;
      return active ? theme.bg("selectedBg", theme.bold(label)) : theme.fg("dim", label);
    }).join("  ");

    // The filter stays visible after Enter: a list that is silently filtered is a
    // list whose rows appear to be missing.
    const title = this.help
      ? "Keys"
      : this.searching
          ? "Search"
          : this.query
            ? `Sessions — filter: ${this.query}`
            : "Sessions";

    const budget = this.pageSize;
    const browsing = !this.help;
    const hasAbove = browsing && this.windowStart > 0;
    const hasBelow = browsing && this.windowStart + budget < total;

    let body: string[] = [];
    if (this.help) {
      body = this.helpBody(theme, inner, bodyHeight);
    } else {
      if (this.searching) body.push(this.searchInput.render(inner)[0]!);
      const rows = this.nodes().slice(this.windowStart, this.windowStart + budget);
      const metaWidth = wide ? Math.min(42, Math.floor(inner * 0.42)) : inner - 4;
      const titleWidth = wide ? inner - metaWidth - 2 : inner;
      const nameWidth = Math.max(1, titleWidth - 4);
      for (const node of rows) {
        if (node.kind === "header") {
          const title = node.section[0]!.toUpperCase() + node.section.slice(1);
          if (!wide && node !== rows[0]) body.push("");
          body.push(theme.fg("muted", theme.bold(title) + "  " + groups.get(node.section)!.length));
          continue;
        }
        const row = node.row!;
        const isSelected = node === this.selected;
        const glyph = row.state === "working" ? spinnerGlyphAt(at) : row.current ? "●" : row.state === "idle" ? "○" : "·";
        const editing = this.rename?.row.key === row.key;
        const age = (row.background ? row.background + " " : "") + ageOf(row, at);
        const time = isSelected && this.busy === "open" ? "Opening…"
          : row.current && row.state === "working" ? "● " + age : age;
        const room = Math.max(1, metaWidth - 1 - visibleWidth(time));
        const meta = padEndVisible(shortCwd(row.cwd, room), room) + " " + time;
        const name = editing ? this.rename!.input.render(nameWidth)[0]! : truncateToWidth(row.name, nameWidth, "…");
        this.hits.set(3 + body.length, row);
        if (isSelected) {
          const title = padEndVisible(`${this.focused ? "❯" : " "} ${glyph} ${name}`, titleWidth);
          const line = title + (wide ? "  " + meta : "");
          body.push(this.highlight(theme, line));
        } else {
          const dot = theme.fg(row.state === "working" ? "success" : row.current ? "accent" : "dim", glyph);
          const title = "  " + dot + " " + theme.fg(titleColor(row), row.current ? theme.bold(name) : name);
          body.push(wide ? padEndVisible(title, titleWidth) + theme.fg("dim", "  " + meta) : title);
        }
        if (!wide) {
          this.hits.set(3 + body.length, row);
          const detail = "    " + meta;
          body.push(isSelected ? this.highlight(theme, detail) : theme.fg("dim", detail));
        }
      }
      if (total === 0) body.push(theme.fg("dim", this.emptyMessage()));
    }

    body.push(...errorLines.map((s) => theme.fg("error", s)));

    // Wrapped paths and errors must stay within the overlay height.
    if (body.length > bodyHeight) body.length = bodyHeight;
    while (body.length < bodyHeight) body.push("");

    const hintWidth = Math.max(0, inner - (hasBelow ? 2 : 0));
    const hint = padEndVisible(this.focused ? this.hint(theme, hintWidth) : theme.fg("dim", "← sessions"), hintWidth) + (hasBelow ? theme.fg("muted", " ↓") : "");
    const heading = (this.focused ? theme.fg("accent", theme.bold(title)) : theme.fg("dim", title)) + (hasAbove ? theme.fg("muted", " ↑") : "");
    const header = visibleWidth(heading) + 12 <= inner && this.focused && !this.help && !this.searching && !this.rename
      ? padEndVisible(heading, inner - 10) + theme.fg("dim", "tab filter") : heading;
    const lines = [header, tabs, border("─".repeat(inner)), ...body, hint, ""];
    return lines.slice(0, height).map(line => {
      const content = padEndVisible(truncateToWidth(line, inner, "…"), inner);
      return truncateToWidth("  " + content + " " + (this.focused ? theme.fg("accent", "│") : border("│")), width);
    });
  }

  /** Why the list is empty, told apart so a bad regex is not reported as no match. */
  private emptyMessage(): string {
    if (this.query) {
      const parsed = parseSearch(this.query);
      if (parsed.error) return `Search error: ${parsed.error}`;
      return "No session matches this search.";
    }
    return this.filter ? "No " + FILTERS[this.filter]!.toLowerCase() + " sessions." : "No sessions.";
  }

  needsRedraw(theme: any, width: number, height: number): boolean {
    this.refreshRows();
    return this.frameCache?.theme !== theme || this.frameKey(theme, width, height, Date.now()) !== this.frameCache?.key;
  }

  dispose(): void {
    this.rename?.generation?.abort();
    this.disposed = true;
  }
}
