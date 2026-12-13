import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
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

export function summary(rows: AgentRow[], pending = 0): string {
  const live = rows.filter(active);
  if (!live.length) return pending ? "pending" : "";
  const waiting = live.filter(row => row.question || row.state === "waiting").length;
  return [live.length > waiting && (live.length - waiting) + " running", waiting && waiting + " waiting",
    rows.length > live.length && (rows.length - live.length) + " closed"].filter(Boolean).join(" · ");
}

/** One subscription, no disk polling. Read only the displayed conversation and coalesce stream bursts. */
export class Agents {
  feed?: AgentFeed;
  rows: AgentRow[] = [];
  pending = 0;
  private unsubscribe?: () => void;
  private offs: (() => void)[] = [];
  private refresh?: ReturnType<typeof setTimeout>;
  private changed = () => {};
  get busy() { return this.pending > 0 || this.rows.some(active); }

  connect(pi: ExtensionAPI, changed: () => void, show: (name?: string) => void) {
    if (!pi.events) return;
    this.changed = changed;
    const accept = (value: unknown) => {
      const feed = value as AgentFeed;
      if (!feed || feed.version !== 1 || feed === this.feed) return;
      this.unsubscribe?.();
      this.feed = feed;
      this.unsubscribe = feed.subscribe(() => {
        // Busy transitions protect the workspace synchronously, even while the sidebar is hidden.
        const previous = this.busy;
        this.read();
        if (previous !== this.busy) this.changed();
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
    for (const off of this.offs.splice(0)) off();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.refresh) clearTimeout(this.refresh);
    this.refresh = undefined;
    this.rows = [];
    this.pending = 0;
    this.feed = undefined;
    this.changed = () => {};
  }
}
