// The agent panel's reader (src/agent-stream.ts): a session's file becomes a short list, read on from its last place.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { changeOf, listSessions, mask, picture, readStream, readTeam, stopOf, tailLines } from "../dist/agent-stream.js";

process.env.FREYM_CLAUDE_BIN = "/nonexistent/claude";
const SID = "11111111-2222-3333-4444-555555555555";
const ID = `claude:${SID}`;
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

function setup() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ags-")));
  const root = path.join(home, "work", "shop");
  fs.mkdirSync(path.join(root, ".board"), { recursive: true });
  fs.writeFileSync(path.join(root, ".board", "board.json"), JSON.stringify({ version: 2, pages: [], nodes: [] }));
  const dir = path.join(home, ".claude", "projects", root.replace(/[^a-zA-Z0-9-]/g, "-"));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${SID}.jsonl`);
  let t = Date.now() - 60_000;
  const row = (r) => JSON.stringify({ timestamp: new Date((t += 1000)).toISOString(), cwd: root, sessionId: SID, ...r }) + "\n";
  const you = (content) => row({ type: "user", message: { role: "user", content } });
  const say = (mid, ...content) => row({ type: "assistant", message: { id: mid, role: "assistant", content } });
  const call = (id, name, input) => ({ type: "tool_use", id, name, input });
  const back = (id, content, more = {}, toolUseResult) => row({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, ...more }] }, ...(toolUseResult ? { toolUseResult } : {}) });
  return { home, root, file, you, say, call, back, row, add: (...rows) => fs.appendFileSync(file, rows.join("")) };
}

const COMMENT = "c_" + "a1b2c3"; // as freym makes the id of a comment

test("a session's words, calls, results, changes and pictures; the next read gives only what is new", () => {
  const s = setup();
  s.add(
    s.you("Make the title smaller"),
    s.say("m1", { type: "text", text: "I look at the page." }),
    s.say("m1", s.call("a", "Bash", { command: "freym set n_abc123 && cat x", description: "Look at the hero" }), s.call("b", "Read", { file_path: "/x/hero.png" })),
    s.back("a", "node n_abc123 and n_def456"),
    s.back("b", [{ type: "image", source: { type: "base64", media_type: "image/png", data: PNG } }]),
    s.say("m2", s.call("c", "Edit", { file_path: `${s.root}/site/index.html`, old_string: "a", new_string: "b" })),
  );
  const one = readStream(s.root, ID, { homeDir: s.home });
  assert.equal(one.reset, true);
  assert.deepEqual(one.items.map((i) => [i.kind, i.text, i.state]), [
    ["you", "Make the title smaller", undefined],
    ["say", "I look at the page.", undefined],
    ["tool", "Look at the hero", "ok"],
    ["tool", "Read hero.png", "ok"],
    ["tool", "Edit index.html", "run"],
  ]);
  assert.deepEqual(one.items[2].ids, ["n_abc123", "n_def456"]);
  const pic = picture(s.root, ID, one.items[3].pics[0], { homeDir: s.home });
  assert.equal(pic.type, "image/png");
  assert.equal(pic.body.toString("base64"), PNG);

  // Half a row: it waits; then the whole row changes the call it belongs to.
  const done = s.back("c", "ok", {}, { structuredPatch: [{ lines: [" x", "-a", "+b", "+c"] }] });
  fs.appendFileSync(s.file, done.slice(0, 50));
  assert.deepEqual(readStream(s.root, ID, { homeDir: s.home, since: one.rev }).items, []);
  fs.appendFileSync(s.file, done.slice(50));
  const two = readStream(s.root, ID, { homeDir: s.home, since: one.rev });
  assert.equal(two.reset, false);
  assert.deepEqual(two.items.map((i) => [i.text, i.state, i.add, i.del]), [["Edit index.html", "ok", 2, 1]]);
});

test("a new file counts its lines; a Write of the same words, a failed edit and another tool count none", () => {
  assert.deepEqual(changeOf({ type: "create", content: "one\ntwo\nthree\n", structuredPatch: [] }), { add: 3 });
  assert.deepEqual(changeOf({ type: "create", content: "one\ntwo", structuredPatch: [] }), { add: 2 });
  assert.deepEqual(changeOf({ type: "update", content: "one\ntwo\n", structuredPatch: [] }), {});
  for (const x of ["Error: String to replace not found in file.", { stdout: "+a", stderr: "" }, undefined]) assert.deepEqual(changeOf(x), {});
  const long = changeOf({ structuredPatch: [{ lines: Array.from({ length: 100 }, (_, i) => `+l${i}`) }, { lines: ["-TOKEN=abcd1234efgh5678"] }] });
  assert.deepEqual([long.add, long.del, long.diff.length], [100, 1, 40], "all lines count, forty show");
});

test("a call with no result ends with the next message; code full of ids names no node", () => {
  const s = setup();
  s.add(s.say("m1", s.call("a", "Bash", { command: `grep -n ${COMMENT} ui/App.tsx`, description: "Read" })), s.say("m2", { type: "text", text: "Next." }));
  const r = readStream(s.root, ID, { homeDir: s.home });
  assert.equal(r.items[0].state, "ok");
  assert.equal(r.items[0].ids, undefined);
});

test("what the app adds is not the person's: a task of the board is, a watch that starts or ends is no news", () => {
  const s = setup();
  const note = (summary, event) => s.you(`<task-notification>\n<summary>${summary}</summary>\n<event>${event}</event>\n</task-notification>`);
  s.add(
    s.you("<system-reminder>rules</system-reminder>"),
    s.row({ type: "user", isMeta: true, message: { role: "user", content: "a loaded skill" } }),
    note("Monitor event", "watching shop (http://shop.localhost:4470) · 0 open, 0 taken"),
    note("Monitor event", "[Monitor expired after 30m]"),
    note("Monitor event", `batch b_1 · 1 comment: ${COMMENT} (answer each)\n${COMMENT}  on "Hero" (hero.html, node n_abc123): make it smaller`),
    note("Background command «Tests» completed", ""),
  );
  const r = readStream(s.root, ID, { homeDir: s.home });
  assert.deepEqual(r.items.map((i) => [i.kind, i.text, i.board ?? false]), [
    ["you", "make it smaller", true],
    ["note", "Background command «Tests» completed", false],
  ]);
  assert.deepEqual(r.items[0].ids, [COMMENT]);
});

test("what another session wrote is a note with its name, not the person's words", () => {
  const s = setup();
  s.add(s.you('<cross-session-message from="uds:/tmp/x.sock" from-name="The shop" from-mode="x">\nThe pictures of n_abc123 are ready.\n</cross-session-message>'), s.you("Thanks"));
  assert.deepEqual(readStream(s.root, ID, { homeDir: s.home }).items.map((i) => [i.kind, i.text, i.ids]), [
    ["note", "A message of another session\nFrom «The shop»: The pictures of n_abc123 are ready.", ["n_abc123"]],
    ["you", "Thanks", undefined],
  ]);
});

test("a question shows its words and its answers", () => {
  const s = setup();
  s.add(s.say("m1", s.call("q", "AskUserQuestion", { questions: [{ question: "Which hero?", options: [{ label: "A" }, { label: "B" }] }] })));
  const [it] = readStream(s.root, ID, { homeDir: s.home }).items;
  assert.deepEqual(it.ask, [{ q: "Which hero?", options: ["A", "B"] }]);
  assert.equal(it.state, "run");
});

test("only this project's sessions, and no path in an id", async () => {
  const s = setup();
  s.add(s.you("hello"));
  const other = path.join(s.home, "work", "other");
  fs.mkdirSync(path.join(other, ".board"), { recursive: true });
  fs.writeFileSync(path.join(other, ".board", "board.json"), JSON.stringify({ version: 2, pages: [], nodes: [] }));
  assert.equal((await listSessions(s.root, s.home)).length, 1);
  assert.equal((await listSessions(other, s.home)).length, 0);
  assert.equal(readStream(other, ID, { homeDir: s.home }), null);
  assert.equal(readStream(s.root, "claude:../../etc/passwd", { homeDir: s.home }), null);
  assert.equal(readStream(s.root, ID, { homeDir: s.home, sub: "../x" }), null);
  assert.equal(picture(s.root, ID, "0-99999999-0", { homeDir: s.home }), null);
});

test("keys and tokens show as dots, plain words stay", () => {
  const key = "sk-" + "a1b2c3d4e5f6g7h8i9j0";
  assert.equal(mask(`use ${key} now`), "use ••• now");
  assert.equal(mask("curl -H 'Authorization: Bearer abc123def456ghi'"), "curl -H 'Authorization: Bearer •••'");
  assert.equal(mask("API_KEY=abcd1234efgh5678"), "API_KEY=•••");
  assert.equal(mask("TOKEN=abcd1234efgh5678 npm test"), "TOKEN=••• npm test");
  assert.equal(mask('DB_PASSWORD="onlyletters"'), 'DB_PASSWORD="•••"');
  assert.equal(mask('{"token": "abcd1234efgh"}'), '{"token": "•••"}');
  assert.equal(mask("postgres://me:pa55word@db.host/x"), "postgres://me:•••@db.host/x");
  assert.equal(mask("-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\nafter"), "•••\nafter");
  assert.equal(mask('4.0M tokens: 41200000 of them; const KEY = "board:side-w"; http://localhost:4490/a@2x.png'), '4.0M tokens: 41200000 of them; const KEY = "board:side-w"; http://localhost:4490/a@2x.png');
  assert.equal(mask("the password field is empty and the token colour stays"), "the password field is empty and the token colour stays");
});

test("a command with no words of its own shows itself, not the folder it goes to", () => {
  const s = setup();
  s.add(s.say("m1", s.call("a", "Bash", { command: 'cd "/x y/ui" && grep -n width App.tsx\necho 2' }), s.call("b", "Bash", { command: "ls -la" })));
  assert.deepEqual(readStream(s.root, ID, { homeDir: s.home }).items.map((i) => i.text), ["grep -n width App.tsx", "ls -la"]);
});

test("the agents: who works, the tokens of each answer once, a stopped one is not done", async () => {
  const s = setup();
  const usage = (out, ctx) => ({ input_tokens: 2, cache_read_input_tokens: ctx, cache_creation_input_tokens: 0, output_tokens: out });
  const ans = (id, out, ctx, text, more = {}) => s.row({ type: "assistant", message: { id, role: "assistant", model: "claude-opus-5-6", usage: usage(out, ctx), content: [{ type: "text", text }] }, ...more });
  // One answer in two rows: the last one has its whole count.
  s.add(s.you("Go"), ans("m1", 10, 100, "I start."), ans("m1", 40, 100, "Two agents help."), ans("m2", 5, 900, "They work."));
  const dir = path.join(path.dirname(s.file), SID, "subagents");
  fs.mkdirSync(dir, { recursive: true });
  const sub = (id, meta, ...rows) => (fs.writeFileSync(path.join(dir, `agent-${id}.jsonl`), rows.join("")), fs.writeFileSync(path.join(dir, `agent-${id}.meta.json`), JSON.stringify(meta)));
  sub("aaaaaa1", { description: "Review the page" }, s.you("Look"), ans("x1", 7, 50, "I read the page."));
  sub("aaaaaa2", { description: "Draw", finished: true }, s.you("Draw"), ans("y1", 9, 60, "Done."));
  sub("aaaaaa3", { description: "Check", finished: true }, s.you("Check"), ans("z1", 3, 60, "API Error", { isApiErrorMessage: true }));
  const team = await readTeam(s.root, ID, s.home);
  assert.deepEqual([team[0].wrote, team[0].context, team[0].state, team[0].sub], [45, 902, "busy", undefined]);
  const by = Object.fromEntries(team.slice(1).map((a) => [a.name, a]));
  assert.equal(team[1].name, "Review the page"); // the one that works stands first
  assert.deepEqual([by["Review the page"].state, by["Review the page"].now, by["Review the page"].wrote], ["busy", "I read the page.", 7]);
  assert.deepEqual([by.Draw.state, by.Draw.failed, by.Check.state, by.Check.failed], ["ended", undefined, "ended", true]);
  // More work: only what is new is read, and it adds up.
  s.add(ans("m3", 100, 1000, "Next."));
  assert.equal((await readTeam(s.root, ID, s.home))[0].wrote, 145);
  assert.equal(await readTeam(s.root, "claude:../../x", s.home), null);
});

test("a command that runs shows its last lines; one that ended does not; a link is never read", () => {
  const s = setup();
  const tmp = path.join(s.home, "tmp");
  process.env.FREYM_CLAUDE_TMP = tmp;
  try {
    const dir = path.join(tmp, path.basename(path.dirname(s.file)), SID, "tasks");
    fs.mkdirSync(dir, { recursive: true });
    s.add(s.say("m1", s.call("a", "Bash", { command: "npm test", description: "Test" })));
    const id = readStream(s.root, ID, { homeDir: s.home }).items[0].id;
    fs.symlinkSync(s.file, path.join(dir, "aaaaaaa.output"));
    assert.equal(readStream(s.root, ID, { homeDir: s.home }).live, undefined);
    fs.writeFileSync(path.join(dir, "bbbbbbb.output"), "one\ntwo\nTOKEN=abcd1234efgh5678\n");
    assert.deepEqual(readStream(s.root, ID, { homeDir: s.home }).live, { [id]: "one\ntwo\nTOKEN=•••" });
    s.add(s.back("a", "ok"));
    assert.equal(readStream(s.root, ID, { homeDir: s.home }).live, undefined);
  } finally {
    delete process.env.FREYM_CLAUDE_TMP;
  }
});

test("a terminal's colours and redrawn lines go; the last eight lines stay", () => {
  assert.equal(tailLines("\x1b[32m✓ ok\x1b[0m\n10%\r50%\r100%\n\n\n"), "✓ ok\n100%");
  assert.equal(tailLines(Array.from({ length: 20 }, (_, i) => `l${i}`).join("\n")).split("\n").length, 8);
});

test("a session's age is its last words, not the file's date; the one that runs the watch stands first", async () => {
  const s = setup();
  // The words of nine days before; then the app adds rows with no time, now.
  const day = new Date(Date.now() - 9 * 86_400_000).toISOString();
  s.add(s.row({ type: "user", message: { role: "user", content: "old" }, timestamp: day }), JSON.stringify({ type: "cost-state" }) + "\n");
  assert.deepEqual(await listSessions(s.root, s.home), []);
  assert.equal(readStream(s.root, ID, { homeDir: s.home }).state, "ended");

  const dir = path.dirname(s.file);
  const talk = (sid, ago) => fs.writeFileSync(path.join(dir, `${sid}.jsonl`), JSON.stringify({ type: "user", cwd: s.root, sessionId: sid, timestamp: new Date(Date.now() - ago).toISOString(), message: { role: "user", content: "x" } }) + "\n");
  const [a, b, c] = ["a", "b", "c"].map((x) => `${x.repeat(8)}-2222-3333-4444-555555555555`);
  talk(a, 1000);
  talk(b, 30_000);
  talk(c, 3_600_000);
  const list = () => listSessions(s.root, s.home).then((l) => l.map((x) => [x.id.slice(7, 8), x.state, x.watch]));
  assert.deepEqual(await list(), [["a", "busy", undefined], ["b", "busy", undefined], ["c", "ended", undefined]]);
  const watches = path.join(s.root, ".board", "watches");
  fs.mkdirSync(watches);
  fs.writeFileSync(path.join(watches, `${process.pid}.json`), JSON.stringify({ pid: process.pid, since: day, at: new Date().toISOString(), agent: "Claude Code", session: b }));
  assert.deepEqual(await list(), [["b", "busy", true], ["a", "busy", undefined], ["c", "ended", undefined]]);
});

test("the words of a stop: a limit, or an error", () => {
  for (const text of ["You've hit your 5-hour limit · resets 6pm (Europe/Madrid)", "Usage limit reached", "429 Too Many Requests", "RESOURCE_EXHAUSTED: Quota exceeded", "You're out of extra usage"]) assert.equal(stopOf(text).why, "limit", text);
  for (const text of ["Claude Code exited (code 1)", "API Error: Connection lost mid-response", "Not logged in · Please run /login", "The file is over the size limit of this tool"]) assert.equal(stopOf(text).why, "error", text);
  assert.equal(stopOf("Try later", "usageLimitExceeded").why, "limit", "the service's own name for it");
  assert.equal(stopOf("a\n\n  b").text, "a b", "one line");
});

test("a terminal's session at a limit is stopped, with its words, until its next words", async (t) => {
  const s = setup();
  const bin = path.join(s.home, "claude");
  fs.writeFileSync(bin, `#!${process.execPath}\nconsole.log(JSON.stringify([{ sessionId: "${SID}", status: "idle" }]));\n`, { mode: 0o755 });
  const before = process.env.FREYM_CLAUDE_BIN;
  process.env.FREYM_CLAUDE_BIN = bin;
  t.after(() => void (process.env.FREYM_CLAUDE_BIN = before));
  const watches = path.join(s.root, ".board", "watches");
  fs.mkdirSync(watches);
  const now = new Date().toISOString();
  fs.writeFileSync(path.join(watches, `${process.pid}.json`), JSON.stringify({ pid: process.pid, since: now, at: now, agent: "Claude Code", session: SID }));
  const limit = "You've hit your 5-hour limit";
  s.add(s.you("Go on"), s.row({ type: "assistant", isApiErrorMessage: true, error: "rate_limit", message: { id: "e1", role: "assistant", content: [{ type: "text", text: limit }] } }));
  await new Promise((r) => setTimeout(r, 3100)); // Claude Code's own list is asked for each 3 s
  const list = async () => (await listSessions(s.root, s.home)).map((x) => [x.state, x.stopped]);
  const read = () => readStream(s.root, ID, { homeDir: s.home });
  assert.deepEqual(await list(), [["idle", { why: "limit", text: limit }]]);
  assert.deepEqual([read().state, read().stopped], ["idle", { why: "limit", text: limit }]);
  s.add(s.you("Again"), s.say("m2", { type: "text", text: "Done." }));
  assert.deepEqual(await list(), [["idle", undefined]]);
  assert.equal(read().stopped, undefined);
});
