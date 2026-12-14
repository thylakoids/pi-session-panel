import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ScrollView, TuiAltScreen, TuiMainScreen, stripTerminalSequences, visibleWidth, type Terminal } from "@earendil-works/pi-tui";
import { WorkspaceLayout } from "../extension/sidebar.ts";
import { PaneSelection } from "../extension/selection.ts";

function mount(t: TestContext, fullscreen: boolean) {
  const copied: string[] = [], native: string[] = [];
  t.mock.method(PaneSelection.prototype, "copy", async (text: string) => { copied.push(text); });
  let input: (data: string) => void;
  const focusModes: string[] = [];
  const terminal = {
    columns: 160, rows: 8, start(onInput: typeof input) { input = onInput; },
    stop() {}, hideCursor() {}, showCursor() {}, moveBy() {},
    write(data: string) { focusModes.push(...data.match(/\x1b\[\?1004[hl]/g) ?? []); },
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
  function mouse(x: number, y: number, action: number | "up" | "right-up" = 0) {
    const button = action === "up" ? 0 : action === "right-up" ? 2 : action;
    input(`\x1b[<${button};${x + 1};${y + 1}${typeof action === "number" ? "M" : "m"}`);
    tui.renderNow();
  }
  function resize(columns: number) {
    Object.assign(terminal, { columns });
    tui.renderNow();
  }
  const blur = () => { input("\x1b[O"); tui.renderNow(); };
  return { workspace, left, right, columns: terminal.columns, mouse, frame, resize, clicks, copied, native, blur, focusModes };
}

for (const fullscreen of [true, false]) {
  const mode = fullscreen ? "fullscreen" : "regular";
  test(`isolated drag selection and clicks (${mode})`, t => {
    const { workspace, left, right, columns, mouse, frame, clicks, copied, native } = mount(t, fullscreen);
    assert.match(stripTerminalSequences(frame()[0]!), /sessions +Main你好 +│ 右栏/);
    mouse(left + 5, 0);
    mouse(right + 4, 1, 32);
    assert.equal(visibleWidth(frame()[0]!.split("\x1b[0;7m")[0]!), left + 4);
    assert.equal(visibleWidth(frame()[0]!), columns);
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
    mouse(3, 3); mouse(3, 3, "up");
    assert.deepEqual(clicks.slice(-2), [["left", 3, 2, undefined, false], ["left", 3, 3, undefined, false]]);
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
    assert.equal(workspace.width("right"), columns - right + 3);
    assert.equal(copied.length, 2);
    // Some terminals coalesce short motion into a release on a different cell.
    const x = columns - workspace.width("right") + 2;
    mouse(x, 0);
    mouse(x + 2, 0, "up");
    assert.equal(copied.at(-1), "右栏");
    assert.equal(clicks.length, count);
    assert.deepEqual(native, []);
  });

  test(`session rows activate only on an uninterrupted click (${mode})`, t => {
    const { workspace, mouse, clicks, copied, native, resize } = mount(t, fullscreen);
    workspace.focus("right");
    mouse(4, 2);
    assert.equal(workspace.focusedEdge, "left");
    assert.deepEqual(clicks, []);
    mouse(4, 3, 32);
    mouse(4, 2, "up");
    mouse(4, 2); mouse(4, 3, "up");
    mouse(4, 2); resize(125); mouse(4, 2, "up");
    assert.deepEqual(clicks, []);
    assert.deepEqual(copied, []);
    assert.deepEqual(native, []);
    workspace.focus("right");
    mouse(4, 2); mouse(4, 2, "up");
    assert.equal(workspace.focusedEdge, "left");
    assert.deepEqual(clicks, [["left", 4, 2, undefined, false]]);
  });

  test(`focus loss cancels pending clicks and drags (${mode})`, t => {
    const { workspace, right, mouse, clicks, copied, native, blur, frame } = mount(t, fullscreen);
    workspace.focus("right");
    mouse(right + 4, 0); mouse(right + 4, 0, "right-up"); mouse(right + 4, 0, "up");
    mouse(right + 4, 0); blur(); mouse(right + 4, 0, "up");
    assert.deepEqual(clicks, []);
    mouse(right + 2, 0); mouse(right + 5, 0, 32);
    blur();
    assert.ok(!frame()[0]!.includes("\x1b[0;7m"));
    mouse(right + 5, 0, "up");
    assert.deepEqual(copied, []);
    assert.deepEqual(native, []);
  });

  test(`a narrow pane has no resize handle or selectable border (${mode})`, t => {
    const { workspace, mouse, resize, clicks, copied, native } = mount(t, fullscreen);
    workspace.focus("right");
    resize(80);
    assert.equal(workspace.width("right"), 80);
    mouse(0, 0); mouse(4, 0, 32); mouse(4, 0, "up");
    assert.deepEqual(copied, []);
    mouse(2, 0); mouse(5, 0, "up");
    assert.deepEqual(copied, ["右栏"]);
    assert.deepEqual(clicks, []);
    assert.deepEqual(native, []);
  });

  test(`divider keeps its grab offset and cancels on wheel or resize (${mode})`, t => {
    const { workspace, left, right, columns, mouse, resize, clicks, copied, native } = mount(t, fullscreen);
    mouse(left - 2, 1); mouse(left, 1, 32); mouse(left + 1, 1, "up");
    assert.equal(workspace.width("left"), left + 3);
    mouse(right + 1, 1); mouse(right - 1, 1, "up");
    assert.equal(workspace.width("right"), columns - right + 2);
    mouse(right - 2, 1); mouse(4, 2, 65); mouse(right - 5, 1, 32); mouse(right - 5, 1, "up");
    assert.equal(workspace.width("right"), columns - right + 2);
    assert.equal(workspace.focusedEdge, undefined);
    assert.deepEqual(clicks, [["left", 4, 2, 1, false]]);
    mouse(left + 2, 1); resize(80); mouse(6, 1, 32); mouse(6, 1, "up"); resize(columns);
    assert.equal(workspace.width("left"), left + 3);
    assert.deepEqual(copied, []);
    assert.deepEqual(native, []);
  });

  test(`switching panes or disposing cancels a captured release (${mode})`, t => {
    const { workspace, right, mouse, clicks, copied, native, focusModes } = mount(t, fullscreen);
    mouse(right + 2, 0); mouse(right + 4, 0, 32);
    workspace.focus("left");
    mouse(right + 4, 0, "up");
    mouse(right + 2, 0);
    workspace.dispose();
    if (!fullscreen) assert.deepEqual(focusModes, ["\x1b[?1004h", "\x1b[?1004l"]);
    mouse(right + 2, 0, "up");
    assert.deepEqual(clicks, []);
    assert.deepEqual(copied, []);
    assert.deepEqual(native, []);
  });
}
