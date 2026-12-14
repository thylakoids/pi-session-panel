import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdtempSync, readdirSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SessionsPanel } from "../extension/panel.ts";
import type { SessionRow } from "../extension/types.ts";
import { readRegistry, writeRecord, removeRecord } from "../extension/registry.ts";
import { closedScanDir, insertClosed, isSubagentSession, scanClosed } from "../extension/closed.ts";
import { parseSearch, matchSearch } from "../extension/search.ts";
import { capInput, cleanTitle, createNamer, nameSource, resolveModel } from "../extension/naming.ts";
import { readConfig } from "../extension/config.ts";
import { dedupeLive } from "../extension/live.ts";
import { CURSOR_MARKER, renderFakeCursor, visibleWidth } from "@earendil-works/pi-tui";

const theme = {
  fg: (_c: string, s: string) => s,
  bg: (_c: string, s: string) => s,
  bold: (s: string) => s,
  style: (s: string) => s,
  colors: {},
  appearance: "dark",
};

function row(over: Record<string, unknown> = {}): SessionRow {
  return {
    key: "live:1",
    state: "idle" as const,
    name: "session one",
    cwd: "/tmp/one",
    updatedAt: 1_700_000_000_000,
    ...over,
  };
}

function panel(rows: () => any[], actions: Partial<Record<string, unknown>> = {}) {
  const calls: string[] = [];
  const instance = new SessionsPanel({
    rows,
    close: () => calls.push("close"),
    focusChat: () => calls.push("chat"),
    actions: {
      focus: () => calls.push("focus"),
      reopen: () => calls.push("reopen"),
      interrupt: () => calls.push("interrupt"),
      exit: () => calls.push("exit"),
      remove: () => calls.push("remove"),
      rename: () => calls.push("rename"),
      rescan: () => calls.push("rescan"),
      ...actions,
    } as any,
  });
  return { instance, calls };
}

