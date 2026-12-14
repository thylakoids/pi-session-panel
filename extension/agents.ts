import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { cleanLabel, padEndVisible, spinnerGlyphAt } from "./format.ts";
import type { ChatLine } from "./side.ts";

/** The runtime owns launches. Names are for display; actions always carry the observed launch id. */
export interface AgentRow {
  id: string;
  name: string;
  task: string;
  state: "starting" | "running" | "waiting" | "finishing" | "done" | "failed" | "interrupted";
  model?: string;
  detail?: string;
  startedAt: number;
  workflow?: boolean;
  readOnly?: boolean;
  question?: { id: string; method: "select" | "input" | "confirm" | "editor"; title: string; options?: string[]; message?: string };
}
export interface AgentFeed {
  version: 1;
  snapshot(): { rows: AgentRow[]; pending: number };
  subscribe(changed: () => void): () => void;
  history(id: string): Promise<ChatLine[]>;
  send(id: string, text: string, resume?: boolean): Promise<void>;
  interrupt(id: string): Promise<void>;
  respond(id: string, requestId: string, value: string | boolean | null): Promise<void>;
}

export function active(row: AgentRow) {
  return ["starting", "running", "waiting", "finishing"].includes(row.state);
}

const waiting = (row: AgentRow) => row.state === "waiting" || Boolean(row.question);
const icons = { starting: "◌", waiting: "?", finishing: "…", done: "✓", failed: "!", interrupted: "■" };

/** Main and Agents use the same clock, glyph and vocabulary for the same launch. */
export function agentStatus(row: AgentRow, now: number) {
  const seconds = Math.max(0, Math.floor((now - row.startedAt) / 1000));
  const elapsed = String(Math.floor(seconds / 60)).padStart(2, "0") + ":" + String(seconds % 60).padStart(2, "0");
  const state = waiting(row) ? "waiting" : row.state;
  const glyph = state === "running" ? spinnerGlyphAt(now) : icons[state];
  const color = state === "failed" ? "error" : state === "waiting" ? "warning" : active(row) ? "accent" : "muted";
  const detail = row.question ? "Waiting for you" : (state === "running" || state === "waiting") && row.detail
    ? cleanLabel(row.detail) : state;
  return { glyph, color, elapsed, detail, state } as const;
}

/** Only active launches belong above Main. Keep user prompts and tool arguments in the detail view. */
export function renderAgentStatus(theme: Theme, live: AgentRow[], width: number, height: number, now = Date.now()) {
  if (!live.length || width < 1) return { lines: [], shown: [] };
  const count = Math.min(6, Math.max(1, Math.floor(height / 4) - 2));
  const blocked = live.filter(waiting);
  const shown = live.length <= count ? live : [...blocked, ...live.filter(r => !waiting(r))].slice(0, count);
  const counts = [live.length > blocked.length && (live.length - blocked.length) + " running",
    blocked.length && blocked.length + " waiting"].filter(Boolean).join(" · ");
  const border = (s: string) => theme.fg("borderMuted", s);
  const title = "╭─ Subagents · " + counts;
  const hint = width >= visibleWidth(title) + 16 ? " /subagent " : "";
  const lines = [border(truncateToWidth(title + " " + "─".repeat(Math.max(0, width - visibleWidth(title + hint) - 2)) + hint + "╮", width, "…"))];
  for (const row of shown) {
    const { glyph, color, elapsed, detail } = agentStatus(row, now);
    const prefix = border("│ ") + theme.fg(color, glyph) + " " + theme.fg("dim", elapsed) + "  ";
    const room = Math.max(0, width - visibleWidth(prefix) - 2);
    const status = truncateToWidth(detail, Math.max(0, Math.min(room - 10, Math.floor(room / 2))), "…");
    const name = truncateToWidth(cleanLabel(row.name), Math.max(0, room - visibleWidth(status) - 1), "…");
    const line = prefix + padEndVisible(name, room - visibleWidth(status)) + theme.fg(waiting(row) ? color : "muted", status) + border(" │");
    lines.push(truncateToWidth(line, width, ""));
  }
  const extra = live.length > count ? "╰─ +" + (live.length - count) + " more " : "╰";
  lines.push(border(truncateToWidth(extra + "─".repeat(Math.max(0, width - extra.length - 1)) + "╯", width, "")));
  return { lines, shown };
}

