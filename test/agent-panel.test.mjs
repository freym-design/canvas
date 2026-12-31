import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Window } from "happy-dom";
import { build } from "vite";
import { act, createElement } from "react";

const project = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const browser = new Window({ url: "http://localhost/" });
const originalGlobals = new Map();
let temporary, createRoot, ui;
/** What the board server answers: the sessions, and each session's stream. */
let sessions = [];
let streams = {};
const asked = [];

const expose = (name, value) => {
  originalGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
};

before(async () => {
  expose("window", browser);
  for (const name of ["document", "navigator", "location", "localStorage", "Node", "Element", "HTMLElement", "Event", "KeyboardEvent", "MutationObserver", "ResizeObserver", "CSS"]) expose(name, browser[name]);
  for (const name of ["getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) expose(name, browser[name].bind(browser));
  expose("IS_REACT_ACT_ENVIRONMENT", true);
  expose("fetch", async (input) => {
    const url = new URL(String(input), "http://localhost/");
    const id = url.searchParams.get("id");
    const json = (v) => new Response(JSON.stringify({ ok: true, ...v }), { headers: { "content-type": "application/json" } });
    if (url.pathname === "/api/agents/sessions") return json({ sessions });
    if (url.pathname === "/api/agents/team") return json({ team: [] });
    if (url.pathname === "/api/agents/stream") {
      asked.push(id);
      const on = sessions.find((s) => s.id === id);
      return json({ rev: 1, reset: true, items: streams[id] ?? [], state: on?.state ?? "ended", ...(on?.waitingFor ? { waitingFor: on.waitingFor } : {}), ...(on?.stopped ? { stopped: on.stopped } : {}) });
    }
    return json({});
  });
  browser.matchMedia = (query) => Object.assign(new browser.EventTarget(), { media: query, matches: false, addListener() {}, removeListener() {} });
  ({ createRoot } = await import("react-dom/client"));
  temporary = await mkdtemp(join(project, "node_modules/.agent-panel-test-"));
  const input = { AgentPanel: "ui/AgentPanel.tsx", agentFeed: "ui/agentFeed.ts" };
  const result = await build({
    configFile: false, root: project, logLevel: "silent",
    build: { ssr: true, write: false, minify: false, rollupOptions: { input: Object.fromEntries(Object.entries(input).map(([k, f]) => [k, join(project, f)])), output: { entryFileNames: "[name].mjs", chunkFileNames: "[name]-[hash].mjs" }, onwarn(warning, warn) { if (!["MODULE_LEVEL_DIRECTIVE", "SOURCEMAP_ERROR"].includes(warning.code)) warn(warning); } } },
  });
  for (const output of result.output) if (output.type === "chunk") await writeFile(join(temporary, output.fileName), output.code);
  ui = Object.assign({}, ...(await Promise.all(Object.keys(input).map((k) => import(pathToFileURL(join(temporary, `${k}.mjs`)).href)))));
});

after(async () => {
  await browser.happyDOM.close();
  if (temporary) await rm(temporary, { recursive: true, force: true });
  for (const [name, descriptor] of originalGlobals) descriptor ? Object.defineProperty(globalThis, name, descriptor) : delete globalThis[name];
});

const ago = (ms) => new Date(Date.now() - ms).toISOString();
const say = (id, text, at) => ({ id, rev: 1, at, kind: "say", text });
const session = (id, state, ms, more = {}) => ({ id: `claude:${id}`, title: id, at: ago(ms), state, ...more });
const task = (id, text, ms, more = {}) => ({ id, kind: "task", page: "p", nodes: [], text, by: "you", at: ago(ms), sentAt: ago(ms), status: "open", replies: [], ...more });
const wait = (ms) => act(async () => void (await new Promise((r) => setTimeout(r, ms))));

async function panel(t) {
  const host = browser.document.createElement("div");
  browser.document.body.append(host);
  const root = createRoot(host);
  let props = { nodes: [], comments: [], pending: [], page: "p", commentNode: () => undefined, onNode() {}, onClose() {}, field: null };
  const draw = (more = {}) => act(async () => root.render(createElement(ui.AgentPanel, (props = { ...props, ...more }))));
  t.after(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  await draw();
  await wait(50);
  const title = () => host.querySelector(".bd-ag-title span").textContent;
  /** Each line of the feed: the person's with its small words, without the time, and «Works» without its seconds. */
  const feed = () => [...host.querySelector(".bd-ag-list").children].map((e) => (e.className === "bd-ag-you" ? `${e.querySelector("small").textContent.replace(/ · (?:\d+ \w+, )?\d\d:\d\d/, "")}: ${e.querySelector("p").textContent}` : e.textContent.replace(/^Works · \d+ s$/, "Works")));
  return { host, draw, title, feed };
}

test("the session on show: one that works keeps its place, one that ended or rests gives it up", () => {
  const { nextShown } = ui;
  const next = (shown, ...list) => nextShown(shown, list)?.id.slice(7);
  const on = (id, more) => ({ id: `claude:${id}`, ...more });
  assert.equal(next(null, session("rests", "idle", 5000), session("works", "busy", 9000)), "works");
  assert.equal(next(on("old"), session("new", "busy", 0), session("old", "ended", 9e6)), "new");
  assert.equal(next(on("a"), session("b", "busy", 0), session("a", "busy", 9e6)), "a");
  assert.equal(next(on("a"), session("b", "busy", 0), session("a", "idle", 20_000)), "a", "its last words can be read");
  assert.equal(next(on("a"), session("b", "busy", 0), session("a", "idle", 90_000)), "b");
  assert.equal(next(on("a"), session("b", "busy", 0), session("a", "idle", 9e6, { watch: true })), "a", "it takes the board's messages");
  assert.equal(next(on("gone"), session("b", "ended", 9e6)), "b");
  // Chosen by hand: only a session that came later takes its place, or any when it ended since.
  const hand = on("a", { over: ["claude:a", "claude:b"], live: true });
  assert.equal(next(hand, session("b", "busy", 0), session("a", "idle", 9e6)), "a");
  assert.equal(next(hand, session("c", "busy", 0), session("b", "busy", 0), session("a", "idle", 9e6)), "c");
  assert.equal(next(hand, session("b", "busy", 0), session("a", "ended", 9e6)), "b");
  assert.equal(next({ ...hand, live: false }, session("b", "busy", 0), session("a", "ended", 9e6)), "a");
});

test("the sidebar moves to an agent that starts, and says of which day old words are", async (t) => {
  sessions = [session("old", "ended", 9 * 86_400_000)];
  streams = { "claude:old": [say("1", "Nine days ago", ago(9 * 86_400_000))], "claude:new": [say("2", "I work now", ago(1000))] };
  const p = await panel(t);
  assert.equal(p.title(), "old");
  assert.match(p.feed().at(-1), /^Ended · \d+ \w+, \d\d:\d\d$/);
  sessions = [session("new", "busy", 0), ...sessions];
  await wait(5300); // the list is asked for each 5 s
  assert.equal(p.title(), "new");
  assert.deepEqual(p.feed(), ["I work now", "Works"]);
  assert.equal(asked.at(-1), "claude:new");
});

test("a message stands in the feed at once, and once: sending, sent, then where the agent took it", async (t) => {
  sessions = [session("a", "busy", 0, { watch: true })];
  const first = say("1", "I look at the page", ago(5000));
  streams = { "claude:a": [first] };
  const p = await panel(t);
  const sent = { key: "k1", text: "Two lines\nof words", nodes: [], at: Date.now(), queued: false };
  await p.draw({ pending: [sent] });
  assert.deepEqual(p.feed(), ["I look at the page", "Works", "You on the board · sending: Two lines\nof words"]);
  await p.draw({ pending: [{ ...sent, id: "t_000001" }] });
  assert.match(p.feed().at(-1), /· sent: Two lines/);
  // The board tells of it, also before its own send has the answer: never two of it.
  const c = task("t_000001", "Two lines\nof words", 0);
  for (const pending of [[sent], [{ ...sent, id: c.id }], []]) {
    await p.draw({ comments: [c], pending });
    assert.deepEqual(p.feed().slice(1), ["Works", "You on the board · sent: Two lines\nof words"]);
  }
  // `freym watch` printed it into the session: one line there, its own words here.
  streams["claude:a"] = [first, { id: "2", rev: 2, at: ago(0), kind: "you", board: true, text: "Two lines ⏎ of words · pin: x 1", ids: [c.id] }, say("3", "I take it", ago(0))];
  await wait(700);
  assert.deepEqual(p.feed(), ["I look at the page", "You on the board: Two lines\nof words", "I take it", "Works"]);
});

test("a message taken with `freym watch --next` stands at the time it was taken; a queued one says so; a failed one goes", async (t) => {
  sessions = [session("a", "busy", 0)];
  streams = { "claude:a": [say("1", "Before", ago(60_000)), say("2", "After", ago(10_000))] };
  const p = await panel(t);
  const mine = task("t_000001", "Make it red", 90_000, { acceptedAt: ago(30_000), lead: { session: "a" } });
  const others = task("t_000002", "For another agent", 90_000, { acceptedAt: ago(30_000), lead: { session: "b" } });
  const draft = task("t_000003", "Later", 90_000, { draft: true });
  const elsewhere = task("t_000004", "On another page", 90_000, { draft: true, page: "q" });
  await p.draw({ comments: [mine, others, draft, elsewhere] });
  assert.deepEqual(p.feed(), ["Before", "You on the board: Make it red", "After", "Works", "You on the board · not sent yet: Later", "You on the board · not sent yet: On another page"], "Send N is for the whole project");
  await p.draw({ comments: [], pending: [{ key: "k", text: "No network", nodes: [], at: Date.now(), queued: false }] });
  assert.equal(p.feed().length, 4);
  await p.draw({ pending: [] });
  assert.deepEqual(p.feed(), ["Before", "After", "Works"]);
});

test("tasks targeted at another provider stay isolated from external watch, and focusSession switches tabs immediately", async (t) => {
  sessions = [session("w", "busy", 0, { watch: true })];
  streams = {
    "claude:w": [say("1", "Claude working", ago(2000))],
    "managed:antigravity:a1": [say("2", "Antigravity ready", ago(500))],
  };
  const p = await panel(t);
  const agyTask = task("t_agy_1", "test for agy", 0, { targetProvider: "antigravity" });
  await p.draw({ comments: [agyTask], pending: [{ key: "k_agy", id: "t_agy_1", text: "test for agy", nodes: [], at: Date.now(), queued: false, targetProvider: "antigravity" }] });
  // Must NOT leak into Claude watch feed!
  assert.deepEqual(p.feed(), ["Claude working", "Works"]);

  // Focusing the newly dispatched Antigravity branch switches to it and shows its task immediately,
  // even before `/api/agents/sessions` includes the new session.
  await p.draw({ selectedProvider: "antigravity", focusSession: { id: "managed:antigravity:a1", seq: 1 } });
  await wait(80);
  sessions = [
    { id: "managed:antigravity:a1", title: "Antigravity", at: ago(0), state: "busy" },
    ...sessions,
  ];
  await wait(80);
  assert.equal(asked.at(-1), "managed:antigravity:a1");
  assert.ok(p.feed().some((line) => line.includes("Antigravity ready")));
});

test("an agent that waits: «in the terminal» only for a session of a terminal; a request with its buttons in the panel does not say it", async (t) => {
  const summary = "Command: npm install";
  sessions = [session("a", "waiting", 0, { id: "managed:codex:b1", managed: true, provider: "codex", waitingFor: summary })];
  streams = { "managed:codex:b1": [say("1", "I add a package", ago(1000))], "claude:t": [say("2", "I ask", ago(1000))] };
  const freym = await panel(t);
  const approvals = [{ id: "ap_1", sessionId: "managed:codex:b1", provider: "codex", tool: "Command", summary, allowSession: true, createdAt: ago(0) }];
  const providers = [{ id: "codex", label: "Codex", installed: true, auth: "signed_in" }];
  await freym.draw({ providers, selectedProvider: "codex", trusted: true, permissionMode: "ask", approvals });
  await wait(100);
  assert.equal(freym.host.querySelector(".bd-ag-state").textContent, `Waits for you · ${summary}`);
  assert.deepEqual([...freym.host.querySelectorAll(".bd-ag-card.approval button")].map((b) => b.textContent), ["Allow", "Always for session", "Deny"]);

  sessions = [session("t", "waiting", 0, { watch: true, waitingFor: "dialog open" })];
  const terminal = await panel(t);
  assert.equal(terminal.host.querySelector(".bd-ag-state").textContent, "Waits for you in the terminal · dialog open");
});

test("stabilizeTabOrder keeps tab positions fixed when sessions reorder by activity and promotes placeholders in place", () => {
  const { stabilizeTabOrder } = ui;
  const r1 = stabilizeTabOrder([], [{ key: "managed:codex:c1" }, { key: "managed:antigravity:a1" }]);
  assert.deepEqual(r1.order, ["managed:codex:c1", "managed:antigravity:a1"]);

  // Antigravity becomes newer in `/api/agents/sessions`: tab order must NOT swap!
  const r2 = stabilizeTabOrder(r1.order, [{ key: "managed:antigravity:a1" }, { key: "managed:codex:c1" }]);
  assert.deepEqual(r2.order, ["managed:codex:c1", "managed:antigravity:a1"]);

  // New Claude placeholder appends at the end, then promotes in place when its real session starts.
  const r3 = stabilizeTabOrder(r2.order, [{ key: "managed:antigravity:a1" }, { key: "managed:codex:c1" }, { key: "new:claude" }]);
  assert.deepEqual(r3.order, ["managed:codex:c1", "managed:antigravity:a1", "new:claude"]);
  const r4 = stabilizeTabOrder(r3.order, [{ key: "managed:claude:cl1" }, { key: "managed:antigravity:a1" }, { key: "managed:codex:c1" }]);
  assert.deepEqual(r4.order, ["managed:codex:c1", "managed:antigravity:a1", "managed:claude:cl1"]);
});

test("a tab's mark (11B): green = ready, a spinner = work, grey = off; a limit or a crash is off, with its reason in words", () => {
  const limit = { why: "limit", text: "You've hit your 5-hour limit" };
  assert.deepEqual(ui.agentMark({ state: "idle" }), { mark: "busy", words: "Ready" });
  assert.deepEqual(ui.agentMark({ state: "idle", stopped: limit }), { mark: "idle", words: "Stopped by a limit: You've hit your 5-hour limit" });
  assert.deepEqual(ui.agentMark({ state: "ended", stopped: { why: "error", text: "" } }), { mark: "idle", words: "Stopped by an error" });
  assert.deepEqual(ui.agentMark({ state: "busy", stopped: limit }), { mark: "spin", words: "Working" }, "a new turn");
  assert.deepEqual(ui.agentMark({ state: "waiting" }), { mark: "waiting", words: "Waits for you" });
  assert.deepEqual(ui.agentMark({ state: "ended" }), { mark: "idle", words: "Off" });
  // The dots of the field, of a comment and of their lists.
  assert.equal(ui.agentDot({ ready: true }).cls, "busy");
  assert.equal(ui.agentDot({ ready: true, working: true }).cls, "busy working");
  assert.equal(ui.agentDot({ ready: true, stopped: limit }).cls, "idle");
  assert.deepEqual(ui.agentDot({ ready: false, stopped: limit }), { cls: "idle", words: "Off" });
});

test("the row of tabs (11B): the first says «Board», a stopped agent says why, «Agent settings» is an icon", async (t) => {
  const managed = (id, state, ms, more) => session(id, state, ms, { id: `managed:claude:${id}`, managed: true, provider: "claude", ...more });
  const providers = [{ id: "claude", label: "Claude Code", installed: true, auth: "signed_in" }];
  const shown = [];
  const connections = { screen: "chat", ready: providers, providers, show: (id) => shown.push(id) };
  sessions = [managed("b", "idle", 0, { role: "board", stopped: { why: "limit", text: "You've hit your 5-hour limit" } })];
  streams = { "managed:claude:b": [say("1", "I start", ago(1000))] };
  const p = await panel(t);
  await p.draw({ providers, connections, selectedProvider: "claude", trusted: true, permissionMode: "ask" });
  await wait(100);
  const tabs = () => [...p.host.querySelectorAll('[role="tab"]')].map((e) => [e.querySelector("span").textContent, e.getAttribute("aria-label"), e.querySelector(".bd-spin, .bd-ag-dot").className]);
  const manage = () => p.host.querySelector(".ac-manage");
  assert.deepEqual(tabs(), [["Board", "Board. Stopped by a limit: You've hit your 5-hour limit", "bd-ag-dot idle"]]);
  assert.match(p.host.querySelector('[role="tab"]').title, /Stopped by a limit: You've hit your 5-hour limit$/);
  assert.match(p.host.querySelector(".bd-ag-state").textContent, /^Stopped by a limit/);

  sessions = [...sessions, managed("t1", "idle", 0, { role: "task", title: "Pricing table", stopped: { why: "error", text: "Claude Code exited (code 1)" } }), managed("t2", "busy", 0, { role: "task", title: "Hero copy" })];
  await wait(5300); // the list is asked for each 5 s
  assert.deepEqual(new Set(tabs().map((x) => x.join(" | "))), new Set([
    "Board | Board. Stopped by a limit: You've hit your 5-hour limit | bd-ag-dot idle",
    "Pricing table | Pricing table. Stopped by an error: Claude Code exited (code 1) | bd-ag-dot idle",
    "Hero copy | Hero copy. Working | bd-spin",
  ]));
  assert.equal(manage().textContent, "");
  assert.equal(manage().getAttribute("aria-label"), "Agent settings");
  assert.ok(manage().querySelector("svg"));
  await act(async () => manage().click());
  assert.deepEqual(shown, [null], "the icon opens the choice of an agent");
});

test("switching agent sidebar tabs keeps every tab in its exact position without jumping to slot #1", async (t) => {
  const providers = [
    { id: "claude", label: "Claude Code", installed: true, auth: "signed_in" },
    { id: "codex", label: "Codex", installed: true, auth: "signed_in" },
  ];
  sessions = [
    session("b1", "idle", 1000, { id: "managed:claude:b1", managed: true, provider: "claude", role: "board" }),
    session("b2", "idle", 2000, { id: "managed:codex:b2", managed: true, provider: "codex", role: "board" }),
    session("w1", "idle", 3000, { id: "claude:w1", watch: true }),
    session("t1", "idle", 4000, { id: "managed:claude:task_1", managed: true, provider: "claude", role: "task", title: "Pricing table" }),
  ];
  streams = {
    "managed:claude:b1": [say("1", "Claude board", ago(1000))],
    "managed:codex:b2": [say("2", "Codex board", ago(2000))],
    "claude:w1": [say("3", "Terminal watch", ago(3000))],
    "managed:claude:task_1": [say("4", "Task thread", ago(4000))],
  };
  const p = await panel(t);
  let curProvider = "claude";
  let pendingProvider = null;
  const onSelectProvider = (next) => {
    curProvider = next;
    pendingProvider = next;
  };
  await p.draw({ providers, selectedProvider: curProvider, onSelectProvider, trusted: true, permissionMode: "ask" });
  await wait(120);

  const tabState = () =>
    [...p.host.querySelectorAll('[role="tab"]')].map((el) => ({
      label: el.querySelector("span").textContent,
      selected: el.getAttribute("aria-selected") === "true",
    }));

  const initialOrder = tabState().map((x) => x.label);
  assert.deepEqual(initialOrder, ["Board", "Board · Codex", "Watch", "Pricing table"]);

  // Click tab #2 (Board · Codex), tab #3 (Watch), tab #4 (Pricing table), and back to tab #1 (Board):
  // the order must NEVER change and no clicked tab may jump to index 0.
  for (const idx of [1, 2, 3, 0, 2, 1]) {
    pendingProvider = null;
    const btns = [...p.host.querySelectorAll('[role="tab"]')];
    await act(async () => btns[idx].click());
    if (pendingProvider !== null) await p.draw({ selectedProvider: curProvider });
    await wait(60);
    const now = tabState();
    assert.deepEqual(now.map((x) => x.label), initialOrder, `order stayed fixed after clicking tab ${idx}`);
    assert.equal(now[idx].selected, true, `tab ${idx} became active in place`);
  }
});
