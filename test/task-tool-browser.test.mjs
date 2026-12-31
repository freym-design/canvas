import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasChrome, launch, openTab } from "../dist/cdp.js";
import { apply, initBoard, readBoard } from "../dist/store.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const skip = (!hasChrome && "no Chrome on this machine") || (!fs.existsSync(path.join(ROOT, "ui-dist/index.html")) && "no ui-dist (npm run build:ui)");
const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DEAD = "http://127.0.0.1:9";
const root = tmp("task-tool-");
const home = tmp("board-home-");
let srv, url, cdp, tab;

const send = (method, params = {}) => cdp.send(method, params, tab.sessionId);
const js = async (fn, ...a) => {
  const r = await send("Runtime.evaluate", { expression: `(${fn})(...${JSON.stringify(a)})`, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? "eval");
  return r.result.value;
};
const until = async (what, fn, ms = 8_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) assert.fail(`not in ${ms} ms: ${what}`);
    await sleep(50);
  }
};
const MID = ".bd-root > .bd-task";
const SIDE = ".bd-ag .bd-task";
/** A press where the pointer would land: another thing over the button is a failure. */
const press = async (q) => {
  const p = await until(`${q} can be pressed`, () => js((q) => {
    const b = document.querySelector(q);
    const r = b?.getBoundingClientRect();
    const at = r?.width ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
    return at && b.contains(document.elementFromPoint(at.x, at.y)) ? at : null;
  }, q));
  for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, ...p, button: "left", clickCount: 1 });
};
const key = async (k) => {
  const code = `Key${k.toUpperCase()}`;
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: k, code, text: k });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code });
};
const tool = () => js(() => {
  const b = document.querySelector('.bd-toolbar [data-tool="agent"]');
  if (!b) return null;
  const dot = getComputedStyle(b, "::after");
  const colour = { "rgb(166, 166, 166)": "grey", "rgb(217, 119, 87)": "coral" };
  return [b.getAttribute("aria-label"), b.getAttribute("aria-pressed"), dot.content === "none" ? "no dot" : (colour[dot.backgroundColor] ?? dot.backgroundColor)];
});
const OPEN = ["Hide the task field (A)", "true", "grey"];
const CLOSED = ["Show the task field (A)", "false", "no dot"];
const DRAFT = ["Show the task field (A)", "false", "coral"];
/** The motion is over: the field is there or not, and the tool says the same. */
const state = async (want, there, why) => {
  await until(why, async () => (await js((q) => Boolean(document.querySelector(q)), MID)) === there && !(await js(() => document.querySelector('body > [aria-hidden="true"]'))));
  assert.deepEqual(await tool(), want, why);
};
const words = (q) => js((q) => document.querySelector(`${q} textarea`)?.value ?? null, q);
const type = async (q, text) => {
  await js((q) => document.querySelector(`${q} textarea`).focus(), q);
  await send("Input.insertText", { text });
};
/** The field's own buttons in its corner, and the room at the right of its words. */
const corner = (q) => js((q) => ({ buttons: [...document.querySelectorAll(`${q} .bd-task-min`)].map((b) => b.getAttribute("aria-label")), room: getComputedStyle(document.querySelector(`${q} textarea`)).paddingRight }), q);
const NAME = path.basename(root);
/** Loads the board. `kept`: what this browser remembers (null: all that it has now stays); `at`: the end of the address. */
const load = async (kept = {}, at = "#page=main") => {
  // From a page of the same address with no canvas on it: a canvas that still runs could write after the clear.
  await send("Page.navigate", { url: `${url}/api/board` });
  await until("a page with no canvas", () => js(() => location.pathname === "/api/board" && document.readyState === "complete"));
  if (kept) await js((v) => {
    localStorage.clear();
    for (const [k, x] of Object.entries(v)) localStorage.setItem(k, typeof x === "string" ? x : JSON.stringify(x));
  }, kept);
  await send("Page.navigate", { url: `${url}/${at}` });
  await until("the canvas", () => js(() => document.readyState === "complete" && Boolean(document.querySelector(".bd-toolbar .bd-tool"))));
  await until("the agents are known", () => js(() => window.askedAgents > 0));
  await sleep(400);
};
const NEW_KEY = `board:task-shown:${NAME}`, OLD_KEY = `board:task-min:${NAME}`;
/** The answers this browser remembers, and the old key. */
const answers = () => js((a, b) => [JSON.parse(localStorage.getItem(a)), localStorage.getItem(b)], NEW_KEY, OLD_KEY);
const there = (q) => js((q) => Boolean(document.querySelector(`${q} textarea`)), q);
const panel = async (open) => {
  await press(".bd-act.sidebar");
  await until(open ? "the panel is open" : "the panel is closed", async () => (await there(SIDE)) === open);
};
/** What a field holds: its words, its files, and if a drawing is in it. */
const holds = (q) => js((q) => {
  const f = document.querySelector(q);
  return f && [f.querySelector("textarea").value, f.querySelectorAll(".bd-task-pic").length, Boolean(f.querySelector(".bd-ink-btn.has"))];
}, q);
const paste = (q, ...names) => js((q, names) => {
  const data = new DataTransfer();
  for (const n of names) data.items.add(new File([n], n, { type: "text/plain" }));
  document.querySelector(`${q} textarea`).dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
}, q, names);
const draw = async (q) => {
  await press(`${q} .bd-ink-btn`);
  await sleep(150);
  for (const [type, x, y] of [["mousePressed", 380, 300], ["mouseMoved", 430, 330], ["mouseMoved", 480, 300], ["mouseReleased", 480, 300]])
    await send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: 1 });
  await press(`${q} .bd-ink-btn`);
};
const caret = () => js(() => {
  const e = document.activeElement;
  return e.tagName === "TEXTAREA" ? [e.closest(".bd-ag") ? "panel" : "bottom", e.value.slice(0, e.selectionStart)] : e.tagName;
});
const shot = async (name) => process.env.SHOTS && fs.writeFileSync(path.join(process.env.SHOTS, `${name}.png`), await tab.shot());
const AGENTS = `(() => {
  if (localStorage.getItem("test:app")) window.webkit = { messageHandlers: { freymNav: { postMessage() {} } } }; // freym's iPhone app
  const real = window.fetch.bind(window);
  window.askedAgents = 0;
  window.fetch = async (u, o) => {
    if (window.failSend && o?.method === "POST" && String(u?.url ?? u).includes("/api/comments")) {
      await window.failSend; // the answer waits for the test
      return new Response(JSON.stringify({ ok: false, error: "The send failed" }), { status: 500, headers: { "Content-Type": "application/json" } });
    }
    const tab = localStorage.getItem("freym.activeAgentTab"); // the last tab, a task's own chat: the panel opens on it
    if (tab && String(u?.url ?? u).includes("/api/agents/sessions")) return new Response(JSON.stringify({ ok: true, sessions: [{ id: tab, title: "Pricing table", role: "task", at: new Date().toISOString(), state: "idle" }] }), { headers: { "Content-Type": "application/json" } });
    if (tab && String(u?.url ?? u).includes("/api/agents/dispatch")) {
      window.toTab = JSON.parse(o.body);
      return new Response(JSON.stringify({ ok: true, sessionId: tab }), { headers: { "Content-Type": "application/json" } });
    }
    const r = await real(u, o);
    if (!String(u?.url ?? u).includes("/api/agents/providers")) return r;
    const j = await r.clone().json().catch(() => null);
    if (!Array.isArray(j?.providers)) return r;
    for (const p of j.providers) Object.assign(p, { installed: true, auth: "signed_in" });
    j.trusted = true;
    j.pending = { ...j.pending, approvals: window.approval ? [{ id: "a1", sessionId: "s1", provider: "claude", tool: "Bash", summary: "Run npm test", createdAt: "2026-12-31T08:00:00Z" }] : [] };
    window.askedAgents++;
    return new Response(JSON.stringify(j), { headers: { "Content-Type": "application/json" } });
  };
})();`;