/** One subscription, no disk polling. Read only the displayed conversation and coalesce stream bursts. */
export class Agents {
  feed?: AgentFeed;
  rows: AgentRow[] = [];
  pending = 0;
  private live: AgentRow[] = [];
  private removeWidget?: () => void;
  private unsubscribe?: () => void;
  private offs: (() => void)[] = [];
  private refresh?: ReturnType<typeof setTimeout>;
  private changed = () => {};
  private show?: (name?: string) => void;
  get busy() { return this.pending > 0 || this.rows.some(active); }
  get pendingOnly() { return this.pending > 0 && !this.live.length; }

  updateWidget(ui: ExtensionContext["ui"]) {
    this.live = this.rows.filter(active);
    if (this.live.length && !this.removeWidget) {
      ui.setWidget("subagent-status", (tui, theme) => {
        const timer = setInterval(() => tui.requestRender(), 120);
        this.removeWidget = () => ui.setWidget("subagent-status", undefined);
        let shown: AgentRow[] = [];
        // A border opens the list (null). An absent or cancelled press opens nothing.
        let pressed: string | null | undefined;
        return {
          render: width => {
            const frame = renderAgentStatus(theme, this.live, width, tui.terminal.rows);
            shown = frame.shown;
            return frame.lines;
          },
          handleMouse: event => {
            // Pi supplies widget-local coordinates and emits click only for a stationary press/release.
            const id = shown[event.y - 1]?.id ?? null;
            if (event.type === "press") {
              pressed = event.button === "left" ? id : undefined;
              if (pressed !== undefined) return { handled: true };
            }
            if (event.type === "drag") pressed = undefined;
            if (event.type !== "click") return;
            const target = pressed;
            pressed = undefined;
            if (target !== id) return;
            const row = this.rows.find(r => r.id === id);
            if (id === null || (row && active(row))) this.show?.(row?.name);
            return { handled: true };
          },
          invalidate() { pressed = undefined; },
          dispose: () => { clearInterval(timer); pressed = undefined; this.removeWidget = undefined; },
        };
      }, { placement: "aboveEditor" });
    } else if (!this.live.length) this.removeWidget?.();
  }

  connect(pi: ExtensionAPI, changed: () => void, show: (name?: string) => void) {
    if (!pi.events) return;
    this.changed = changed;
    this.show = show;
    const accept = (value: unknown) => {
      const feed = value as AgentFeed;
      if (!feed || feed.version !== 1 || feed === this.feed) return;
      this.unsubscribe?.();
      this.feed = feed;
      this.unsubscribe = feed.subscribe(() => {
        // Busy transitions protect the workspace synchronously, even while the sidebar is hidden.
        const previous = this.busy;
        this.read();
        if (previous !== this.busy) {
          clearTimeout(this.refresh);
          this.refresh = undefined;
          this.changed();
        }
        else if (!this.refresh) this.refresh = setTimeout(() => { this.refresh = undefined; this.changed(); }, 60);
      });
      this.read();
      this.changed();
    };
    this.offs.push(pi.events.on("workspace:ready", accept), pi.events.on("workspace:agents", data => {
      const name = (data as { name?: string })?.name;
      show(typeof name === "string" ? name : undefined);
    }));
    pi.events.emit("workspace:connect", { accept });
  }

  private read() {
    const snapshot = this.feed!.snapshot();
    this.rows = snapshot.rows;
    this.pending = snapshot.pending;
  }
  dispose() {
    this.removeWidget?.();
    for (const off of this.offs.splice(0)) off();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.refresh) clearTimeout(this.refresh);
    this.refresh = undefined;
    this.rows = [];
    this.live = [];
    this.pending = 0;
    this.feed = undefined;
    this.changed = () => {};
    this.show = undefined;
  }
}
