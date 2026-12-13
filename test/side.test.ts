import { test } from "node:test";
import assert from "node:assert/strict";
import { SessionManager, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { sideHistory, sideTools } from "../extension/side.ts";
import { splitWidths } from "../extension/sidebar.ts";
import extension from "../extension/index.ts";

const user = { type: "message", id: "u", parentId: null, message: { role: "user", content: "reference" } } as SessionEntry;
const call = { type: "message", id: "a", parentId: "u", message: { role: "assistant", content: [
  { type: "toolCall", name: "read", id: "one" }, { type: "toolCall", name: "ls", id: "two" },
] } } as SessionEntry;
const result = (id: string) => ({ type: "message", id, message: { role: "toolResult", toolCallId: id } }) as SessionEntry;

test("Side inherits only closed tool batches and owns a deep copy", () => {
  const branch = [user, call, result("two")];
  assert.deepEqual(sideHistory(branch), [user]);
  branch.push(result("one"));
  const snapshot = sideHistory(branch);
  assert.deepEqual(snapshot, branch);
  assert.notEqual(snapshot[1], call);
  assert.throws(() => sideHistory([user, result("orphan")]), /unmatched/);
  assert.throws(() => sideHistory([user, call, user]), /incomplete/);
});

test("Side respects the active leaf and does not reuse Main's session id or persistence", () => {
  const main = SessionManager.inMemory();
  const keep = main.appendMessage({ role: "user", content: "keep", timestamp: 1 });
  main.appendMessage({ role: "user", content: "abandoned", timestamp: 2 });
  main.branch(keep);
  const branch = main.getBranch();
  const child = SessionManager.inMemory(process.cwd(), {}, sideHistory(branch));
  child.appendCustomMessageEntry("side-boundary", "side only", false);
  assert.notEqual(child.getSessionId(), main.getSessionId());
  assert.equal(child.getSessionFile(), undefined);
  assert.doesNotMatch(JSON.stringify(child.getBranch()), /abandoned/);
  assert.deepEqual(main.getBranch(), branch);
});

test("Side never grants additional tools", () => {
  assert.deepEqual(sideTools(["ls", "read", "bash", "edit", "write", "subagent"]), ["read", "ls"]);
  assert.deepEqual(sideTools(["codemode"]), []);
});

test("a worker never registers a workspace or another Side", () => {
  const before = [process.env.PI_SUBAGENT_ID, process.env.PI_SUBAGENT_SESSION];
  try {
    process.env.PI_SUBAGENT_ID = "test";
    process.env.PI_SUBAGENT_SESSION = "test.jsonl";
    extension(new Proxy({} as any, { get: () => assert.fail("no API calls from a worker") }));
  } finally {
    for (const [index, key] of ["PI_SUBAGENT_ID", "PI_SUBAGENT_SESSION"].entries()) {
      if (before[index] === undefined) delete process.env[key]; else process.env[key] = before[index];
    }
  }
});

test("three columns keep Main readable, then collapse away from focus", () => {
  assert.deepEqual(splitWidths(154, 42, 54), { left: 42, right: 54 });
  for (let width = 104; width < 144; width++) {
    const { left, right } = splitWidths(width, 42, 54);
    assert.ok(left >= 24 && right >= 32 && width - left - right >= 48);
  }
  assert.deepEqual(splitWidths(90, 36, 40, "left"), { left: 36, right: 0 });
  assert.deepEqual(splitWidths(90, 36, 40, "right"), { left: 0, right: 40 });
  assert.deepEqual(splitWidths(80, 36, 40, "right"), { left: 0, right: 80 });
  assert.deepEqual(splitWidths(80, 36, 40), { left: 0, right: 0 });
});
