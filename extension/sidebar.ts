import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Container, HStack, type Component, type OverlayHandle, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { PaneSelection } from "./selection.ts";

export const MIN_SPLIT = 86;
type Edge = "left" | "right";
type Mouse = Pick<TuiMouseEvent, "type" | "screenX" | "y" | "wheelDelta">;
type Pane = {
  render(theme: Theme, width: number, height: number): string[];
  handleInput(data: string): void | Promise<void>;
  pointer(x: number, y: number, wheel?: number, focusOnly?: boolean): void | Promise<void>;
  setFocused(value: boolean): void;
  invalidate(): void;
  dispose(): void;
};
type Slot = { pane: Pane; handle?: OverlayHandle; frame: string[] };
// Fullscreen Pi exposes a layout root; regular Pi exposes its list of children.
type Screen = TUI & { getFocusedComponent?(): Component | null; layoutRoot?: Component; setLayoutRoot?(root: Component): void };

export function sidebarWidth(columns: number, preferred?: number): number {
  if (columns < MIN_SPLIT) return columns;
  const desired = preferred ?? Math.min(46, Math.max(32, Math.round(columns * 0.27)));
  return Math.min(Math.max(24, desired), columns - 48);
}

/** Never steal the last 48 columns from Main. Shrinking is temporary. */
export function splitWidths(columns: number, left: number, right: number, active?: Edge) {
  if (columns < MIN_SPLIT) return { left: active === "left" ? columns : 0, right: active === "right" ? columns : 0 };
  const space = columns - 48;
  if (left && right && left + right > space) {
    if (space < 24 + 32) return active === "right" ? { left: 0, right } : { left, right: 0 };
    left = Math.min(space - 32, Math.max(24, Math.round(space * left / (left + right))));
    right = space - left;
  }
  return { left, right };
}

/** One split, one focus owner and one drag gesture, regardless of open order. */
export class WorkspaceLayout {
  leftWidth?: number;
  rightWidth?: number;
  private slots: Partial<Record<Edge, Slot>> = {};
  private screen?: Screen;
  private main?: Component | null;
  private active?: Edge;
  private recent: Edge = "left";
  private release?: () => void;
  private dragging?: Edge;
  private selection?: { range: PaneSelection; right: boolean; focusOnly: boolean };
  private copyError = () => {};
  private holding = false;
  private snapshot?: OverlayHandle;

  get focusedEdge() { return this.active; }
  has(edge: Edge) { return Boolean(this.slots[edge]); }
  get height() { return Math.max(1, this.screen?.terminal.rows ?? 40); }
  private widths(columns: number) {
    if (columns < MIN_SPLIT) return splitWidths(columns, 0, 0, this.active);
    const left = this.slots.left || this.snapshot ? sidebarWidth(columns, this.leftWidth) : 0;
    const preferred = this.rightWidth ?? Math.round(columns * 0.35);
    const right = this.slots.right ? Math.min(columns - 48, Math.max(32, preferred)) : 0;
    return splitWidths(columns, left, right, this.active ?? this.recent);
  }
  width(edge: Edge) { return this.widths(this.screen?.terminal.columns ?? 100)[edge]; }
  redraw = () => this.screen?.requestRender();
  focus(edge: Edge) {
    if (!this.slots[edge]) return;
    this.recent = edge;
    this.slots[edge]?.handle?.focus();
  }
  chat = () => {
    if (this.active) this.slots[this.active]?.handle?.unfocus({ target: this.main ?? null });
  };