/** Last visible character of a styled line. */
function lastChar(line: string): string {
  const plain = line.replace(/\x1b\[[0-9;]*m/g, "");
  return [...plain].at(-1) ?? "";
}

function assertWidths(lines: string[], width: number) {
  for (const [index, line] of lines.entries()) {
    assert.equal(visibleWidth(line), width, `line ${index} is not ${width} wide`);
    assert.equal(lastChar(line), "│", "the divider must run the full height");
  }
}

test("search and rename keep their input and frame within narrow widths", async () => {
  const { instance } = panel(() => [row({ name: "为什么回测的滑点模型偏高" })]);
  await instance.handleInput("/");
  await instance.handleInput("滑");
  for (const width of [24, 32, 40]) {
    const lines = instance.render(theme, width, 12);
    assertWidths(lines, width);
    assert.ok(lines.some((line) => line.includes("❯")), "search input remains visible");
  }
  await instance.handleInput("\x1b");
  await instance.handleInput("r");
  await instance.handleInput("\x1b[D");
  for (const width of [24, 32, 40]) assertWidths(instance.render(theme, width, 12), width);
});

test("a CJK session name does not shift the metadata below it", () => {
  const rows = [
    row({ key: "live:1", name: "为什么回测的滑点模型偏高", cwd: "/Users/x/FutTrader" }),
    row({ key: "live:2", name: "short", cwd: "/Users/x/Blog" }),
  ];
  const { instance } = panel(() => rows);
  const lines = instance.render(theme, 100, 20);
  assertWidths(lines, 100);

  const starts = lines
    .filter((line) => line.includes("FutTrader") || line.includes("Blog"))
    .map((line) => visibleWidth(line.slice(0, line.search(/FutTrader|Blog/))));
  assert.equal(starts.length, 2, "both rows must be found");
  assert.equal(starts[0], starts[1], "folder column must be aligned");
});

test("drag breakpoint preserves the same selection, pointer targets and focus cues", async () => {
  const rows = [row({ name: "First" }), row({ key: "two", name: "Second", cwd: "/tmp/project" })];
  const { instance, calls } = panel(() => rows);
  const narrow = instance.render(theme, 56, 16);
  const title = narrow.findIndex(line => line.includes("Second"));
  assert.match(narrow[title + 1]!, /project/);
  await instance.pointer(6, title + 1);
  assert.deepEqual(calls, ["focus"]);
  assert.equal(instance.selectedKey(), "two");
  const wide = instance.render(theme, 57, 16);
  assertWidths(wide, 57);
  assert.match(wide.join("\n"), /❯ ○ Second.*project/);
  instance.setFocused(false);
  assert.match(instance.render(theme, 57, 16).join("\n"), /← sessions/);
  instance.setFocused(true);
  assert.match(instance.render(theme, 57, 16).join("\n"), /tab filter/);
  await instance.pointer(6, 5, -1);
  assert.equal(instance.selectedKey(), "two");
});

test("focus clicks select without opening, and the current session stays in the list", async () => {
  const rows = [row({ current: true, name: "Here" }), row({ key: "live:2", name: "Other" })];
  const { instance, calls } = panel(() => rows);
  const frame = () => instance.render(theme, 42, 16);
  const here = frame().findIndex(line => line.includes("Here"));
  const other = frame().findIndex(line => line.includes("Other"));
  await instance.pointer(6, other, 0, true);
  assert.equal(instance.selectedKey(), "live:2");
  assert.match(frame()[other]!, /❯ ○ Other/);
  await instance.pointer(6, here + 1);
  assert.equal(instance.selectedKey(), "live:1");
  assert.match(frame()[here]!, /❯ ● Here/);
  assert.deepEqual(calls, []);
  await instance.pointer(frame()[1]!.indexOf("Closed"), 1, 0, true);
  assert.equal(instance.position().filter, 0);
  await instance.pointer(6, other);
  assert.deepEqual(calls, ["focus"]);
});

test("mouse opens keep Sessions focused while Enter requests Main for every session state", async () => {
  for (const state of ["idle", "working", "closed"]) {
    const target = row({ state, name: "Target" });
    const requested: boolean[] = [];
    const open = (_row: unknown, focusList: boolean) => { requested.push(focusList); };
    const { instance, calls } = panel(() => [target], { focus: open, reopen: open });
    const y = instance.render(theme, 42, 16).findIndex(line => line.includes("Target"));
    await instance.pointer(6, y);
    assert.deepEqual(requested, [true], state);
    assert.deepEqual(calls, [], state);
    await instance.handleInput("\r");
    assert.deepEqual(requested, [true, false], state);
    assert.deepEqual(calls, ["chat"], state);
  }
});

test("a reused process key cannot inherit a click from the previous frame", async () => {
  const target = row({ processIdentity: "first" });
  const { instance, calls } = panel(() => [target]);
  const y = instance.render(theme, 40, 12).findIndex(line => line.includes(target.name));
  target.processIdentity = "replacement";
  await instance.pointer(5, y);
  assert.deepEqual(calls, []);
});

test("a refresh cannot redirect a row shortcut before the replacement is painted", async () => {
  for (const key of ["x", "r", "\r"]) {
    const rows = [row({ key: "old" }), row({ key: "other" })];
    const { instance, calls } = panel(() => rows);
    instance.render(theme, 40, 12);
    rows.shift();
    assert.ok(instance.needsRedraw(theme, 40, 12));
    await instance.handleInput(key);
    await instance.handleInput(key);
    assert.deepEqual(calls, []);
    assert.equal(instance.isEditingText(), false);
    instance.render(theme, 40, 12);
    assert.equal(instance.selectedKey(), "other");
    await instance.handleInput("x");
    assert.deepEqual(calls, ["exit"]);
  }
});

test("x cannot turn an intended interrupt into exit on a newly idle session", async () => {
  const rows = [row({ state: "working" })];
  const { instance, calls } = panel(() => rows);
  instance.render(theme, 40, 12);
  rows[0] = row({ state: "idle" });
  await instance.handleInput("x");
  assert.deepEqual(calls, []);
});

test("narrow lists show directory and age below the title", () => {
  const { instance } = panel(() => [row({ name: "A complete session title", cwd: "/tmp/VeryLongDirectory", updatedAt: Date.now() - 120_000 })]);
  const lines = instance.render(theme, 40, 12);
  assertWidths(lines, 40);
  assert.match(lines.join("\n"), /A complete session title/);
  assert.match(lines[lines.findIndex(line => line.includes("A complete session title")) + 1]!, /VeryLongDirectory +2m/);
});

test("titles keep their theme color through rename and reopen; selection overrides it", async () => {
  const foregrounds: { token: string; text: string }[] = [];
  const backgrounds: { token: string; text: string }[] = [];
  const painted = { ...theme,
    fg: (token: string, text: string) => { foregrounds.push({ token, text }); return text; },
    bg: (token: string, text: string) => { backgrounds.push({ token, text }); return text; },
  };
  let rows = [
    row({ key: "live:anchor", name: "anchor", state: "working" }),
    row({ key: "live:working", name: "working title", state: "working" }),
    row({ key: "live:idle", name: "idle title" }),
    row({ key: "closed:target", state: "closed", sessionFile: "/tmp/target.jsonl", name: "closed title" }),
  ];
  const { instance } = panel(() => rows);
  const first = instance.render(painted, 80, 20).join("\n");
  assert.match(first, /○ idle title/);
  assert.match(first, /· closed title/);
  const color = (name: string) => foregrounds.find(entry => entry.text === name)?.token;
  const identity = color("closed title");
  for (const title of ["working title", "idle title", "closed title"]) assert.match(color(title)!, /^syntax/);
  assert.ok(backgrounds.some(({ token, text }) => token === "selectedBg" && text.startsWith("❯") && visibleWidth(text) === 76));

  await instance.handleInput("G");
  foregrounds.length = backgrounds.length = 0;
  instance.render(painted, 80, 20);
  const selected = backgrounds.find(({ token, text }) => token === "selectedBg" && text.startsWith("❯ · closed title"));
  assert.ok(selected && visibleWidth(selected.text) === 76, "closed selection fills the row");
  assert.equal(color("closed title"), undefined);

  rows = rows.map((entry) => entry.key === "closed:target"
    ? row({ key: "live:reopened", sessionFile: "/tmp/target.jsonl", name: "renamed and reopened", state: "idle" })
    : entry);
  await instance.handleInput("\x1b[H");
  foregrounds.length = 0;
  instance.render(painted, 80, 20);
  assert.equal(color("renamed and reopened"), identity);
});


test("Tab cycles All, Live, Closed and Shift+Tab goes back without changing section order", async () => {
  const rows = [row({ key: "history", state: "closed" }), row({ key: "here", current: true }), row({ key: "busy", state: "working" })];
  const { instance } = panel(() => rows);
  const visible = () => {
    const lines = instance.render(theme, 32, 24);
    assertWidths(lines, 32);
    return instance.nodes().filter(node => node.row).map(node => node.id);
  };
  assert.deepEqual(visible(), ["busy", "here", "history"]);
  await instance.handleInput("\t");
  assert.deepEqual(visible(), ["busy", "here"]);
  assert.equal(instance.selectedKey(), "here");
  await instance.handleInput("\t");
  assert.deepEqual(visible(), ["history"]);
  assert.equal(instance.selectedKey(), "history");
  await instance.handleInput("\x1b[Z");
  assert.deepEqual(visible(), ["busy", "here"]);
});

test("Idle shows newest activity first at startup and after refresh, without pinning the current row", () => {
  const now = 1_700_000_000_000;
  const rows = [660, 661, 1200, 3, 0].map(minutes => row({
    key: "live:" + minutes, current: minutes === 3, updatedAt: now - minutes * 60_000,
  }));
  const { instance } = panel(() => rows);
  const order = () => {
    instance.render(theme, 36, 20);
    return instance.nodes().flatMap(node => node.row ? [node.id] : []);
  };
  assert.deepEqual(order(), ["live:0", "live:3", "live:660", "live:661", "live:1200"]);
  assert.equal(instance.selectedKey(), "live:3");
  rows[2]!.updatedAt = now + 1;
  assert.deepEqual(order(), ["live:1200", "live:0", "live:3", "live:660", "live:661"]);
  assert.equal(instance.selectedKey(), "live:3");
});

test("a newly settled session leads Idle and preserves selection and rename text", async () => {
  const rows = [row({ key: "a", state: "working", updatedAt: 1 }), row({ key: "b", current: true, name: "other", updatedAt: 2 })];
  const { instance } = panel(() => rows);
  instance.render(theme, 80, 12);
  await instance.handleInput("r");
  await instance.handleInput("X");
  rows[0] = row({ key: "a", state: "idle", updatedAt: 3 });
  const lines = instance.render(theme, 80, 12);
  assert.deepEqual(instance.nodes().flatMap(node => node.row ? [node.id] : []), ["a", "b"]);
  assert.equal(instance.selectedKey(), "b");
  assert.match(lines.join("\n"), /otherX/);
});

test("equal Idle timestamps preserve group order, selection and an active rename draft", async () => {
  let rows = [row({ key: "live:1", name: "first" }), row({ key: "live:2", name: "second" })];
  const { instance } = panel(() => rows);
  instance.render(theme, 80, 12);
  await instance.handleInput("j");
  await instance.handleInput("r");
  await instance.handleInput("X");
  rows = [rows[1]!, row({ key: "live:3", name: "new" }), rows[0]!];
  const lines = instance.render(theme, 80, 12);
  assert.deepEqual(instance.nodes().filter((node) => node.kind === "row").map((node) => node.id), ["live:1", "live:2", "live:3"]);
  assert.equal(instance.selectedKey(), "live:2");
  assert.match(lines.join("\n"), /secondX/);
});

test("paging includes section headings and shows overflow at the edges", async () => {
  const rows = [
    ...Array.from({ length: 3 }, (_, index) => row({ key: `working:${index}`, state: "working" })),
    ...Array.from({ length: 2 }, (_, index) => row({ key: `idle:${index}` })),
    ...Array.from({ length: 3 }, (_, index) => row({ key: `closed:${index}`, state: "closed" })),
  ];
  const { instance } = panel(() => rows);
  const first = instance.render(theme, 40, 15);
  assert.ok(first.at(-2)!.endsWith("↓ │"));
  assert.ok(!first[0]!.includes("↑"));
  await instance.handleInput("\x1b[6~");
  assert.equal(instance.selectedKey(), "idle:1", "one page counts headers as screen rows");
  await instance.handleInput("G");
  const last = instance.render(theme, 40, 15);
  assert.ok(last[0]!.includes("↑"));
  assert.ok(!last.at(-2)!.endsWith("↓ │"));
});

test("x interrupts a working row, exits an idle row, and confirms for a closed row", async () => {
  const rows = [
    row({ key: "live:1", state: "working", workingSince: Date.now() - 1000 }),
    row({ key: "live:2", state: "idle" }),
    row({ key: "closed:/tmp/x.jsonl", state: "closed", sessionFile: "/tmp/x.jsonl" }),
  ];
  const { instance, calls } = panel(() => rows);
  instance.render(theme, 100, 20);

  await instance.handleInput("X");
  assert.deepEqual(calls, [], "the action key is lowercase x");

  await instance.handleInput("x");
  assert.deepEqual(calls, ["interrupt"], "working row must interrupt");

  await instance.handleInput("j");
  await instance.handleInput("x");
  assert.deepEqual(calls, ["interrupt", "exit"], "idle row must exit");

  await instance.handleInput("j");
  await instance.handleInput("x");
  assert.deepEqual(calls, ["interrupt", "exit"], "closed row must not act before confirmation");

  await instance.handleInput("x");
  assert.deepEqual(calls, ["interrupt", "exit", "remove"], "confirming must delete");
});

test("delete confirmation keeps the list and only replaces the footer", async () => {
  const { instance, calls } = panel(() => [row({ state: "closed", name: "Target session" })]);
  const before = instance.render(theme, 100, 24);
  await instance.handleInput("x");
  const after = instance.render(theme, 100, 24);
  assert.deepEqual(after.slice(0, -2), before.slice(0, -2));
  assert.equal(after.at(-1), before.at(-1));
  assert.match(after.at(-2)!, /x again to delete permanently · esc cancel/);
  assert.deepEqual(calls, []);
  await instance.handleInput("\x1b");
  assert.deepEqual(calls, [], "Escape cancels without closing the panel");
  assert.doesNotMatch(instance.render(theme, 100, 24).at(-2)!, /permanently/);
});

test("delete footer fits short and narrow panels", async () => {
  const { instance } = panel(() => [row({ state: "closed" })]);
  await instance.handleInput("x");
  for (const width of [24, 40, 80]) for (const height of [8, 12, 24]) {
    const lines = instance.render(theme, width, height);
    assertWidths(lines, width);
    assert.ok(lines.length <= height);
    assert.match(lines.at(-2)!, /x .*delete/);
    assert.match(lines.at(-2)!, /esc cancel/);
  }
});

test("deletion warning uses the existing error color", async () => {
  const styles: string[] = [];
  const painted = { ...theme, fg: (token: string, text: string) => {
    if (token === "error") styles.push(text);
    return text;
  }};
  const { instance } = panel(() => [row({ state: "closed" })]);
  await instance.handleInput("x");
  instance.render(painted, 100, 24);
  assert.ok(styles.includes("x again to delete permanently"));
});

test("deleting a row immediately selects its neighbour without waiting for render", async () => {
  let rows = [row({ key: "closed:1", state: "closed" }), row({ key: "closed:2", state: "closed" })];
  const { instance } = panel(() => rows, { remove: (removed: any) => { rows = rows.filter((entry) => entry.key !== removed.key); } });
  instance.render(theme, 80, 12);
  await instance.handleInput("x");
  await instance.handleInput("x");
  assert.equal(instance.selectedKey(), "closed:2");
});

test("Enter opens the selected live or closed session", async () => {
  for (const state of ["working", "idle", "closed"]) {
    const { instance, calls } = panel(() => [row({ state })]);
    await instance.handleInput("\r");
    assert.deepEqual(calls, [state === "closed" ? "reopen" : "focus", "chat"], state);
  }
});

test("right focuses chat without opening a selection but remains caret movement while editing", async () => {
  for (const state of ["idle", "closed"]) {
    const { instance, calls } = panel(() => [row({ state })]);
    await instance.handleInput("\x1b[C");
    assert.deepEqual(calls, ["chat"]);
  }
  const { instance, calls } = panel(() => [row({ name: "abc" })]);
  await instance.handleInput("r");
  await instance.handleInput("\x1b[D");
  await instance.handleInput("\x1b[C");
  assert.deepEqual(calls, []);
  await instance.handleInput("\x1b");
  await instance.handleInput("/");
  await instance.handleInput("a");
  await instance.handleInput("\x1b[D");
  await instance.handleInput("\x1b[C");
  assert.deepEqual(calls, []);
});

test("R rescans and / searches", async () => {
  const { instance, calls } = panel(() => [row()]);
  instance.render(theme, 100, 20);
  await instance.handleInput("R");
  assert.deepEqual(calls, ["rescan"]);
  await instance.handleInput("/");
  await instance.handleInput("x");
  instance.render(theme, 100, 20);
  // The search box must show the query.
  assert.ok(instance.render(theme, 100, 20).some((l) => l.includes("❯ x")));
});

test("search shows its caret and keeps empty results editable", async () => {
  const { instance, calls } = panel(() => [row({ name: "ab" })]);
  await instance.handleInput("/");
  await instance.handleInput("a");
  await instance.handleInput("b");
  await instance.handleInput("\x1b[D");
  assert.ok(instance.render(theme, 60, 12).join("\n").includes(`❯ a${CURSOR_MARKER}${renderFakeCursor("b")}`), "search caret highlights b");
  await instance.handleInput("\x1b");
  assert.match(instance.render(theme, 60, 12).join("\n"), /Sessions/, "Escape leaves search");
  await instance.handleInput("/");
  await instance.handleInput("z");
  await instance.handleInput("\r");
  assert.equal(instance.isEditingText(), true, "Enter with no result keeps the search editable");
  await instance.handleInput("\x1b");
  assert.match(instance.render(theme, 60, 12).join("\n"), /Sessions/);
  assert.deepEqual(calls, [], "Escape clears the filter without closing the panel");
});

test("search matches the way pi -r does: fuzzy tokens, quoted phrases, re:", () => {
  const haystack = "abc123 my session 讨论滑点 src/slippage.py";

  assert.ok(matchSearch(haystack, parseSearch("slip")).matches, "fuzzy substring");
  assert.ok(matchSearch(haystack, parseSearch("slippage")).matches, "fuzzy word");
  assert.ok(!matchSearch(haystack, parseSearch("zzz")).matches, "no false match");

  assert.ok(matchSearch(haystack, parseSearch('"讨论滑点"')).matches, "quoted phrase");
  assert.ok(!matchSearch(haystack, parseSearch('"滑点讨论"')).matches, "phrase is ordered");
  // "foo baz" is a subsequence of "foo bar baz", so fuzzy would match it; a quoted
  // phrase must not, because the words are not adjacent.
  assert.ok(matchSearch("foo bar baz", parseSearch("foo baz")).matches, "fuzzy tolerates gaps");
  assert.ok(!matchSearch("foo bar baz", parseSearch('"foo baz"')).matches, "phrase does not");

  assert.ok(matchSearch(haystack, parseSearch("re:src/.*\\.py")).matches, "regex");
  assert.ok(!matchSearch(haystack, parseSearch("re:^zzz")).matches, "regex anchored");

  assert.ok(parseSearch("re:[").error, "invalid regex reports an error");
});

test("whitespace splits search tokens, and an unbalanced quote falls back like pi -r", () => {
  // Both cases used to differ from pi -r. A bare query kept its spaces, so it
  // behaved like one ordered phrase and missed sessions whose words are reversed;
  // an unclosed quote swallowed the rest of the line as a phrase instead of
  // dropping back to plain words. A panel that searches differently from the
  // command it mirrors is worse than no search at all.
  assert.ok(matchSearch("foo bar baz", parseSearch("bar foo")).matches, "word order must not matter");
  assert.ok(!matchSearch("foo bar baz", parseSearch('"bar foo"')).matches, "a quoted phrase still orders");

  const unclosed = parseSearch('"foo bar');
  assert.equal(unclosed.tokens.length, 2, "an unclosed quote yields plain words");
  assert.ok(unclosed.tokens.every((t) => t.kind === "fuzzy"), "and none of them is a phrase");
  assert.ok(!matchSearch("foo baz", unclosed).matches, "so it stops matching a phrase it never closed");
});

test("the registry drops records whose process is gone", async () => {
  const dir = mkdtempSync(join(tmpdir(), "panel-registry-"));
  const child = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 10000)"], { stdio: "ignore" });
  await new Promise((resolve) => setTimeout(resolve, 150));

  writeRecord(dir, { pid: child.pid!, cwd: "/tmp", state: "working", workingSince: 1, updatedAt: 2 });
  writeRecord(dir, { pid: process.pid, cwd: "/here", state: "idle", updatedAt: 3 });

  let read = readRegistry(dir);
  assert.equal(read.live.length, 2, "both live processes are reported");

  child.kill("SIGKILL");
  await new Promise((resolve) => setTimeout(resolve, 300));

  read = readRegistry(dir);
  assert.equal(read.live.length, 1, "the dead one is dropped");
  assert.equal(read.cleaned.length, 1, "and reported as cleaned");

  removeRecord(dir, process.pid);
  // Check the directory first: readRegistry() heals leftover directories as a side
  // effect, so asking it first would make this assertion pass no matter what.
  assert.deepEqual(readdirSync(dir), [], "no leftover directories after a clean exit");
  assert.equal(readRegistry(dir).live.length, 0);
});

