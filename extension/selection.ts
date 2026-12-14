import { copyToClipboard } from "@earendil-works/pi-coding-agent";
import { sliceByColumn, stripTerminalSequences, visibleWidth, type OverlayHandle, type TUI } from "@earendil-works/pi-tui";

type Screen = TUI & {
  getScreenLines?(): string[];
  hasActiveSelection?(): boolean;
  resetTextSelection?(): void;
  captureRenderState?(): { previousLines: string[] };
};
type Point = { screenX: number; y: number };

// While an overlay is visible Pi selects across the entire screen, not the
// transcript's ScrollView. Freeze only the visible cells of the starting pane.
export class PaneSelection {
  private overlay?: OverlayHandle;
  private lines: string[];
  private start: Point;
  private end: Point;
  private screen: Screen;
  private col: number;
  private width: number;
  private columns: number;
  private rows: number;

  constructor(screen: Screen, col: number, width: number, point: Point) {
    this.screen = screen;
    this.col = col;
    this.width = width;
    this.columns = screen.terminal.columns;
    this.rows = screen.terminal.rows;
    this.start = this.end = point;
    // Keep native double-click word selection, but don't let the next click
    // expand to a screen-wide line across both dividers.
    if (screen.hasActiveSelection?.()) screen.resetTextSelection?.();
    // Snapshot immutable rows now. Most presses are clicks and need no slicing.
    this.lines = screen.getScreenLines?.() ?? screen.captureRenderState?.().previousLines.slice(-this.rows) ?? [];
  }

  private selected() {
    const { start: a, end: b, width, col } = this;
    if (a.y === b.y && a.screenX === b.screenX) return [];
    const [first, last] = a.y < b.y || (a.y === b.y && a.screenX < b.screenX) ? [a, b] : [b, a];
    return this.lines.slice(first.y, last.y + 1).map((line, i) => {
      // Strict prefix excludes a cut grapheme; non-strict selection includes it.
      const before = i === 0 ? sliceByColumn(line, 0, first.screenX - col, true) : "";
      const from = visibleWidth(before);
      const to = first.y + i === last.y ? last.screenX - col + 1 : width;
      const text = stripTerminalSequences(sliceByColumn(line, from, to - from));
      const after = sliceByColumn(line, from + visibleWidth(text), width);
      return { text: text.trimEnd(), highlight: before + "\x1b[0;7m" + text + "\x1b[0m" + after };
    });
  }

  private move(point: Point) {
    if (!this.overlay) {
      this.screen.resetTextSelection?.();
      this.lines = this.lines.map(line => sliceByColumn(line, this.col, this.width, true));
    }
    this.end = {
      screenX: Math.max(this.col, Math.min(this.col + this.width - 1, point.screenX)),
      y: Math.max(0, Math.min(this.rows - 1, point.y)),
    };
  }

  drag(point: Point) {
    this.move(point);
    const selection = this;
    this.overlay ??= this.screen.showOverlay({
      render: () => this.selected().map(row => row.highlight), invalidate() {},
    }, {
      nonCapturing: true, col: this.col, width: this.width,
      get row() { return Math.min(selection.start.y, selection.end.y); },
      visible: (w, h) => w === this.columns && h === this.rows,
    });
    this.screen.requestRender();
  }

  release(point: Point, onError: () => void) {
    const { columns, rows } = this.screen.terminal;
    if (columns !== this.columns || rows !== this.rows) { this.cancel(); return; }
    if (!this.overlay && point.screenX === this.start.screenX && point.y === this.start.y) return this.start;
    this.move(point);
    this.overlay?.hide();
    const text = this.selected().map(row => row.text).join("\n");
    if (text.trim()) void this.copy(text).catch(onError);
  }

  copy(text: string) { return copyToClipboard(text); }
  cancel() {
    this.screen.resetTextSelection?.();
    this.overlay?.hide();
  }
}
