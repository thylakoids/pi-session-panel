import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createExitControl, requestPresent } from "../extension/exit-control.ts";
import { hasWorkers, parallelWorkspace, returnToSource, withResumeLock } from "../extension/workspace.ts";
import { currentClient, focusTmuxPane } from "../extension/tmux-focus.ts";

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "panel-workspace-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "session.jsonl");
  writeFileSync(file, "");
  return { dir, file };
}

test("a simultaneous resume via a symlink cannot enter; failures release the lock", async t => {
  const { dir, file } = fixture(t);
  const alias = join(dir, "alias");
  symlinkSync(file, alias);
  await assert.rejects(withResumeLock(dir, file, async () => {
    await assert.rejects(withResumeLock(dir, alias, async () => assert.fail()), /already opening/);
    throw new Error("cancelled");
  }), /cancelled/);
  await withResumeLock(dir, alias, async () => {});
});

test("a Working target can accept a verified presentation but never a stale one", async t => {
  const target = { pid: 123, sessionFile: "/tmp/workspace", idle: false };
  const views: unknown[] = [];
  const channel = await createExitControl({ target: () => target, shutdown: () => assert.fail(), present: v => views.push(v) });
  t.after(() => channel.close());
  const view = { width: 44, filter: 1, start: 3, server: "80", pane: "%5" };
  await requestPresent(channel.registration, target, view);
  await assert.rejects(requestPresent(channel.registration, { ...target, sessionFile: "changed" }, view), /session changed/);
  await assert.rejects(requestPresent(channel.registration, target, { ...view, filter: 42 }), /Invalid/);
  assert.deepEqual(views, [view]);
});

test("multiple clients, occupied destinations and detached quit cannot redirect another client", () => {
  const client = "%1|11|client-a";
  assert.throws(() => currentClient("%1", () => client + "\n%1|12|client-b"), /exactly one/);
  assert.throws(() => focusTmuxPane("%1", "%2", client, args => {
    if (args[0] === "list-clients") return client;
    assert.equal(args[0], "display-message");
    return args.includes("%1") ? "$0|1|0|0|0" : "$1|1|0|0|0";
  }), /Shared/);
  assert.throws(() => returnToSource("%2", args => {
    if (args[0] === "list-clients") return client;
    assert.equal(args[0], "display-message");
    return process.pid + "|%1";
  }), /exactly one/);
});

test("a dead launch never switches client or kills anything; worker trees span windows", async t => {
  const { dir, file } = fixture(t);
  assert.equal(hasWorkers("%1", file, () => "||$0|0\n%1||$0|0"), true);
  assert.equal(hasWorkers("%2", file, () => "||$0|0\n%1||$0|0"), false);
  const commands: string[] = [];
  await assert.rejects(parallelWorkspace({ source: "%1", registry: dir, agentDir: dir,
    signal: new AbortController().signal, view: { filter: 0, start: 0 },
    row: { key: "closed:file", state: "closed", cwd: dir, name: "target", updatedAt: 1, sessionFile: file },
    run: args => {
      commands.push(args[0]!);
      if (args[0] === "list-clients") return "%1|11|client-a";
      if (args[0] === "new-session") return "%2 123";
      if (args[0] === "set-option") return "";
      if (args.includes("%2")) return "123:1";
      return args.at(-1)?.includes("window_width") ? "140 40" : "$0|1|0|0|0";
    },
  }), /failed to start/);
  assert.ok(commands.includes("new-session"));
  assert.ok(!commands.some(name => /switch|kill|swap/.test(name)));
});