test("a corrupt registry record is discarded instead of crashing", () => {
  const dir = mkdtempSync(join(tmpdir(), "panel-registry-"));
  mkdirSync(join(dir, "999999"), { recursive: true });
  writeFileSync(join(dir, "999999", "record.json"), "{not json");
  const read = readRegistry(dir);
  assert.equal(read.live.length, 0);
  assert.ok(!readdirSync(dir).includes("999999"), "the broken directory is removed");
});

test("inserting into the closed index keeps it ordered and free of duplicates", () => {
  const index = {
    rows: [
      row({ key: "closed:a", state: "closed", updatedAt: 300 }),
      row({ key: "closed:b", state: "closed", updatedAt: 100 }),
    ],
    loadedAt: 0,
  };
  const next = insertClosed(index, row({ key: "closed:c", state: "closed", updatedAt: 200 }));
  assert.deepEqual(next.rows.map((r) => r.key), ["closed:a", "closed:c", "closed:b"]);

  const again = insertClosed(next, row({ key: "closed:c", state: "closed", updatedAt: 200 }));
  assert.equal(again.rows.length, 3, "re-inserting must not duplicate");
});

test("cleanTitle keeps identifier characters and drops punctuation", () => {
  assert.equal(cleanTitle('"Refactor the session registry."'), "Refactor the session registry");
  // A space between two CJK characters is a layout artefact, not a word break.
  assert.equal(cleanTitle("  多个   空格  "), "多个空格");
  assert.equal(cleanTitle("滑点模型偏高。"), "滑点模型偏高");
  assert.equal(cleanTitle("x".repeat(200)).length, 60);
  assert.equal(cleanTitle("   "), "");

  // Punctuation is stripped, but a dot or hyphen inside a token is the name of a
  // file or a package, and that is the most useful thing a title can carry.
  assert.equal(cleanTitle("naming.ts 里 resolveModel 的重排逻辑"), "naming.ts 里 resolveModel 的重排逻辑");
  assert.equal(cleanTitle("pi-session-panel config 读取方式排查"), "pi-session-panel config 读取方式排查");
  assert.equal(cleanTitle(JSON.stringify('pi_hermes_memory')), 'pi_hermes_memory');
  assert.equal(cleanTitle("- leading hyphen"), "leading hyphen");
});

