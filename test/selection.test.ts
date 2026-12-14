import { test } from "node:test";
import assert from "node:assert/strict";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ScrollView, TuiAltScreen, TuiMainScreen, stripTerminalSequences, visibleWidth, type Terminal } from "@earendil-works/pi-tui";
import { WorkspaceLayout } from "../extension/sidebar.ts";
import { PaneSelection } from "../extension/selection.ts";

for (const fullscreen of [true, false]) test(`isolated drag selection and clicks (${fullscreen ? "fullscreen" : "regular"})`, t => {
  const copied: string[] = [], native: string[] = [];
  t.mock.method(PaneSelection.prototype, "copy", async (text: string) => { copied.push(text); });
  let input: (data: string) => void;
  const terminal = {
    columns: 160, rows: 8, start(onInput: typeof input) { input = onInput; },
    stop() {}, hideCursor() {}, showCursor() {}, write() {}, moveBy() {},
  } as unknown as Terminal;
  const tui = fullscreen ? new TuiAltScreen(terminal, false, undefined, {
    copySelection: async text => { native.push(text); return true; },
  }) : new TuiMainScreen(terminal);
  const main = {
    render: () => [...Array(4).fill("offscreen"), "Main你好", "second", ...Array(6).fill("")],
    invalidate() {},
  };
  tui.addChild(main);
  if (tui instanceof TuiAltScreen) tui.setLayoutRoot(new ScrollView(main, { follow: "end" }));
  tui.setFocus(main);
  const workspace = new WorkspaceLayout();
  t.after(() => { workspace.dispose(); tui.stop(); });
  tui.start();
  const context = { ui: { custom(build: Function, options: any) {
    const component = build(tui, {}, {}, () => {});
    const handle = tui.showOverlay(component, options.overlayOptions());
    options.onHandle(handle);
    return new Promise(() => {});
  } } } as unknown as ExtensionContext;
  const clicks: unknown[] = [];
  for (const edge of ["left", "right"] as const) {
    void workspace.open(context, edge, false, () => ({
      render: () => edge === "left" ? Array(8).fill("sessions") :
        ["│ \x1b[31m右栏\x1b[0m", "│ next", "│ e\u0301😀!", ...Array(5).fill("│ ")],
      handleInput() {}, setFocused() {}, dispose() {}, invalidate() {},
      pointer: (...args) => { clicks.push([edge, ...args]); },
    }));
  }
  tui.renderNow();
  const left = workspace.width("left"), right = terminal.columns - workspace.width("right");
  const frame = () => tui instanceof TuiAltScreen ? tui.getScreenLines() : tui.captureRenderState().previousLines.slice(-terminal.rows);
  function mouse(x: number, y: number, action: number | "up" = 0) {
    input(`\x1b[<${action === "up" ? 0 : action};${x + 1};${y + 1}${action === "up" ? "m" : "M"}`);
    tui.renderNow();
  }
  assert.match(stripTerminalSequences(frame()[0]!), /sessions +Main你好 +│ 右栏/);
  mouse(left + 5, 0);
  mouse(right + 4, 1, 32);
  assert.equal(visibleWidth(frame()[0]!.split("\x1b[0;7m")[0]!), left + 4);
  assert.equal(visibleWidth(frame()[0]!), terminal.columns);
  mouse(right + 4, 1, "up");
  assert.deepEqual(copied, ["你好\nsecond"]);
  assert.ok(!frame()[0]!.includes("\x1b[0;7m"));
  mouse(right + 3, 2);
  assert.equal(workspace.focusedEdge, "right", "focus on press, before dragging or clicking");
  mouse(left, 0, 32);
  assert.equal(visibleWidth(frame()[0]!.split("\x1b[0;7m")[0]!), right + 2);
  mouse(left, 0, "up");
  assert.deepEqual(copied, ["你好\nsecond", "右栏\nnext\ne\u0301😀"]);
  mouse(right + 4, 0);
  mouse(right + 5, 0, 32);
  mouse(right + 4, 0, "up");
  assert.deepEqual(clicks, []);
  assert.deepEqual(native, []);
  mouse(right + 4, 0);
  assert.deepEqual(clicks, []);
  mouse(right + 4, 0, "up");
  assert.equal(workspace.focusedEdge, "right");
  mouse(right + 4, 1, 65);
  assert.deepEqual(clicks, [["right", 4, 0, undefined, false], ["right", 4, 1, 1, false]]);
  mouse(left, 1);
  mouse(left, 1, "up");
  assert.equal(workspace.focusedEdge, undefined);
  mouse(3, 2);
  mouse(3, 2, "up");
  assert.equal(workspace.focusedEdge, "left");
  assert.deepEqual(clicks.at(-1), ["left", 3, 2, undefined, true]);
  mouse(3, 2); mouse(3, 2, "up");
  assert.deepEqual(clicks.at(-1), ["left", 3, 2, undefined, false]);
  mouse(right + 4, 1, 65);
  assert.equal(workspace.focusedEdge, "left", "wheel must not move focus");
  mouse(right + 4, 0);
  assert.equal(workspace.focusedEdge, "right");
  mouse(right + 4, 0, "up");
  assert.deepEqual(clicks.at(-1), ["right", 4, 0, undefined, true]);
  const count = clicks.length;
  mouse(right, 0);
  mouse(right - 3, 0, 32);
  mouse(right - 3, 0, "up");
  assert.equal(workspace.width("right"), terminal.columns - right + 3);
  assert.equal(copied.length, 2);
  // Some terminals coalesce short motion into a release on a different cell.
  const x = terminal.columns - workspace.width("right") + 2;
  mouse(x, 0);
  mouse(x + 2, 0, "up");
  assert.equal(copied.at(-1), "右栏");
  assert.equal(clicks.length, count);
  assert.deepEqual(native, []);
});
