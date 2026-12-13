import { getMarkdownTheme, getSelectListTheme, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { Editor, Markdown, isKeyRelease, isKeyRepeat, matchesKey, stripTerminalSequences,
  truncateToWidth, visibleWidth, wrapTextWithAnsi, type TUI } from "@earendil-works/pi-tui";
import type { ChatLine } from "./side.ts";

interface Conversation {
  readonly lines: ChatLine[];
  readonly busy: boolean;
  readonly model?: string;
  readonly thinking?: string;
  ask(ctx: ExtensionContext, text: string): Promise<void>;
  stop(): void;
}

/** The view owns editing and scrolling, not the lifetime of the running conversation. */
export class ConversationView {
  private editor: Editor;
  private top = 0;
  private limit = 0;
  private page = 1;
  private following = true;
  private confirm = false;
  private pasting = false;
  private hideAt = 0;
  private markdown = new WeakMap<ChatLine, { source: string; block: Markdown }>();
  private close = () => {};

  private readonly chat: Conversation;
  private readonly ctx: ExtensionContext;
  private readonly main: () => void;
  private readonly discard: () => void;

  constructor(tui: TUI, theme: Theme, chat: Conversation, ctx: ExtensionContext,
    main: () => void, discard: () => void) {
    this.chat = chat;
    this.ctx = ctx;
    this.main = main;
    this.discard = discard;
    this.editor = new Editor(tui, {
      borderColor: line => theme.fg(this.editor.focused ? "accent" : "borderMuted", line),
      selectList: getSelectListTheme(),
    });
    this.editor.onSubmit = text => {
      if (!text) return;
      this.editor.addToHistory(text);
      this.following = true;
      void chat.ask(ctx, text);
    };
  }

  mount(close: () => void) { this.close = close; return this; }
  get hasDraft() { return Boolean(this.editor.getText()); }
  setFocused(focused: boolean) { this.editor.focused = focused; this.confirm = false; }
  invalidate() { this.editor.invalidate(); this.markdown = new WeakMap(); }
  dispose() { this.setFocused(false); this.close = () => {}; }

  private scroll(delta: number) {
    this.top = Math.max(0, Math.min(this.limit, this.top + delta));
    this.following = this.top === this.limit;
  }
  private clear() {
    if (this.confirm) { this.close(); this.discard(); }
    else this.confirm = true;
  }
  pointer(x: number, y: number, wheel = 0) {
    if (wheel) this.scroll(wheel);
    else if (y === 0 && x >= this.hideAt) this.close();
    else if (y === 0 && x >= this.hideAt - 4) this.clear();
  }
  handleInput(data: string) {
    if (isKeyRelease(data)) return;
    const paste = this.pasting || data.includes("\x1b[200~");
    this.pasting = paste && !data.includes("\x1b[201~");
    if (!paste) {
      if (matchesKey(data, "ctrl+d") && !this.hasDraft) {
        if (!isKeyRepeat(data)) this.clear();
        return;
      }
      if (this.confirm) { this.confirm = false; if (matchesKey(data, "escape")) return; }
      if (matchesKey(data, "escape")) { if (!isKeyRepeat(data)) this.close(); return; }
      if (matchesKey(data, "ctrl+c") && this.chat.busy) { this.chat.stop(); return; }
      if (matchesKey(data, "ctrl+alt+b") || (matchesKey(data, "left") && !this.hasDraft)) { if (!isKeyRepeat(data)) this.main(); return; }
      if (matchesKey(data, "pageUp")) { this.scroll(-this.page); return; }
      if (matchesKey(data, "pageDown")) { this.scroll(this.page); return; }
    }
    this.editor.disableSubmit = this.chat.busy;
    this.editor.handleInput(data);
  }

  private message(line: ChatLine, theme: Theme, width: number): readonly string[] {
    if (line.kind === "assistant") {
      let cached = this.markdown.get(line);
      if (!cached) {
        cached = { source: "", block: new Markdown("", 0, 0, getMarkdownTheme()) };
        this.markdown.set(line, cached);
      }
      if (cached.source !== line.text) {
        cached.source = line.text;
        cached.block.setText(stripTerminalSequences(line.text));
      }
      return cached.block.render(width);
    }
    const color = line.kind === "user" ? "accent" : line.kind === "error" ? "error" : "muted";
    const text = (line.kind === "user" ? "› " : "") + stripTerminalSequences(line.text);
    return wrapTextWithAnsi(theme.fg(color, text), width);
  }

  render(theme: Theme, width: number, height: number): string[] {
    const inner = Math.max(1, width - 3);
    const focused = this.editor.focused;
    const accent = focused ? "accent" : "borderMuted";
    const title = theme.fg(focused ? "accent" : "muted", theme.bold("Side chat"));
    const controls = theme.fg("muted", " ×   ›");
    this.hideAt = width - 3;
    const header = title + " ".repeat(Math.max(0, inner - visibleWidth(title) - visibleWidth(controls))) + controls;
    const editor = this.editor.render(inner);
    const body: string[] = [];
    for (const line of this.chat.lines) {
      if (body.length && line.kind !== "tool") body.push("");
      for (const part of this.message(line, theme, inner)) body.push(part);
    }
    if (!body.length) body.push("", theme.fg("muted", "Ask about this conversation."), "", theme.fg("dim", "Answers stay here."));
    const room = Math.max(0, height - editor.length - 4);
    this.page = Math.max(1, room - 1);
    this.limit = Math.max(0, body.length - room);
    this.top = this.following ? this.limit : Math.min(this.limit, this.top);
    const bodyLines = body.slice(this.top, this.top + room);
    while (bodyLines.length < room) bodyLines.push("");
    const model = this.chat.model ?? this.ctx.model?.id;
    const info = [model, this.chat.thinking ?? this.ctx.thinkingLevel].filter(Boolean).join(" · ");
    const hint = this.confirm ? theme.fg("warning", "Discard? Ctrl+D / × · Esc cancel")
      : this.chat.busy ? theme.fg(focused ? "accent" : "dim", focused ? "Working…  Ctrl+C stop" : "Working…  → side")
      : theme.fg("dim", focused ? "← main  Esc hide  Ctrl+D clear" : "→ side");
    const footer = this.top < this.limit ? "↓ " + (this.limit - this.top) + " more" : info;
    const lines = [header, theme.fg("borderMuted", "─".repeat(inner)), ...bodyLines, ...editor, hint, theme.fg("dim", footer)];
    const divider = theme.fg(accent, "│");
    return lines.slice(-height).map(line => truncateToWidth(divider + " " + line, width, "", true));
  }
}