test("cleanTitle survives a model that narrates its own edit", () => {
  // The real reply that became a session name: the model wrote a draft, then
  // appended its own correction after a dash. Everything after the dash goes.
  assert.equal(
    cleanTitle('Pi hermes-memory 调研与风险分析 — 改为："pi-hermes-memory 项目调研"（避免动词）'),
    "Pi hermes-memory 调研与风险分析",
  );
  assert.equal(cleanTitle("Resolve model 候选合并逻辑 (avoid verbs)"), "Resolve model 候选合并逻辑");
  assert.equal(cleanTitle("Session panel cache - renamed for clarity"), "Session panel cache");
});

test("cleanTitle takes the title field of a JSON reply", () => {
  // Claude Code gets a JSON schema from the provider; pi does not, so the prompt
  // asks for the same shape and the reply is parsed leniently.
  assert.equal(cleanTitle('{"title": "Closed 分区不显示 subagents"}'), "Closed 分区不显示 subagents");
  assert.equal(cleanTitle('```json\n{"title": "Panel cache"}\n```'), "Panel cache");
  assert.equal(cleanTitle('Here you go: ' + JSON.stringify({ title: 'Spinner sync' }) + ' — enjoy'), 'Spinner sync');
  assert.equal(cleanTitle(JSON.stringify({ notatitle: 1 })), '');
});

test("naming thresholds count only user text across scripts and content blocks", () => {
  // Claude Code gates on a raw 10-character count, which is an English count: nine
  // Chinese characters is a whole question, ten Latin characters is a fragment.
  assert.equal(nameSource([]), undefined);
  const tooThin = ["hi", "继续", "ok", "", "   \n  ", "!", "!".repeat(3000), [], [{ type: "image" }]];
  for (const content of tooThin) {
    const branch = [{ type: "message", message: { role: "user", content } }];
    assert.equal(nameSource(branch), undefined, JSON.stringify(content) + " must not spend a model call");
  }
  const enough = ["滑点模型为什么偏高", "rename the session panel", "检查 closed 分区"];
  assert.equal(nameSource([{ type: "message", message: { role: "user", content: [
    { type: "text", text: "检查 closed 分区" }, { type: "image" },
  ] } }]), "检查 closed 分区", "only text blocks contribute naming units");
  for (const content of enough) {
    const branch = [{ type: "message", message: { role: "user", content } }];
    assert.equal(nameSource(branch), content, JSON.stringify(content) + " is substantial enough to name");
  }
});

test("an over-long context preserves the task head and recent tail within its budget", () => {
  const original = "H".repeat(1500) + "M".repeat(3000) + "T".repeat(500);
  for (const limit of [1000, 2000]) {
    const capped = capInput(original, limit);
    assert.equal(capped.length, limit);
    assert.ok(capped.startsWith("H".repeat(350)), "the original task survives");
    assert.ok(capped.endsWith("T".repeat(500)), "the recent ask survives");
    const marker = capped.match(/\n\[… (\d+) characters omitted …\]\n/)!;
    assert.ok(marker, "an omission marker separates head and tail");
    assert.equal(Number(marker[1]), original.length - (limit - marker[0].length));
  }
  assert.equal(capInput("short enough"), "short enough");
});

