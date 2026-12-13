import { strict as assert } from "node:assert";
import { test } from "node:test";
import { matchesKey } from "@earendil-works/pi-tui";
import { createGestureEditor } from "../extension/editor.ts";

function editor(focusRight?: () => boolean) {
  const state = { opened: 0, blocked: false, leftMovesCaret: true };
  const GestureEditor = createGestureEditor({
    focusRight,
    onGesture: () => { state.opened++; },
    isBlocked: () => state.blocked,
  });
  const instance = new GestureEditor(
    { requestRender() {}, terminal: { rows: 24, columns: 80 } } as any,
    { borderColor: (text: string) => text, selectList: {} } as any,
    { matches: (data: string, action: string) => action === "tui.editor.cursorRight" ? matchesKey(data, "right") : action === "tui.editor.cursorLeft" && state.leftMovesCaret && matchesKey(data, "left") } as any,
  );
  instance.focused = true;
  return { instance, state };
}

test("left opens only an empty focused editor, and preserves drafts at the start", () => {
  const { instance, state } = editor();
  instance.setText("draft");
  instance.handleInput("\x01");
  instance.handleInput("\x1b[D");
  assert.equal(instance.getText(), "draft");
  assert.equal(state.opened, 0);
  instance.setText("");
  instance.focused = false;
  instance.handleInput("\x1b[D");
  assert.equal(state.opened, 0);
  instance.focused = true;
  instance.handleInput("\x1b[D");
  assert.equal(state.opened, 1);
});

test("left respects remapping, modal UI, autocomplete and key repeats", () => {
  const { instance, state } = editor();
  state.leftMovesCaret = false;
  instance.handleInput("\x1b[D");
  state.leftMovesCaret = true;
  state.blocked = true;
  instance.handleInput("\x1b[D");
  state.blocked = false;
  instance.isShowingAutocomplete = () => true;
  instance.handleInput("\x1b[D");
  instance.isShowingAutocomplete = () => false;
  instance.handleInput("\x1b[1;1:2D");
  instance.handleInput("\x1b[1;1:3D");
  assert.equal(state.opened, 0);
});

test("a left key inside a pending paste does not open the panel", () => {
  const { instance, state } = editor();
  instance.handleInput("\x1b[200~");
  instance.handleInput("\x1b[D");
  instance.handleInput("\x1b[201~");
  assert.equal(state.opened, 0);
});


test("right always stays with Main, including empty input, repeat and paste", () => {
  const { instance, state } = editor();
  instance.handleInput("\x1b[C");
  assert.equal(state.opened, 0);
  instance.handleInput("\x1b[1;1:2C");
  instance.setText("draft");
  instance.handleInput("\x1b[C");
  instance.setText("");
  instance.handleInput("\x1b[200~");
  instance.handleInput("\x1b[C");
  instance.handleInput("\x1b[201~");
  assert.equal(state.opened, 0);
});

test("Ctrl+/ switches focus with a draft but leaves modal, paste and completion input alone", () => {
  let switches = 0;
  const { instance } = editor(() => { switches++; return true; });
  instance.setText("draft");
  instance.handleInput("\x1b[47;5u");
  instance.handleInput("\x1f");
  assert.equal(switches, 2);
  assert.equal(instance.getText(), "draft");
  instance.handleInput("\x1b[45;5u"); // distinct Ctrl+- belongs to native undo
  instance.handleInput("\x1b[47;5:2u");
  instance.handleInput("\x1b[47;5:3u");
  instance.handleInput("\x1b[200~");
  instance.handleInput("\x1f");
  instance.handleInput("\x1b[201~");
  instance.focused = false;
  instance.handleInput("\x1b[47;5u");
  instance.focused = true;
  instance.isShowingAutocomplete = () => true;
  instance.handleInput("\x1b[47;5u");
  assert.equal(switches, 2);
});
