import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { Container, HStack, type Component, type OverlayHandle, type TUI, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { PaneSelection } from "./selection.ts";

export const MIN_SPLIT = 86;
const MAIN_MIN = 48;
const MIN_WIDTH = { left: 24, right: 32 };
type Edge = "left" | "right";
type Mouse = { button?: TuiMouseEvent["button"] } & Pick<TuiMouseEvent, "type" | "screenX" | "y" | "wheelDelta">;
type Pane = {
  render(theme: Theme, width: number, height: number): string[];
  handleInput(data: string): void | Promise<void>;
  pointer(x: number, y: number, wheel?: number, focusOnly?: boolean): void | Promise<void>;
  setFocused(value: boolean): void;
  invalidate(): void;
  dispose(): void;
};
type Slot = { pane: Pane; handle?: OverlayHandle; frame: string[] };
type Gesture = { columns: number; rows: number } & (
  | { kind: "resize"; edge: Edge; offset: number }
  | { kind: "left"; x: number; y: number; focusOnly: boolean }
  | { kind: "main" | "right"; range: PaneSelection; focusOnly: boolean }
);
// Fullscreen Pi exposes a layout root; regular Pi exposes its list of children.
type Screen = TUI & { getFocusedComponent?(): Component | null; layoutRoot?: Component; setLayoutRoot?(root: Component): void };

export function sidebarWidth(columns: number, preferred?: number): number {
  if (columns < MIN_SPLIT) return columns;
  const desired = preferred ?? Math.min(46, Math.max(32, Math.round(columns * 0.27)));
  return Math.min(Math.max(MIN_WIDTH.left, desired), columns - MAIN_MIN);
}

/** Never steal the last 48 columns from Main. Shrinking is temporary. */
export function splitWidths(columns: number, left: number, right: number, active?: Edge) {
  if (columns < MIN_SPLIT) return { left: active === "left" ? columns : 0, right: active === "right" ? columns : 0 };
  const space = columns - MAIN_MIN;
  if (left && right && left + right > space) {
    if (space < MIN_WIDTH.left + MIN_WIDTH.right) return active === "right" ? { left: 0, right } : { left, right: 0 };
    left = Math.min(space - MIN_WIDTH.right, Math.max(MIN_WIDTH.left, Math.round(space * left / (left + right))));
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
  private gesture?: Gesture;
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
    const right = this.slots.right ? Math.min(columns - MAIN_MIN, Math.max(MIN_WIDTH.right, preferred)) : 0;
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
  }
  private remove(edge: Edge) {
    const slot = this.slots[edge];
    if (!slot) return;
    this.cancelGesture();
    const tui = this.screen!;
    if (edge === "left" && this.holding && this.width(edge) && slot.frame.length && tui.showOverlay) {
      const width = this.width(edge);
      this.snapshot = tui.showOverlay({ render: () => slot.frame, invalidate() {} }, {
        anchor: "top-left", width, maxHeight: "100%", nonCapturing: true, visible: w => w >= MIN_SPLIT,
      });
    }
    delete this.slots[edge];
    if (this.active === edge) this.active = undefined;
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
            if (focused !== value) dock.cancelGesture();
            focused = value;
            if (value) dock.active = dock.recent = edge;
            else if (dock.active === edge) dock.active = undefined;
            pane.setFocused(value);
          },
          invalidate: () => pane.invalidate(),
          render: (width: number) => slot!.frame = this.width(edge) ? pane.render(theme, width, this.height) : [],
          handleMouse: this.fullscreenMouse,
          handleInput: (data: string) => this.afterInput(pane.handleInput(data)),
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

  private cancelGesture() {
    if (this.gesture && "range" in this.gesture) this.gesture.range.cancel();
    this.gesture = undefined;
  }

  private fullscreenMouse = (event: TuiMouseEvent) => {
    // Already focused Main keeps Pi's native clicks and double-click selection.
    if (this.mouse(event)) return { handled: true, capture: Boolean(this.gesture) };
  };

  private mouse(event: Mouse) {
    if (!this.screen) return;
    if (event.button === "middle" || event.button === "right") {
      this.cancelGesture();
      return;
    }
    const { columns, rows } = this.screen.terminal;
    const { left, right } = this.widths(columns);
    const { type, screenX: x, y } = event;
    const gesture = this.gesture;
    if (type === "drag" || type === "release") {
      if (!gesture) return;
      if (columns !== gesture.columns || rows !== gesture.rows) {
        this.cancelGesture();
        return true;
      }
      if (type === "release") this.gesture = undefined;
      if (gesture.kind === "resize") {
        const { edge, offset } = gesture;
        const width = edge === "left" ? x + offset : columns - x + offset;
        if (width !== (edge === "left" ? left : right)) this.resize(edge, width, columns, left, right);
      } else if (gesture.kind === "left") {
        // Sessions has no text selection. A drag must never open the row underneath.
        this.gesture = undefined;
        if (type === "release" && x === gesture.x && y === gesture.y) this.pointer("left", x, y, undefined, gesture.focusOnly);
      } else if (type === "drag") gesture.range.drag(event);
      else {
        const click = gesture.range.release(event, this.copyError);
        if (gesture.kind === "main") return gesture.focusOnly || !click;
        if (click) this.pointer("right", x - (columns - right), y, undefined, gesture.focusOnly);
      }
      return true;
    }
    if (type !== "press" && type !== "wheel") return;
    this.cancelGesture();
    if (x < 0 || x >= columns || y < 0 || y >= rows) return;
    const edge = x < left ? "left" : x >= columns - right ? "right" : undefined;
    const local = edge === "right" ? x - (columns - right) : x;
    if (type === "wheel") {
      if (!edge) return;
      this.pointer(edge, local, y, event.wheelDelta);
      return true;
    }
    if (edge && (edge === "left" ? local >= left - 2 : local < 2)) {
      if (columns >= MIN_SPLIT) this.gesture = { kind: "resize", edge, columns, rows, offset: edge === "left" ? left - x : local };
      return true;
    }
    const focusOnly = this.active !== edge;
    if (focusOnly) {
      if (edge) this.focus(edge);
      else this.chat();
    }
    if (edge === "left") this.gesture = { kind: "left", x, y, columns, rows, focusOnly };
    else {
      const col = edge ? columns - right + 2 : left;
      const width = edge ? right - 2 : columns - left - right;
      this.gesture = { kind: edge ?? "main", columns, rows, focusOnly, range: new PaneSelection(this.screen, col, width, event) };
    }
    return Boolean(edge || focusOnly);
  }

  private resize(edge: Edge, width: number, columns: number, left: number, right: number) {
    const space = columns - MAIN_MIN;
    const other = edge === "left" ? "right" : "left";
    const opposite = edge === "left" ? right : left;
    const max = space - (opposite ? MIN_WIDTH[other] : 0);
    const next = Math.min(max, Math.max(MIN_WIDTH[edge], width));
    this[`${edge}Width`] = next;
    if (next + opposite > space) this[`${other}Width`] = space - next;
    this.redraw();
  }

  private pointer(edge: Edge, local: number, y: number, wheel?: number, focusOnly = false) {
    this.afterInput(this.slots[edge]?.pane.pointer(local, y, wheel, focusOnly));
  }

  private afterInput(pending: void | Promise<void>) {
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
    const off = observeMouse(tui, Boolean(layoutRoot), event => this.mouse(event), () => this.cancelGesture());
    this.release = () => {
      off();
      if (layoutRoot && tui.layoutRoot === split) tui.setLayoutRoot!(layoutRoot);
      else if (children?.[0] === split) children.splice(0, 1, ...chat.children);
    };
  }
}

function observeMouse(tui: TUI, fullscreen: boolean, send: (event: Mouse) => void, cancel: () => void) {
  if (!tui.addInputListener) return () => {};
  const regular = !fullscreen && typeof tui.terminal.write === "function";
  const listen = (data: string) => {
    if (data === "\x1b[O") cancel();
    if (!regular) return;
    if (data === "\x1b[O" || data === "\x1b[I") return { consume: true };
    const match = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/.exec(data);
    if (!match) return;
    const button = Number(match[1]) & ~28; // Strip Shift, Alt and Ctrl, as in fullscreen.
    const screenX = Number(match[2]) - 1, y = Number(match[3]) - 1;
    if (match[4] === "m") {
      send({ type: "release", screenX, y, button: button === 1 ? "middle" : button === 2 ? "right" : "left" });
    } else if (button === 0 || button === 32) {
      send({ type: button ? "drag" : "press", screenX, y });
    } else if (button === 64 || button === 65) {
      send({ type: "wheel", screenX, y, wheelDelta: button === 64 ? -1 : 1 });
    }
    return { consume: true };
  };
  const off = tui.addInputListener(listen);
  // Pi 1.4 and 1.10 consume focus-out in its fullscreen listener. Observe it first,
  // preserving the order of all other listeners and leaving the event intact.
  const listeners = fullscreen && Reflect.get(tui, "inputListeners");
  if (listeners instanceof Set && listeners.has(listen)) {
    for (const listener of [...listeners]) {
      if (listener === listen) break;
      listeners.delete(listener);
      listeners.add(listener);
    }
  }
  if (regular) tui.terminal.write("\x1b[?1002h\x1b[?1004h\x1b[?1006h");
  return () => {
    off();
    if (regular) tui.terminal.write("\x1b[?1006l\x1b[?1004l\x1b[?1002l");
  };
}