test("enter opens the selected search result directly", async () => {
  const rows = [row({ key: "live:1", name: "alpha" }), row({ key: "live:2", name: "beta" })];
  const { instance, calls } = panel(() => rows);
  instance.handleInput("/");
  instance.handleInput("a");
  instance.handleInput("\x1b[B");
  assert.equal(instance.selectedKey(), "live:2");
  instance.handleInput("\x1b[A");
  assert.equal(instance.selectedKey(), "live:1");
  instance.handleInput("\x1b[B");
  await instance.handleInput("\r");
  assert.deepEqual(calls, ["focus", "chat"]);
  assert.equal(instance.isEditingText(), false);
});

test("search enter reopens a closed result and ignores an empty result set", async () => {
  const rows = [row({ key: "closed:1", state: "closed", name: "archive" })];
  const { instance, calls } = panel(() => rows);
  instance.handleInput("/");
  instance.handleInput("a");
  await instance.handleInput("\r");
  assert.deepEqual(calls, ["reopen", "chat"]);

  const empty = panel(() => rows);
  empty.instance.handleInput("/");
  empty.instance.handleInput("z");
  await empty.instance.handleInput("\r");
  assert.deepEqual(empty.calls, []);
});

test("changing search starts at the first result and clearing restores the original position", async () => {
  const rows = Array.from({ length: 12 }, (_, index) => row({ key: `live:${index}`, name: `session ${index}` }));
  const { instance } = panel(() => rows);
  await instance.handleInput("G");
  await instance.handleInput("/");
  await instance.handleInput("session");
  assert.equal(instance.selectedKey(), "live:0", "the old list index must not choose a search result");
  await instance.handleInput("\x1b[B");
  await instance.handleInput("\x1b");
  assert.equal(instance.selectedKey(), "live:11", "clearing search restores the previous selection");
});

test("gg needs consecutive keys within 500 ms in the same focus", async t => {
  let now = 100;
  t.mock.method(performance, "now", () => now);
  const { instance } = panel(() => [row({ key: "first" }), row({ key: "last" })]);
  await instance.handleInput("G");
  await instance.handleInput("g");
  now += 501;
  await instance.handleInput("g");
  assert.equal(instance.selectedKey(), "last");
  instance.setFocused(false);
  instance.setFocused(true);
  await instance.handleInput("g");
  assert.equal(instance.selectedKey(), "last");
  await instance.handleInput("g");
  assert.equal(instance.selectedKey(), "first");
});

test("page keys navigate a screen at a time and Home/End reach the edges", async () => {
  const rows = Array.from({ length: 30 }, (_, index) => row({ key: `live:${index}`, name: `session ${index}` }));
  const { instance } = panel(() => rows);
  instance.render(theme, 80, 12);
  await instance.handleInput("\x1b[6~");
  const index = rows.findIndex((entry) => entry.key === instance.selectedKey());
  assert.ok(index > 1 && index < 10, "Page Down moves by the visible list height");
  assert.match(instance.render(theme, 80, 12).join("\n"), new RegExp(`❯ ○ session ${index} `));
  await instance.handleInput("\x1b[5~");
  assert.equal(instance.selectedKey(), "live:0");
  await instance.handleInput("\x1b[F");
  assert.equal(instance.selectedKey(), "live:29");
  await instance.handleInput("\x1b[H");
  assert.equal(instance.selectedKey(), "live:0");
});

test("opening a search result cannot be submitted twice while pending", async () => {
  let finish!: () => void;
  let opened = 0;
  const { instance, calls } = panel(() => [row()], { focus: () => {
    opened++;
    return new Promise<void>((resolve) => { finish = resolve; });
  } });
  await instance.handleInput("/");
  const pending = instance.handleInput("\r");
  await instance.handleInput("\r");
  assert.equal(opened, 1);
  assert.match(instance.render(theme, 80, 12).join("\n"), /session one.*Opening…/);
  finish();
  await pending;
  assert.deepEqual(calls, ["chat"]);
});

test("a late open cannot take focus after leaving Sessions, even after returning", async () => {
  for (const state of ["idle", "closed"]) for (const back of [false, true]) {
    const pending = Promise.withResolvers<void>();
    const { instance, calls } = panel(() => [row({ state })], {
      focus: () => pending.promise, reopen: () => pending.promise,
    });
    const opening = instance.handleInput("\r");
    instance.setFocused(false);
    if (back) instance.setFocused(true);
    pending.resolve();
    await opening;
    assert.deepEqual(calls, []);
  }
});

test("a failed search action leaves the query editable", async () => {
  const { instance, calls } = panel(() => [row()], { focus: () => { throw new Error("pane unavailable"); } });
  await instance.handleInput("/");
  await instance.handleInput("session");
  await instance.handleInput("\r");
  assert.equal(instance.isEditingText(), true);
  assert.match(instance.errorText() ?? "", /pane unavailable/);
  await instance.handleInput("z");
  assert.match(instance.render(theme, 80, 12).join("\n"), /sessionz/);
  assert.deepEqual(calls, []);
});

test("rename edits the selected row in place and keeps the full session list", async () => {
  const rows = [
    row({ key: "worker", state: "working", name: "Worker" }),
    row({ key: "live:1", name: "abc", current: true }),
    row({ key: "other", name: "Other idle" }),
    row({ key: "closed:history", state: "closed", name: "History" }),
  ];
  const renamed: string[] = [];
  const { instance } = panel(() => rows, { rename: (_row: any, next: string) => renamed.push(next) });
  instance.handleInput("r");
  instance.handleInput("\x1b[D"); // left
  instance.handleInput("\x1b[D"); // left

  // The caret is drawn where it is, not at the end of the draft: the whole point
  // of moving it is that the next character lands in a visible place.
  const drawn = instance.render(theme, 80, 20).join("\n");
  assert.ok(drawn.includes(`❯ ● a${CURSOR_MARKER}${renderFakeCursor("b")}c`), "the caret stays in the selected row");
  for (const text of ["Sessions", "Working", "Idle", "Closed", "Worker", "Other idle", "History"]) assert.ok(drawn.includes(text), text);
  assert.doesNotMatch(drawn, /Rename session/);

  instance.handleInput("X");
  await instance.handleInput("\r");
  assert.deepEqual(renamed, ["aXbc"], "the character lands where the caret is");
});

test("rename ignores unhandled terminal keys and pastes text without submitting it", async () => {
  const renamed: string[] = [];
  const { instance } = panel(() => [row({ name: "abc" })], { rename: (_row: any, next: string) => renamed.push(next) });
  await instance.handleInput("r");
  await instance.handleInput("\x1b[A");
  await instance.handleInput("\x1b[B");
  await instance.handleInput("\x1bOP");
  await instance.handleInput("\x1b[200~X");
  await instance.handleInput("\r");
  await instance.handleInput("new\x1b[201~");
  assert.deepEqual(renamed, [], "a newline inside a paste must not submit");
  await instance.handleInput("\r");
  assert.deepEqual(renamed, ["abcXnew"]);
});

