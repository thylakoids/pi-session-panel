import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, isKeyRepeat, matchesKey, truncateToWidth, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import { active, agentStatus, type Agents, type AgentRow } from "./agents.ts";
import { isFocusToggle } from "./editor.ts";
import { ConversationView } from "./conversation.ts";
import { cleanLabel as clean, padEndVisible as pad } from "./format.ts";
import type { ChatLine, SideThread } from "./side.ts";

export type Tab = "side" | "agents";
type Reply = { id: string; requestId: string; index: number; input: ConversationView };
const optionsFor = (q: AgentRow["question"]) => q?.method === "confirm" ? ["Deny", "Allow"] : q?.options;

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
  private readonly answers = new Map<string, Reply>();
  private detail = false;
  private first = 0;
  private followSelection = true;
  private hits = new Map<number, string>();
  private lines: ChatLine[] = [];
  private loaded: "empty" | "live" | "terminal" = "empty";
  private reading?: { dirty: boolean };
  private readonly pending = new Set<string>();
  private error = "";
  private confirm?: string;
  private replying?: Reply;
  private pastedTo?: ConversationView | null;
  private width = 0;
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
    return this.sideView.hasDraft || [...this.answers.values()].some(r => r.input.hasDraft) || [...this.drafts.values()].some(d => d.hasDraft);
  }
  get visible() { return Boolean(this.close); }
  private get sending() { return !!this.selected && this.pending.has(this.selected); }
  private get row() { return this.agents.rows.find(row => row.id === this.selected); }
  private get reply() {
    const reply = this.replying;
    return reply && reply.id === this.selected && reply.requestId === this.row?.question?.id ? reply : undefined;
  }
  private get view() {
    if (this.tab === "side") return this.sideView;
    const row = this.row;
    return this.reply?.input ?? (row && this.drafts.get(row.name));
  }
  private get composer() {
    if (this.tab === "side") return this.sideView;
    const row = this.row;
    if (!this.detail || !row || row.readOnly) return;
    if (!row.question) return this.drafts.get(row.name);
    if (row.question.method === "input" || row.question.method === "editor") return this.reply?.input;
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
    this.resetHistory();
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
    for (const reply of this.answers.values()) reply.input.invalidate();
  }
  show(tab: Tab, name?: string) {
    this.tab = tab;
    this.replying = undefined;
    this.confirm = undefined;
    this.error = "";
    if (tab === "agents") {
      const requested = this.agents.rows.find(row => row.name === name);
      this.choose(requested ?? this.row ?? this.preferred(), Boolean(requested));
    } else this.resetHistory();
    this.update();
  }
  private preferred() {
    const rows = this.agents.rows;
    return rows.find(r => r.question) ?? rows.find(active) ?? rows[0];
  }
  private resetHistory() {
    this.reading = undefined;
    this.loaded = "empty";
    this.lines = [];
  }
  private choose(row: AgentRow | undefined, detail: boolean) {
    this.followSelection = true;
    if (this.selected !== row?.id) {
      this.resetHistory();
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
    for (const [id, reply] of this.answers) {
      if (!this.agents.rows.some(row => row.id === id && row.question?.id === reply.requestId)) this.answers.delete(id);
    }
    if (this.replying && !this.reply) {
      // An expired prompt must not turn the next Enter into a send to the worker.
      if (!this.sending && !this.row?.question) this.detail = false;
      this.replying = undefined;
    }
    if (this.confirm && (!this.row || !active(this.row))) this.confirm = undefined;
    if (!this.close) return;
    if (this.tab === "agents") {
      if (!this.row) {
        const replacement = this.agents.rows.find(r => r.name === this.selectedName);
        this.choose(replacement ?? this.preferred(), Boolean(replacement && this.detail && this.sending));
      }
      void this.load();
    }
    this.changed();
  }
  private async load() {
    const row = this.row, feed = this.agents.feed;
    if (!row || !feed || this.loaded === "terminal") return;
    if (this.reading) { this.reading.dirty = true; return; }
    // Coalesce updates for one selection. Moving away detaches that read immediately,
    // so a slow history cannot delay or replace the newly selected conversation.
    const read = this.reading = { dirty: false };
    try {
      const lines = await feed.history(row.id);
      if (this.reading !== read || !this.row) return;
      this.lines = lines.map((line, i) => {
        const old = this.lines[i];
        return old?.kind === line.kind && old.text === line.text ? old : line;
      });
      this.loaded = active(row) ? "live" : "terminal";
    } catch (error) {
      if (this.reading === read) this.error = String(error);
    } finally {
      if (this.reading === read) {
        this.reading = undefined;
        this.changed();
        if (read.dirty) void this.load();
      }
    }
  }
  private async action(id: string, run: () => Promise<void>, text?: string) {
    if (this.pending.has(id) || this.selected !== id) return;
    const draft = this.view;
    this.pending.add(id);
    this.error = "";
    try { await run(); }
    catch (error) {
      if (draft && text && !draft.hasDraft) draft.editor.setText(text);
      if (this.close && this.tab === "agents" && id === this.selected) this.error = String(error);
      else if (this.agents.feed) this.ctx.ui.notify(String(error), "error");
    } finally { this.pending.delete(id); this.update(); }
  }
  private send(text: string) {
    const row = this.row, feed = this.agents.feed;
    if (!row || !feed) return;
    void this.action(row.id, () => feed.send(row.id, text, row.state === "interrupted"), text);
  }
  private startReply(row: AgentRow) {
    const q = row.question!;
    let reply = this.answers.get(row.id);
    if (reply?.requestId !== q.id) {
      const input = this.createView(s => this.answer(s));
      if (q.method === "editor" && q.message) input.editor.setText(q.message);
      reply = { id: row.id, requestId: q.id, index: 0, input };
      this.answers.set(row.id, reply);
    }
    reply.index = 0;
    this.replying = reply;
  }
  private answer(value: string | boolean | null) {
    const reply = this.reply, feed = this.agents.feed;
    if (!reply || !feed) return;
    void this.action(reply.id, async () => {
      await feed.respond(reply.id, reply.requestId, value);
      if (this.answers.get(reply.id) === reply) this.answers.delete(reply.id);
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
      if (this.pastedTo === undefined) this.pastedTo = composer ?? null;
      this.pastedTo?.editor.handleInput(data);
      if (data.includes("\x1b[201~")) this.pastedTo = undefined;
      return;
    }
    const row = this.row;
    const enter = matchesKey(data, "return");
    if (isKeyRepeat(data) && (enter || matchesKey(data, "tab") || matchesKey(data, "shift+tab"))) return;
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
    const open = list && (enter || matchesKey(data, "right"));
    if (list && !this.followSelection && (matchesKey(data, "x") || open)) {
      this.followSelection = true;
      if (![...this.hits.values()].includes(this.selected ?? "")) return;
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
      if (!row) return;
      const q = row.question;
      if (this.replying && !this.reply) { this.update(); return; }
      if (this.replying && q) {
        const choices = optionsFor(q);
        if (choices?.length) {
          if (matchesKey(data, "up")) this.replying.index = Math.max(0, this.replying.index - 1);
          if (matchesKey(data, "down")) this.replying.index = Math.min(choices.length - 1, this.replying.index + 1);
          if (enter) this.answer(q.method === "confirm" ? this.replying.index === 1 : choices[this.replying.index]!);
          return;
        }
      } else if (list) {
        if (matchesKey(data, "up") || matchesKey(data, "k")) this.move(-1);
        if (matchesKey(data, "down") || matchesKey(data, "j")) this.move(1);
        if (open) {
          this.detail = true;
          if (q) this.startReply(row);
        }
        return;
      } else if (row.readOnly) return;
      else if (q) {
        if (enter) this.startReply(row);
        return;
      }
    }
    if (composer) {
      composer.editor.disableSubmit = this.tab === "side" ? this.side.busy : this.sending || row?.state === "finishing";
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
      const { glyph, color, elapsed, state } = agentStatus(row, now);
      const status = state === "running" ? elapsed : row.question ? "input" : state;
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

  private agentHint(row: AgentRow | undefined, reply: Reply | undefined, draft: boolean) {
    if (!this.focused) return "Ctrl+/ agents";
    if (!row) return "Tab side · q hide";
    if (this.confirm === row.id) return "Stop agent? " + (this.detail ? "Ctrl+C" : "x") + " again · Esc cancel";
    if (!this.detail) return row.question ? "Enter to answer · ↑↓ select" : "↑↓ select · Enter chat · q hide";
    if (this.sending) return "Sending…";
    if (reply) return "Enter reply · Ctrl+C " + (draft ? "clear" : "decline");
    if (row.question) return "Enter to answer · ⇧Tab list";
    if (row.state === "finishing") return "Finishing… · ⇧Tab list";
    if (row.readOnly) return "Read-only history · ⇧Tab list";
    if (row.state === "interrupted") return "Enter resumes interrupted agent";
    const send = active(row) ? "Enter steer" : "Enter resume";
    const control = draft ? " · Ctrl+C clear" : active(row) ? " · Ctrl+C stop" : "";
    return send + control + " · ⇧Tab list";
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
    const reply = agents ? this.reply : undefined;
    const choices = optionsFor(q);
    const composer = this.composer;
    const draft = Boolean(composer?.hasDraft);
    const compose = Boolean(composer);
    if (view) view.editor.focused = compose && this.focused;
    let hint = "", info = "";
    if (agents) {
      if (row) {
        const position = (this.agents.rows.indexOf(row) + 1) + "/" + this.agents.rows.length;
        lines.push(theme.fg("borderMuted", "─".repeat(inner)), theme.bold(clean(row.name)) + theme.fg("dim", "  " + position));
        if (q && !reply) lines.push(theme.fg("warning", clean(q.title)));
        info = [row.workflow ? "workflow" : "worker", row.model].filter(Boolean).join(" · ");
      }
      hint = this.agentHint(row, reply, draft);
    } else {
      hint = !this.focused ? (this.side.busy ? "Working…  Ctrl+/ side" : "Ctrl+/ side")
        : this.side.busy ? "Esc stop · Ctrl+/ main"
        : draft ? "Ctrl+/ main · Ctrl+C clear" : "Ctrl+/ main · Ctrl+D hide";
      info = [this.side.model ?? this.ctx.model?.id, this.side.thinking ?? this.ctx.thinkingLevel].filter(Boolean).join(" · ");
    }
    const room = height - lines.length - 2;
    if (room > 0 && view) {
      const empty = agents ? [theme.fg("dim", this.loaded === "empty" ? "Loading…" : "No messages yet.")]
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