before(async () => {
  if (skip) return;
  process.env.BOARD_HOME = home;
  initBoard(root);
  await apply(root, { op: "page-add", title: "Second" });
  if (!readBoard(root).pages.some((p) => p.role === "welcome")) await apply(root, { op: "page-add", title: "Welcome", role: "welcome" });
  const dead = {};
  srv = spawn(process.execPath, [path.join(ROOT, "dist/cli.js"), "serve", "--foreground", "--port", "0"], { cwd: root, env: { ...process.env, ...dead, HOME: home, BOARD_HOME: home, FREYM_AUTO_UPDATE: "0", FREYM_NO_OPEN: "1", FREYM_AGENT_SCAN: "0" }, stdio: "ignore" });
  url = await until("the server", async () => JSON.parse(fs.readFileSync(path.join(root, ".board/server.json"), "utf8")).url);
  cdp = await launch();
  tab = await openTab(cdp, 1280, 860, 1, { initScript: AGENTS });
});
after(async () => {
  await cdp?.close?.();
  srv?.kill();
  await sleep(200);
  for (const d of [root, home]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});

test("the tool is always there: a press, A and the field's line; grey = open, coral = words wait in a hidden field", { skip }, async () => {
  await load();
  assert.equal(await js(() => [...document.querySelectorAll(".bd-toolbar .bd-tool")].at(-1).dataset.tool), "agent", "the last tool");
  await state(OPEN, true, "open at the start");
  await press('[data-tool="agent"]');
  assert.deepEqual(await tool(), CLOSED, "the dot goes with the press, not after the motion");
  await state(CLOSED, false, "closed by the tool");
  await key("a");
  await state(OPEN, true, "opened by A");
  assert.equal(await js(() => document.activeElement.tagName), "TEXTAREA", "ready for the words");
  await key("a");
  await sleep(200);
  await state(OPEN, true, "A in the field is a letter");
  assert.equal(await words(MID), "a");
  await press('[aria-label="Minimize the task field"]');
  await state(DRAFT, false, "closed by its line, with a word in it");
  await press('[data-tool="agent"]');
  await state(OPEN, true, "opened by the tool");
  assert.equal(await words(MID), "a", "the word is still there");
  assert.equal(await js(() => document.querySelector(".bd-tool.on").dataset.tool), "move", "no other tool changed");
});

test("one field at a time: the panel takes the field with its words, files and drawing, and gives them back", { skip }, async () => {
  await load();
  assert.deepEqual([await there(MID), await there(SIDE)], [true, false], "the panel is closed: the field at the bottom");
  assert.deepEqual(await corner(MID), { buttons: ["Minimize the task field"], room: "36px" });
  await type(MID, "make it blue");
  await paste(MID, "a.txt", "b.txt");
  await draw(MID);
  await until("the field holds all three", async () => (await holds(MID)).join() === "make it blue,2,true");
  await shot("panel-closed");
  await panel(true);
  await state(CLOSED, false, "the panel is open: no field at the bottom, and no words wait");
  assert.deepEqual(await holds(SIDE), ["make it blue", 2, true]);
  assert.deepEqual(await corner(SIDE), { buttons: [], room: "10px" });
  await sleep(300);
  await shot("panel-open");
  await type(SIDE, ", please");
  await panel(false);
  await state(OPEN, true, "back at the bottom");
  assert.deepEqual(await holds(MID), ["make it blue, please", 2, true]);
  assert.deepEqual(await answers(), [null, null], "the person decided nothing: nothing is kept");
});

test("the person decides what stays: one answer with the panel open and one with it closed, also after a reload", { skip }, async () => {
  await load();
  await type(MID, "one");
  await panel(true);
  await press('[data-tool="agent"]');
  await state(OPEN, true, "both fields");
  assert.deepEqual([await words(MID), await words(SIDE)], ["", "one"], "the panel keeps its words");
  assert.deepEqual(await caret(), ["bottom", ""]);
  await send("Input.insertText", { text: "two" });
  await panel(false);
  assert.equal(await words(MID), "two\none", "one field again: the words of both, one time");
  await press('[data-tool="agent"]');
  await state(DRAFT, false, "no field with the panel closed");
  assert.deepEqual(await answers(), [{ open: true, closed: false }, null]);
  await panel(true);
  await state(OPEN, true, "both fields again: the panel has its own answer");
  await load(null);
  await until("both fields after a reload", async () => (await there(MID)) && (await there(SIDE)));
  await panel(false);
  await state(CLOSED, false, "and no field with the panel closed");
  await panel(true);
  await type(MID, "three");
  await press('[aria-label="Minimize the task field"]');
  assert.deepEqual([await words(SIDE), await tool()], ["three", CLOSED], "the line: the words are in the panel at once, nothing waits");
  assert.deepEqual(await caret(), ["panel", "three"], "and the caret");
  await state(CLOSED, false, "one field");
  assert.deepEqual(await answers(), [{ open: false, closed: false }, null]);
  await panel(false);
  await state(DRAFT, false, "the words wait in the hidden field");
});

test("the panel opens or closes during the motion: the answer is for the time of the press", { skip }, async () => {
  await load();
  await type(MID, "one");
  await press('[data-tool="agent"]');
  await press(".bd-act.sidebar");
  await until("the panel is open", () => there(SIDE));
  await state(CLOSED, false, "one field, in the panel");
  assert.equal(await words(SIDE), "one");
  assert.deepEqual((await answers())[0], { closed: false });
  await press('[data-tool="agent"]');
  await press(".bd-act.sidebar");
  await until("the panel is closed", async () => !(await there(SIDE)));
  await state(DRAFT, false, "put away with the panel closed");
  assert.deepEqual((await answers())[0], { closed: false, open: true });
});

test("the answer of an older freym: a field that was put away stays so with the panel closed; the rest is new", { skip }, async () => {
  await load({ [OLD_KEY]: true });
  await state(CLOSED, false, "put away");
  assert.deepEqual(await answers(), [{ closed: false }, null], "the old key is gone");
  await load(null);
  await state(CLOSED, false, "also the next time");
  await panel(true);
  await state(CLOSED, false, "one field, in the panel");
  for (const old of ["side", false]) {
    await load({ [OLD_KEY]: JSON.stringify(old) });
    await state(OPEN, true, `${old}: at the bottom`);
    assert.deepEqual(await answers(), [null, null]);
    await panel(true);
    await state(CLOSED, false, `${old}: in the panel`);
  }
});


test("the setup of the panel has no field: the one at the bottom stays, with the words", { skip }, async () => {
  await load();
  await panel(true);
  await type(SIDE, "one");
  await press(".ac-manage");
  await until("the setup", () => js(() => Boolean(document.querySelector(".ac-row"))));
  await state(OPEN, true, "the field is at the bottom");
  assert.equal(await words(MID), "one");
  await js(() => [...document.querySelectorAll(".ac-row button")][0].click());
  await until("the chat", () => there(SIDE));
  await state(CLOSED, false, "in the panel again");
  assert.equal(await words(SIDE), "one");
});

test("words that come later: a page's own draft, a send that fails after the panel closed, too many files", { skip }, async () => {
  const pages = readBoard(root).pages;
  const second = pages.find((p) => p.title === "Second").id;
  const go = async (id) => {
    await js((id) => (location.hash = `#page=${id}`), id);
    await sleep(300);
  };
  await load();
  await go(second);
  await type(MID, "for the second page");
  await go("main");
  assert.equal(await words(MID), "", "each page has its own draft");
  await panel(true);
  await type(SIDE, "one");
  await go(second);
  await until("the page's draft is in the panel too", async () => (await words(SIDE)) === "one\nfor the second page");
  assert.deepEqual(await tool(), CLOSED, "nothing waits in a hidden field");
  await go("main");
  await go(second);
  assert.equal(await words(SIDE), "one\nfor the second page", "one time");

  await js(() => { window.failSend = new Promise((ok) => (window.answerSend = ok)); });
  await press(`${SIDE} [aria-label="Send to the agent"]`);
  await until("it is sent", async () => (await words(SIDE)) === "");
  await panel(false);
  await js(() => window.answerSend());
  await until("the words are in the field that is there", async () => (await words(MID)) === "one\nfor the second page");

  await js(() => { window.failSend = null; });
  await paste(MID, "1", "2", "3", "4", "5");
  await panel(true);
  await press('[data-tool="agent"]');
  await state(OPEN, true, "both fields");
  await paste(MID, "6", "7", "8", "9", "10");
  await until("five in each", async () => (await holds(MID))[1] === 5 && (await holds(SIDE))[1] === 5);
  await panel(false);
  await until("eight, and the line says why", async () => (await holds(MID))[1] === 8 && (await js(() => document.body.innerText.includes("A task takes at most 8 files"))));
});

test("the panel opens on a task's own tab: the words go to that chat, the drawing that it cannot take stays", { skip }, async () => {
  await load({ "freym.activeAgentTab": "managed:claude:task_1" });
  await type(MID, "one");
  await draw(MID);
  await panel(true);
  await until("the tab's field has them", async () => (await js((q) => document.querySelector(`${q} textarea`)?.getAttribute("aria-label"), SIDE)) === "Message Claude Code" && (await holds(SIDE)).join() === "one,0,true");
  await press(`${SIDE} [aria-label^="Send"]`);
  await until("sent to the tab", () => js(() => window.toTab?.sessionId === "managed:claude:task_1" && window.toTab.text === "one"));
  assert.deepEqual(await holds(SIDE), ["", 0, true]);
});


test("a wide touch screen: the field in the panel has the panel's own edges", { skip }, async () => {
  await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 1, mobile: true });
  try {
    await load();
    assert.ok(await js(() => matchMedia("(pointer: coarse)").matches), "a finger");
    await panel(true);
    await sleep(400);
    const [field, side] = await js(() => [".bd-ag .bd-task", ".bd-ag"].map((q) => { const r = document.querySelector(q).getBoundingClientRect(); return [Math.round(r.left), Math.round(r.right)]; }));
    assert.ok(field[0] >= side[0] && field[0] - side[0] <= 1 && side[1] - field[1] <= 1, `the field ${field}, the panel ${side}`);
  } finally {
    await send("Emulation.setTouchEmulationEnabled", { enabled: false });
    await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });
  }
});