test("Kitty keyboard events dispatch shortcuts and insert printable text", async () => {
  const renamed: string[] = [];
  const { instance } = panel(() => [row({ key: "live:1", name: "abc" }), row({ key: "live:2", name: "second" })], { rename: (_row: any, next: string) => renamed.push(next) });
  await instance.handleInput("\x1b[106u"); // j
  assert.equal(instance.selectedKey(), "live:2");
  await instance.handleInput("\x1b[107u"); // k
  assert.equal(instance.selectedKey(), "live:1");
  await instance.handleInput("\x1b[114u"); // r
  assert.equal(instance.isEditingText(), true);
  await instance.handleInput("\x1b[88u"); // X
  await instance.handleInput("\r");
  assert.deepEqual(renamed, ["abcX"]);
});

test("short lists show save errors next to the inline rename draft", async () => {
  const { instance } = panel(() => [row()], { rename: () => { throw new Error("write failed"); } });
  await instance.handleInput("r");
  await instance.handleInput("X");
  await instance.handleInput("\r");
  const lines = instance.render(theme, 40, 8);
  assertWidths(lines, 40);
  assert.equal(instance.isEditingText(), true);
  assert.match(lines.join("\n"), /write failed/);
  assert.match(lines.join("\n"), /session oneX/);
});

test("backspace removes a whole code point, not half a surrogate pair", async () => {
  const rows = [row({ key: "live:1", name: "ab\u{1F600}" })];
  const renamed: string[] = [];
  const { instance } = panel(() => rows, { rename: (_row: any, next: string) => renamed.push(next) });
  instance.handleInput("r");
  instance.handleInput("\x7f"); // backspace
  await instance.handleInput("\r");
  assert.deepEqual(renamed, ["ab"], "the emoji is removed whole");
});

test("caret and backspace treat a joined emoji as one character", async () => {
  const renamed: string[] = [];
  const { instance } = panel(() => [row({ name: "a👩‍💻b" })], { rename: (_row: any, next: string) => renamed.push(next) });
  await instance.handleInput("r");
  await instance.handleInput("\x1b[D");
  await instance.handleInput("\x7f");
  await instance.handleInput("\r");
  assert.deepEqual(renamed, ["ab"]);
});

test("an empty rename is refused instead of silently doing nothing", () => {
  const rows = [row({ key: "live:1", name: "abc" })];
  const renamed: string[] = [];
  const { instance } = panel(() => rows, { rename: (_row: any, next: string) => renamed.push(next) });
  instance.handleInput("r");
  for (let i = 0; i < 3; i++) instance.handleInput("\x7f");
  return instance.handleInput("\r").then(() => {
    assert.deepEqual(renamed, [], "nothing is written");
    assert.match(instance.errorText() ?? "", /needs a name/, "and the user is told why");
  });
});

test("help groups movement aliases and reflects the selected action", async () => {
  const { instance } = panel(() => [row({ key: "live:1", state: "working" }), row({ key: "closed:1", state: "closed" })]);
  await instance.handleInput("?");
  const working = instance.render(theme, 120, 24).join("\n");
  assert.match(working, /↑\/↓\/j\/k\s+move/);
  assert.doesNotMatch(working, /move too|open it|this list/);
  assert.match(working, /x\s+interrupt/);
  await instance.handleInput("\x1b");
  await instance.handleInput("j");
  await instance.handleInput("?");
  const closed = instance.render(theme, 120, 24).join("\n");
  assert.match(closed, /x\s+delete/);
  assert.doesNotMatch(closed, /x\s+interrupt/);
});


test("split paste cannot trigger Sessions shortcuts or confirm a pending deletion", async () => {
  for (const state of ["idle", "closed"]) {
    const { instance, calls } = panel(() => [row({ state })]);
    if (state === "closed") await instance.handleInput("x");
    for (const chunk of ["\x1b[200~", "x", "x", "\r", "q", "\x1b[201~"]) await instance.handleInput(chunk);
    assert.deepEqual(calls, []);
    await instance.handleInput("q");
    assert.deepEqual(calls, ["close"]);
  }
});

test("pasted key names remain text in rename", async () => {
  const renamed: string[] = [];
  const { instance } = panel(() => [row({ name: "a" })], { rename: (_row: any, next: string) => renamed.push(next) });
  await instance.handleInput("r");
  await instance.handleInput("return");
  await instance.handleInput("left");
  assert.deepEqual(renamed, [], "pasted words must not trigger named keys");
  await instance.handleInput("\r");
  assert.deepEqual(renamed, ["areturnleft"]);
});

test("only q hides the list and returns to Main", async () => {
  const { instance, calls } = panel(() => [row()]);
  await instance.handleInput("\x1b[1;1:2D");
  assert.deepEqual(calls, [], "holding the opening key must not immediately close the panel");
  await instance.handleInput("?");
  instance.render(theme, 120, 24);
  await instance.handleInput("\x1b[D");
  assert.deepEqual(calls, [], "left closes help first");
  await instance.handleInput("\x1b[D");
  await instance.handleInput("\x1b");
  await instance.handleInput("\x1b[113;1:2u");
  assert.deepEqual(calls, [], "left, Escape and repeated q leave Sessions open");
  await instance.handleInput("q");
  assert.deepEqual(calls, ["close"]);
});

test("q edits text in search and rename without closing Sessions", async () => {
  const { instance, calls } = panel(() => [row({ name: "alpha" })]);
  for (const command of ["/", "r"]) {
    await instance.handleInput(command);
    await instance.handleInput("q");
    assert.ok(instance.isEditingText());
    assert.match(instance.render(theme, 80, 12).join("\n"), /q/);
    await instance.handleInput("\x1b");
  }
  assert.deepEqual(calls, []);
});

test("the hint row says what the keys do in the current mode", () => {
  const rows = [row({ key: "live:1", name: "alpha" })];
  const { instance } = panel(() => rows);
  const normal = instance.render(theme, 120, 24).join("\n");
  assert.match(normal, /enter open/);
  assert.match(normal, /→ chat/);
  assert.match(normal, /q hide/);
  assert.match(normal, /\? keys/, "complete actions remain available in help");
  instance.handleInput("/");
  const searching = instance.render(theme, 120, 24).join("\n");
  assert.match(searching, /↑\/↓/, "arrow keys use compact glyphs");
  assert.match(searching, /pick/, "search has its own hint");
  assert.match(searching, /enter open/, "enter opens the selected result");
  assert.doesNotMatch(searching, /again to close/, "and does not advertise the close gesture");
  instance.handleInput("\x1b");
  instance.handleInput("r");
  assert.match(instance.render(theme, 120, 24).join("\n"), /←\/→ caret/, "rename hints use arrow glyphs");
});

test("compact footers keep help visible and leave secondary actions in the key list", async () => {
  const { instance } = panel(() => [row()]);
  for (const width of [24, 40]) {
    const lines = instance.render(theme, width, 12);
    assertWidths(lines, width);
    const footer = lines.at(-2)!;
    assert.match(footer, /↵ open.*\/ search.*\?/);
    assert.doesNotMatch(footer, /rename|interrupt|delete/);
  }
  await instance.handleInput("?");
  const help = instance.render(theme, 100, 24).join("\n");
  assert.match(help, /Keys/);
  assert.match(help, /r\s+rename/);
  assert.match(help, /x\s+exit/);
});