  // Hold the old painted cells across Pi's resetExtensionUI, not any input handlers.
  hold() {
    this.holding = true;
    return () => {
      this.holding = false;
      this.snapshot?.hide();
      this.snapshot = undefined;
      this.detachIfEmpty();
    };
  }
  private detachIfEmpty() {
    if (this.slots.left || this.slots.right || this.snapshot) return;
    this.release?.();
    this.release = undefined;
    this.screen = undefined;
    this.main = undefined;
    this.dragging = undefined;
  }
  private remove(edge: Edge) {
    const slot = this.slots[edge];
    if (!slot) return;
    this.cancelSelection();
    const tui = this.screen!;
    if (edge === "left" && this.holding && this.width(edge) && slot.frame.length && tui.showOverlay) {
      const width = this.width(edge);
      this.snapshot = tui.showOverlay({ render: () => slot.frame, invalidate() {} }, {
        anchor: "top-left", width, maxHeight: "100%", nonCapturing: true, visible: w => w >= MIN_SPLIT,
      });
    }
    delete this.slots[edge];
    if (this.active === edge) this.active = undefined;
    if (this.dragging === edge) this.dragging = undefined;
    slot.pane.dispose();
    this.detachIfEmpty();
  }
  dispose() { this.remove("right"); this.remove("left"); }

  async open(context: ExtensionContext, edge: Edge, focus: boolean,
    build: (tui: TUI, theme: Theme, close: () => void) => Pane): Promise<void> {
    if (this.has(edge)) { if (focus) this.focus(edge); return; }
    let slot: Slot | undefined;
    const dock = this;
    const dispose = () => { if (slot && this.slots[edge] === slot) this.remove(edge); };
    try {
      await context.ui.custom<void>((tui, theme, _keys, done) => {
        const close = () => { if (this.active === edge) this.chat(); done(); };
        const pane = build(tui, theme, close);
        slot = this.slots[edge] = { pane, frame: [] };
        this.copyError = () => context.ui.notify("Copy failed", "warning");
        if (!this.screen) this.attach(tui);
        let focused = false;
        return {
          get focused() { return focused; },
          set focused(value: boolean) {
            focused = value;
            if (value) dock.active = dock.recent = edge;
            else if (dock.active === edge) dock.active = undefined;
            pane.setFocused(value);
          },
          invalidate: () => pane.invalidate(),
          render: (width: number) => slot!.frame = this.width(edge) ? pane.render(theme, width, this.height) : [],
          handleMouse: this.fullscreenMouse,
          handleInput: (data: string) => {
            const pending = pane.handleInput(data);
            this.redraw();
            if (pending) void pending.finally(this.redraw);
          },
          dispose,
        };
      }, {
        overlay: true,
        overlayOptions: () => ({
          anchor: edge === "left" ? "top-left" : "top-right", nonCapturing: true,
          get width() { return Math.max(1, dock.width(edge)); }, maxHeight: "100%",
        }),
        onHandle: h => { slot!.handle = h; if (focus) this.focus(edge); else slot!.pane.setFocused(false); },
      });
    } finally { dispose(); }
  }

  private cancelSelection() {
    this.selection?.range.cancel();
    this.selection = undefined;
  }

  private fullscreenMouse = (event: TuiMouseEvent) => {
    if (event.type === "press" && event.button !== "left") return;
    // Pi handles clicks within an already focused Main. A cross-pane press
    // only changes focus, and can still begin a drag in the destination.
    if (this.mouse(event)) return { handled: true, capture: Boolean(this.dragging || this.selection) };
  };

