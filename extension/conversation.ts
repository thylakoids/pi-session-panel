import { getMarkdownTheme, getSelectListTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { Editor, Markdown, stripTerminalSequences, wrapTextWithAnsi, type TUI } from "@earendil-works/pi-tui";
import type { ChatLine } from "./side.ts";

/** Per-thread composer and viewport. No transport, focus routing or launch policy here. */
export class ConversationView {
  readonly editor: Editor;
  private top = 0;
  private limit = 0;
  page = 1;
  private following = true;
  private markdown = new WeakMap<ChatLine, { source: string; block: Markdown }>();

  constructor(tui: TUI, theme: Theme, submit: (text: string) => void) {
    this.editor = new Editor(tui, {
      borderColor: line => theme.fg(this.editor.focused ? "accent" : "borderMuted", line),
      selectList: getSelectListTheme(),
    });
    this.editor.onSubmit = text => {
      if (!text) return;
      this.editor.addToHistory(text);
      this.following = true;
      submit(text);
    };
  }
  get hasDraft() { return Boolean(this.editor.getText()); }
  get remaining() { return this.limit - this.top; }
  invalidate() { this.editor.invalidate(); this.markdown = new WeakMap(); }
  scroll(delta: number) {
    this.top = Math.max(0, Math.min(this.limit, this.top + delta));
    this.following = this.top === this.limit;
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

  render(theme: Theme, width: number, height: number, messages: ChatLine[], empty: string[], compose: boolean) {
    const editor = compose ? this.editor.render(width) : [];
    const body: string[] = [];
    for (const line of messages) {
      if (body.length && line.kind !== "tool") body.push("");
      for (const part of this.message(line, theme, width)) body.push(part);
    }
    if (!body.length) body.push(...empty);
    const room = Math.max(0, height - editor.length);
    this.page = Math.max(1, room - 1);
    this.limit = Math.max(0, body.length - room);
    this.top = this.following ? this.limit : Math.min(this.limit, this.top);
    const lines = body.slice(this.top, this.top + room);
    while (lines.length < room) lines.push("");
    return [...lines, ...editor].slice(-height);
  }
}