test("a session spawned by pi-interactive-subagents is not a closed row", () => {
  const dir = mkdtempSync(join(tmpdir(), "panel-subagent-"));
  const file = join(dir, "2026-01-01T00-00-00-000Z_abc.jsonl");
  writeFileSync(file, "{\"type\":\"session\",\"version\":3,\"id\":\"a\",\"timestamp\":\"2026-01-01T00:00:00.000Z\",\"cwd\":\"/tmp/x\"}\n");
  assert.equal(isSubagentSession(file), false, "a plain session is a session");
  // Both sidecars mean the same thing: this file was spawned, not started.
  for (const sidecar of [".loadout.json", ".cli.json"]) {
    writeFileSync(file + sidecar, "{}");
    assert.equal(isSubagentSession(file), true, sidecar + " marks a subagent");
  }
});

test("the closed scan skips subagent session files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "panel-scan-"));
  const header = JSON.stringify({ type: "session", version: 3, id: "id-1", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/tmp/x" });
  const message = JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "hello there world" }], timestamp: 1 } });
  const real = join(dir, "2026-01-01T00-00-00-000Z_real.jsonl");
  const spawned = join(dir, "2026-01-01T00-00-01-000Z_spawned.jsonl");
  for (const file of [real, spawned]) writeFileSync(file, header + "\n" + message + "\n");
  writeFileSync(spawned + ".loadout.json", "{}");

  const { rows } = await scanClosed(dir);
  assert.equal(rows.length, 1, "only the session a human started is listed");
  assert.equal(rows[0]!.sessionFile, real);
});

test("a warm scan reuses rows whose file stamp is unchanged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "panel-warm-"));
  const header = JSON.stringify({ type: "session", version: 3, id: "id-1", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/tmp/x" });
  const message = JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "hello there world" }], timestamp: 1 } });
  writeFileSync(join(dir, "2026-01-01T00-00-00-000Z_one.jsonl"), header + "\n" + message + "\n");

  const cold = await scanClosed(dir);
  assert.equal(cold.rows.length, 1);
  assert.equal(cold.cache.length, 1);
  assert.match(cold.cache[0]!.stamp, /^\d+:\d+(\.\d+)?$/, "the stamp is size:mtime");

  // Second pass with the cache from the first: the same row, still stamped.
  const warm = await scanClosed(dir, cold.cache);
  assert.equal(warm.rows.length, 1);
  assert.equal(warm.rows[0]!.key, cold.rows[0]!.key);
  assert.equal(warm.cache[0]!.stamp, cold.cache[0]!.stamp);
});

test("a session file that disappears leaves the cached list", async () => {
  const dir = mkdtempSync(join(tmpdir(), "panel-gone-"));
  const header = JSON.stringify({ type: "session", version: 3, id: "id-1", timestamp: "2026-01-01T00:00:00.000Z", cwd: "/tmp/x" });
  const message = JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: [{ type: "text", text: "hello there world" }], timestamp: 1 } });
  const file = join(dir, "2026-01-01T00-00-00-000Z_one.jsonl");
  writeFileSync(file, header + "\n" + message + "\n");
  const cold = await scanClosed(dir);
  assert.equal(cold.rows.length, 1, "the session is there to begin with");

  rmSync(file);
  const after = await scanClosed(dir, cold.cache);
  assert.equal(after.rows.length, 0, "a deleted file must not survive in the cache");
});

test("the namer leaves an already-named session alone", async () => {
  let completed = 0;
  const namer = createNamer({
    pi: { setSessionName: () => {} } as any,
    model: () => "p/model-a",
  });
  const context = {
    sessionManager: {
      getSessionName: () => "already named",
      getBranch: () => [{ type: "message", message: { role: "user", content: "rename the session panel" } }],
    },
    modelRegistry: {
      find: () => ({ id: "model-a" }),
      complete: async () => { completed++; return { content: [] }; },
    },
  } as any;
  await namer(context);
  assert.equal(completed, 0, "must not spend a model call on a named session");
});

/** A registry stub with a few models, shaped like the real one. */
function fakeRegistry(models: { provider: string; id: string }[]) {
  return {
    find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
    getModelsOfType: () => models,
  } as any;
}

test("resolveModel splits on the first slash only", () => {
  const registry = fakeRegistry([
    { provider: "p", id: "team/model-a" },
    { provider: "q", id: "team/model-a" },
  ]);
  const result = resolveModel(registry, "q/team/model-a");
  assert.ok("model" in result);
  assert.equal(result.model!.provider, "q");
  assert.equal(result.model!.id, "team/model-a");
});

test("an id without a provider prefix is rejected with a usable message", () => {
  const result = resolveModel(fakeRegistry([{ provider: "p", id: "model-a" }]), "model-a");
  assert.ok("error" in result);
  assert.match(result.error, /needs a provider prefix/);
});

test("an unknown model is reported rather than silently skipped", () => {
  const result = resolveModel(fakeRegistry([{ provider: "p", id: "model-a" }]), "p/missing");
  assert.ok("error" in result);
  assert.match(result.error, /no model/);
});

test("an empty spec is reported", () => {
  const result = resolveModel(fakeRegistry([]), "   ");
  assert.ok("error" in result);
});

test("config is JSON, and only titleModel is read", () => {
  const dir = mkdtempSync(join(tmpdir(), "panel-config-"));
  mkdirSync(join(dir, "session-panel"), { recursive: true });
  const write = (text: string) => writeFileSync(join(dir, "session-panel", "config.json"), text);

  write('{ "titleModel": "p/model-a" }');
  assert.deepEqual(readConfig(dir), { titleModel: "p/model-a" }, "object form");

  write("");
  assert.deepEqual(readConfig(dir), {}, "empty file means off");

  write("{ broken json");
  assert.deepEqual(readConfig(dir), {}, "broken json means off, not a crash");

  // A bare string is not JSON and must not be accepted.
  write("p/model-a");
  assert.deepEqual(readConfig(dir), {}, "a bare string is not a config");
});

test("a broken model config is reported once, not on every prompt", async () => {
  const reasons: string[] = [];
  const namer = createNamer({
    pi: { setSessionName: () => {} } as any,
    model: () => "p/does-not-exist",
    onBroken: (r) => reasons.push(r),
  });
  const context = {
    sessionManager: {
      getSessionName: () => undefined,
      getBranch: () => [{ type: "message", message: { role: "user", content: "rename the session panel" } }],
    },
    modelRegistry: fakeRegistry([{ provider: "a", id: "other" }]),
  } as any;

  await namer(context);
  await namer(context);
  await namer(context);
  assert.equal(reasons.length, 1, "one warning per process is enough");
  assert.match(reasons[0]!, /no model/);
});

