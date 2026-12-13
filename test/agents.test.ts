import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { Agents, summary, type AgentRow, type AgentFeed } from "../extension/agents.ts";
import { RightPanel } from "../extension/right.ts";

const row = (id: string): AgentRow => ({ id, name: id, task: id, startedAt: Date.now(), state: "running" });

test("feed connects in either order, protects pending delivery immediately and releases all listeners", () => {
  for (const early of [true, false]) {
    const bus = new EventEmitter(), agents = new Agents();
    const events = { emit: bus.emit.bind(bus), on(k: string, f: () => void) { bus.on(k, f); return () => bus.off(k, f); } };
    let notify: (() => void) | undefined;
    const snapshot = { rows: [row("alpha")], pending: 0 };
    const feed = { version: 1, snapshot: () => structuredClone(snapshot), subscribe(f: () => void) {
      assert.equal(notify, undefined); notify = f; return () => { notify = undefined; };
    } };
    if (early) bus.on("workspace:connect", req => req.accept(feed));
    const busy: boolean[] = [];
    const opened: unknown[] = [];
    agents.connect({ events } as any, () => busy.push(agents.busy), name => opened.push(name));
    bus.emit("workspace:ready", feed);
    assert.equal(summary(agents.rows), "1 running");
    snapshot.rows[0]!.state = "done";
    snapshot.pending = 1;
    notify!();
    assert.equal(agents.busy, true);
    snapshot.pending = 0;
    notify!();
    assert.deepEqual(busy, [true, false]);
    assert.deepEqual(opened, []);
    bus.emit("workspace:agents", { name: "alpha" });
    agents.dispose();
    bus.emit("workspace:agents", {});
    assert.deepEqual(opened, ["alpha"]);
    assert.equal(notify, undefined);
  }
});

initTheme("dark");
const theme = { fg: (_: string, s: string) => s, bg: (_: string, s: string) => s, bold: (s: string) => s } as Theme;
function mount() {
  const agents = new Agents();
  agents.rows = [row("alpha"), row("beta")];
  const calls: unknown[] = [];
  agents.feed = { history: async () => [], respond: async (...args: unknown[]) => { calls.push(args); },
    send: async (...args: unknown[]) => { calls.push(args); } } as AgentFeed;
  const panel = new RightPanel({ terminal: { rows: 32, columns: 140 }, requestRender() {} } as any, theme, {} as any,
    { lines: [] } as any, agents, () => {}, () => {}, () => assert.fail());
  panel.mount(() => {}).show("agents");
  panel.setFocused(true);
  const render = () => stripTerminalSequences(panel.render(theme, 46, 26).join("\n"));
  return { agents, calls, panel, render };
}

test("switching tasks keeps drafts separate and stale approvals cannot answer a replacement request", t => {
  const { panel, agents, render, calls } = mount();
  t.after(() => panel.dispose());
  const key = (k: string) => panel.handleInput(k);
  key("\r"); key("draft-alpha"); key("\x1b");
  assert.match(render(), /draft-alpha/);
  key("\x1b[Z"); key("j"); key("\r"); key("draft-beta");
  assert.match(render(), /draft-beta/);
  assert.doesNotMatch(render(), /draft-alpha/);
  key("\x1b[Z"); key("k"); key("\r");
  assert.match(render(), /draft-alpha/);
  const alpha = agents.rows[0]!;
  alpha.question = { id: "q1", method: "confirm", title: "Confirm?" };
  panel.update(); key("\r");
  assert.match(render(), /Deny/);
  key("\x1b[B");
  alpha.question = { ...alpha.question, id: "q2" };
  panel.update(); key("\r");
  assert.deepEqual(calls, []);
  key("\r");
  assert.deepEqual(calls, [["alpha", "q2", false]]);
});

test("late history from a previously selected launch cannot replace current text", async t => {
  const { panel, agents, render } = mount();
  t.after(() => panel.dispose());
  await Promise.resolve();
  const deferred = Promise.withResolvers<any[]>();
  agents.feed!.history = id => id === "alpha" ? deferred.promise : Promise.resolve([{ kind: "user", text: "current-message" }]);
  panel.update(); panel.handleInput("j");
  deferred.resolve([{ kind: "user", text: "stale-message" }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.match(render(), /current-message/);
  assert.doesNotMatch(render(), /stale-message/);
});