  private mouse(event: Mouse) {
    const columns = this.screen!.terminal.columns;
    const { left, right } = this.widths(columns);
    const x = event.screenX;
    if (event.type === "press" || event.type === "wheel") this.cancelSelection();
    if (event.type === "press") this.dragging = undefined;
    if (event.type === "drag" && this.selection) {
      this.selection.range.drag(event);
      return true;
    }
    if (event.type === "release") {
      this.dragging = undefined;
      const selection = this.selection;
      this.selection = undefined;
      if (!selection) return;
      const click = selection.range.release(event, this.copyError);
      if (click && selection.right && this.active === "right") {
        this.pointer("right", click.screenX - (columns - right), click.y, undefined, selection.focusOnly);
      }
      return selection.right || selection.focusOnly || !click;
    }
    if (event.type === "drag" && this.dragging && columns >= MIN_SPLIT) {
      const edge = this.dragging;
      const both = left > 0 && right > 0;
      const max = columns - 48 - (both ? (edge === "left" ? 32 : 24) : 0);
      if (edge === "left") {
        this.leftWidth = Math.min(max, Math.max(24, x + 1));
        if (both && this.leftWidth + right > columns - 48) this.rightWidth = columns - 48 - this.leftWidth;
      } else {
        this.rightWidth = Math.min(max, Math.max(32, columns - x));
        if (both && this.rightWidth + left > columns - 48) this.leftWidth = columns - 48 - this.rightWidth;
      }
      this.redraw();
      return;
    }
    if (event.type !== "press" && event.type !== "wheel") return;
    const edge = x < left ? "left" : x >= columns - right ? "right" : undefined;
    if (!edge) {
      if (event.type === "press") {
        const focusOnly = Boolean(this.active);
        this.chat();
        this.selection = { range: new PaneSelection(this.screen!, left, columns - left - right, event), right: false, focusOnly };
        return focusOnly;
      }
      return;
    }
    const local = edge === "left" ? x : x - (columns - right);
    if (event.type === "press") {
      if (columns >= MIN_SPLIT && (edge === "left" ? local >= left - 2 : local < 2)) {
        this.dragging = edge;
        return true;
      }
      const focusOnly = this.active !== edge;
      if (focusOnly) this.focus(edge);
      if (edge === "right") {
        this.selection = { range: new PaneSelection(this.screen!, columns - right + 2, right - 2, event), right: true, focusOnly };
      } else this.pointer(edge, local, event.y, undefined, focusOnly);
      return true;
    }
    this.pointer(edge, local, event.y, event.wheelDelta);
    return true;
  }

  private pointer(edge: Edge, local: number, y: number, wheel?: number, focusOnly = false) {
    const pending = this.slots[edge]?.pane.pointer(local, y, wheel, focusOnly);
    if (pending) void pending.finally(this.redraw);
    this.redraw();
  }

  private attach(tui: Screen) {
    this.screen = tui;
    this.main = tui.getFocusedComponent?.();
    const { layoutRoot, children } = tui;
    const chat = new Container();
    if (!layoutRoot && children) chat.children = children.slice();
    const spacer = (edge: Edge) => ({
      render: (w: number) => [" ".repeat(w < MIN_SPLIT ? 0 : this.widths(w)[edge])], invalidate() {},
    });
    const split: Component = new HStack([{ component: spacer("left"), shrink: 0 },
      { component: layoutRoot ?? chat, basis: 0, grow: 1 }, { component: spacer("right"), shrink: 0 }]);
    split.handleMouse = this.fullscreenMouse;
    if (layoutRoot && tui.setLayoutRoot) tui.setLayoutRoot(split);
    else children?.splice(0, children.length, split);
    const off = !layoutRoot && typeof tui.addInputListener === "function" && typeof tui.terminal.write === "function"
      ? regularMouse(tui, e => this.mouse(e)) : undefined;
    const offBlur = tui.addInputListener?.(data => {
      if (data === "\x1b[O") { this.cancelSelection(); this.dragging = undefined; }
      return undefined;
    });
    this.release = () => {
      offBlur?.();
      off?.();
      if (layoutRoot && tui.layoutRoot === split) tui.setLayoutRoot!(layoutRoot);
      else if (children?.[0] === split) children.splice(0, 1, ...chat.children);
    };
  }
}

function regularMouse(tui: TUI, send: (event: Mouse) => void) {
  const off = tui.addInputListener(data => {
    const match = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/.exec(data);
    if (!match) return;
    const button = Number(match[1]), screenX = Number(match[2]) - 1, y = Number(match[3]) - 1;
    const type = match[4] === "m" ? "release" : button === 32 ? "drag" : button === 0 ? "press" : "wheel";
    if (type !== "wheel" || button === 64 || button === 65) {
      send({ type, screenX, y, wheelDelta: type === "wheel" ? (button === 64 ? -1 : 1) : undefined });
    }
    return { consume: true };
  });
  tui.terminal.write("\x1b[?1002h\x1b[?1006h");
  return () => { off(); tui.terminal.write("\x1b[?1006l\x1b[?1002l"); };
}