test("two processes on one session file collapse into one row", () => {
  const file = "/sessions/one.jsonl";
  const records = [
    { pid: 1, cwd: "/w", state: "idle" as const, updatedAt: 100, sessionFile: file },
    { pid: 2, cwd: "/w", state: "working" as const, updatedAt: 300, sessionFile: file },
    { pid: 3, cwd: "/w", state: "idle" as const, updatedAt: 50, sessionFile: "/sessions/two.jsonl" },
    // A process that has not written a file yet cannot be matched to anything.
    { pid: 4, cwd: "/w", state: "idle" as const, updatedAt: 10 },
  ];
  const out = dedupeLive(records);
  assert.equal(out.length, 3, "one row per session file, plus the fileless one");
  assert.equal(out.filter((r) => r.sessionFile === file).length, 1, "no duplicate");
  assert.equal(out.find((r) => r.sessionFile === file)!.pid, 2, "the most recent process wins");
  assert.ok(out.some((r) => r.pid === 4), "a record without a file is kept");
});

test("every working row draws the same glyph", () => {
  // Rows used to take a per-row phase offset so they would not march in lockstep.
  // Claude Code has one spinner per conversation, so a list where each row breathes
  // on its own schedule has no counterpart there and reads as several unrelated
  // animations.
  //
  // The keys matter: a per-row phase hashed from the key can collide, and live:1 /
  // live:2 / live:3 hash to phases 1037 / 1036 / 1035, which drew identical glyphs
  // even with the bug in place. These are real pid-shaped keys, whose phases are
  // far apart (1744 / 1729 / 321), so the assertion actually discriminates.
  const rows = [
    row({ key: "live:11729", state: "working", name: "one", workingSince: 1_700_000_000_000, updatedAt: 1_700_000_000_000 }),
    row({ key: "live:12561", state: "working", current: true, name: "two", workingSince: 1_700_000_000_000, updatedAt: 1_700_000_000_000 }),
    row({ key: "live:14002", state: "working", name: "three", workingSince: 1_700_000_000_000, updatedAt: 1_700_000_000_000 }),
  ];
  const { instance } = panel(() => rows);
  const realNow = Date.now;
  const glyph = /[·✢✳✶✻✽]/;
  try {
    const base = 1_700_000_000_000;
    for (let ms = 0; ms <= 2000; ms += 100) {
      Date.now = () => base + ms;
      for (const width of [36, 100]) {
        const lines = instance.render(theme, width, 20);
        const titles = lines.filter(line => / (one|two|three) /.test(line));
        assert.equal(titles.length, 3);
        // Check the title column, not just the presence of a spinner anywhere in the row.
        const frames = titles.map(line => line[4]!);
        assert.match(frames[0]!, glyph);
        assert.equal(new Set(frames).size, 1, "all Working titles must share a frame and column");
        assert.match(lines.join("\n"), /● \d+s/);
      }
    }
  } finally {
    Date.now = realNow;
  }
});

test("the frame key changes as the spinner moves", () => {
  const rows = [row({ state: "working", workingSince: 1_700_000_000_000, updatedAt: 1_700_000_000_000 })];
  const { instance } = panel(() => rows);
  const realNow = Date.now;
  try {
    const base = 1_700_000_000_000;
    Date.now = () => base;
    instance.render(theme, 100, 20);
    const seen = new Set<string>();
    for (let ms = 0; ms <= 2000; ms += 50) {
      Date.now = () => base + ms;
      if (instance.needsRedraw(theme, 100, 20)) {
        const line = instance.render(theme, 100, 20).find(line => line.includes("session one"))!;
        seen.add(line.match(/[·✢✳✶✻✽]/)![0]);
      }
    }
    assert.ok(seen.size >= 5, "the visible spinner must traverse at least five glyphs, not merely update its timer");
  } finally {
    Date.now = realNow;
  }
});

test("the closed scan covers every project when the session lives in the default dir", () => {
  // Regression: passing getSessionDir() unconditionally narrowed the scan to the
  // current project, where the only file is the running session. The list came
  // out empty, and an empty section draws no header, so Closed vanished.
  const manager = { getSessionDir: () => "/agent/sessions/--project--", usesDefaultSessionDir: () => true };
  assert.equal(closedScanDir(manager), undefined, "undefined means listAll() scans every project");
});

test("the closed scan stays inside an explicit session dir", () => {
  const manager = { getSessionDir: () => "/elsewhere/sessions", usesDefaultSessionDir: () => false };
  assert.equal(closedScanDir(manager), "/elsewhere/sessions", "pi -r scans only that dir; so do we");
});

test("a session manager without the probe still scans every project", () => {
  // ReadonlySessionManager does not declare usesDefaultSessionDir, so the panel
  // must not assume it exists; the safe answer is the wider scan.
  const manager = { getSessionDir: () => "/agent/sessions/--project--" };
  assert.equal(closedScanDir(manager), undefined);
});


test("moving selection cancels deletion and the next row needs two presses", async () => {
  const { instance, calls } = panel(() => [row({ key: "a", state: "closed" }), row({ key: "b", state: "closed" })]);
  instance.render(theme, 100, 20);
  await instance.handleInput("x");
  await instance.handleInput("j");
  assert.equal(instance.selectedKey(), "b");
  assert.doesNotMatch(instance.render(theme, 100, 20).at(-2)!, /permanently/);
  await instance.handleInput("x");
  assert.deepEqual(calls, []);
  await instance.handleInput("x");
  assert.deepEqual(calls, ["remove"]);
});

test("a rename draft cannot transfer to a different session at the same path", async () => {
  const target = row({ state: "closed", key: "a", sessionFile: "/tmp/a", sessionId: "original" });
  const { instance, calls } = panel(() => [target]);
  instance.render(theme, 100, 20);
  await instance.handleInput("r");
  await instance.handleInput("X");
  target.sessionId = "replacement";
  await instance.handleInput("\r");
  assert.deepEqual(calls, []);
  assert.equal(instance.isEditingText(), false);
});

test("a changed or missing confirmation target cannot be deleted", async () => {
  for (const change of ["missing", "live", "file", "identity"]) {
    let rows = [row({ key: "a", state: "closed", sessionFile: "/tmp/a", sessionId: "original" })];
    const { instance, calls } = panel(() => rows);
    instance.render(theme, 100, 20);
    await instance.handleInput("x");
    if (change === "missing") rows = [];
    else if (change === "live") rows[0]!.state = "idle";
    else if (change === "file") rows[0]!.sessionFile = "/tmp/b";
    else rows[0]!.sessionId = "replacement";
    await instance.handleInput("x");
    assert.deepEqual(calls, [], change);
  }
});

test("key repeat cannot arm or confirm deletion", async () => {
  const { instance, calls } = panel(() => [row({ state: "closed" })]);
  instance.render(theme, 100, 20);
  await instance.handleInput("\x1b[120;1:2u");
  assert.doesNotMatch(instance.render(theme, 100, 20).at(-2)!, /permanently/);
  await instance.handleInput("x");
  await instance.handleInput("\x1b[120;1:2u");
  assert.deepEqual(calls, []);
  await instance.handleInput("x");
  assert.deepEqual(calls, ["remove"]);
});

test("failed deletion leaves the list visible and requires confirmation again", async () => {
  let attempts = 0;
  const { instance } = panel(() => [row({ state: "closed", name: "Keep me" })], { remove: () => { attempts++; throw new Error("Permission denied"); } });
  await instance.handleInput("x");
  await instance.handleInput("x");
  assert.equal(attempts, 1);
  const screen = instance.render(theme, 100, 20).join("\n");
  assert.match(screen, /Keep me/);
  assert.match(screen, /Permission denied/);
  await instance.handleInput("x");
  assert.equal(attempts, 1);
});
