import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasChrome, launch, openTab } from "../dist/cdp.js";
import { apply, initBoard, readBoard } from "../dist/store.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "dist/cli.js");
const skip = (!hasChrome && "no Chrome on this machine") || (!fs.existsSync(path.join(ROOT, "ui-dist/index.html")) && "no ui-dist (npm run build:ui)");
const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DEAD = "http://127.0.0.1:9";

const root = tmp("unsaved-edits-");
const home = tmp("board-home-");
let srv;
let url;
let cdp;
let tab;
let net = "ok";
let ops = [];

const send = (method, params = {}) => cdp.send(method, params, tab.sessionId);
const js = async (fn, ...a) => {
  const r = await send("Runtime.evaluate", { expression: `(${fn})(...${JSON.stringify(a)})`, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? "eval");
  return r.result.value;
};
const until = async (what, fn, ms = 6000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) assert.fail(`not in ${ms} ms: ${what}`);
    await sleep(40);
  }
};
const mouse = (type, x, y, o = {}) => send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : (o.buttons ?? 1), clickCount: o.n ?? 1, modifiers: o.modifiers ?? 0 });
const click = async (x, y, n = 1, modifiers = 0) => {
  await mouse("mouseMoved", x, y, { buttons: 0 });
  if (modifiers) await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Meta", code: "MetaLeft", windowsVirtualKeyCode: 91, modifiers });
  for (let i = 1; i <= n; i++) {
    await mouse("mousePressed", x, y, { n: i, modifiers });
    await mouse("mouseReleased", x, y, { n: i, modifiers });
  }
  if (modifiers) await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Meta", code: "MetaLeft", windowsVirtualKeyCode: 91 });
};
const drag = async (x0, y0, x1, y1) => {
  await mouse("mouseMoved", x0, y0, { buttons: 0 });
  await mouse("mousePressed", x0, y0);
  for (let i = 1; i <= 6; i++) await mouse("mouseMoved", x0 + ((x1 - x0) * i) / 6, y0 + ((y1 - y0) * i) / 6);
  await mouse("mouseReleased", x1, y1);
};
const CODES = { ArrowRight: 39, Enter: 13, Backspace: 8, z: 90, p: 80, c: 67 };
const META = 4;
const key = async (k, modifiers = 0, code = CODES[k]) => {
  const p = { key: k, code: k.length === 1 ? `Key${k.toUpperCase()}` : k, windowsVirtualKeyCode: code, modifiers };
  await send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...p });
  await send("Input.dispatchKeyEvent", { type: "keyUp", ...p });
};
const type = (text) => send("Input.insertText", { text });
const boxOf = (id) =>
  js((i) => {
    const r = document.querySelector(`.react-flow__node[data-id="${i}"]`)?.getBoundingClientRect();
    return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
  }, id);
const at = (id) => js((i) => document.querySelector(`.react-flow__node[data-id="${i}"]`)?.style.transform ?? null, id);
const editor = (id) => js((i) => document.querySelector(`.react-flow__node[data-id="${i}"] textarea`)?.value ?? null, id);
const says = () => js(() => document.querySelector(".bd-image-note")?.textContent ?? "");
const node = (id) => readBoard(root).nodes.find((n) => n.id === id);
/** A write from elsewhere (an agent): the tab gets it as a board event. */
const agent = (op) => fetch(`${url}/api/ops`, { method: "POST", headers: { "Content-Type": "application/json", Origin: url }, body: JSON.stringify(op) }).then((r) => r.json());
const openNote = async (id) => {
  const b = await boxOf(id);
  await click(b.x, b.y, 2);
  await until("the editor is open", async () => (await editor(id)) !== null);
  await until("the editor has the focus", () => js(() => document.activeElement?.tagName === "TEXTAREA"));
};
/** Beside every node: the right side of the view, over the bottom line. */
const away = () => click(1300, 600);

const serve = (port) => {
  const vars = Object.fromEntries(
    [],
  );
  srv = spawn(process.execPath, [CLI, "serve", "--foreground", "--port", String(port)], {
    cwd: root,
    env: { ...process.env, ...vars, HOME: home, BOARD_HOME: home, FREYM_AUTO_UPDATE: "0", FREYM_NO_OPEN: "1", FREYM_AGENT_SCAN: "0" },
    stdio: "ignore",
  });
};

let a;
let b;
let title;
before(async () => {
  if (skip) return;
  initBoard(root);
  // A note by its words, 400 wide: three in one column at 100 %.
  a = (await apply(root, { op: "add", kind: "text", style: "note", text: "Note A", page: "main", x: 0, y: 0, w: 400 })).node.id;
  b = (await apply(root, { op: "add", kind: "text", style: "note", text: "Note B", page: "main", x: 0, y: 200, w: 400 })).node.id;
  title = (await apply(root, { op: "add", kind: "text", text: "A title", page: "main", x: 0, y: 400 })).node.id;
  serve(0);
  url = await until(
    "the server is up",
    () => {
      try {
        return JSON.parse(fs.readFileSync(path.join(root, ".board/server.json"), "utf8")).url;
      } catch {
        return null;
      }
    },
    15_000,
  );
  cdp = await launch();
  tab = await openTab(cdp, 1400, 900);
  cdp.on((e) => {
    if (e.sessionId !== tab.sessionId || e.method !== "Fetch.requestPaused") return;
    const { requestId, request } = e.params;
    if (request.method === "POST") ops.push(JSON.parse(request.postData ?? "{}"));
    const how = request.method === "POST" ? net : "ok";
    const answer =
      how === "fail"
        ? ["Fetch.failRequest", { requestId, errorReason: "ConnectionRefused" }]
        : how === "refuse" || (how === "keep" && ops.at(-1)?.op === "rm")
          ? ["Fetch.fulfillRequest", { requestId, responseCode: 400, responseHeaders: [{ name: "Content-Type", value: "application/json" }], body: Buffer.from('{"ok":false,"error":"refused by the test"}').toString("base64") }]
          : how === "lie"
            ? ["Fetch.fulfillRequest", { requestId, responseCode: 200, responseHeaders: [{ name: "Content-Type", value: "application/json" }], body: Buffer.from('{"ok":true}').toString("base64") }]
            : ["Fetch.continueRequest", { requestId }];
    setTimeout(() => send(...answer).catch(() => {}), how === "slow" ? 1500 : how === "late" ? 150 : 0);
  });
  await send("Fetch.enable", { patterns: [{ urlPattern: "*/api/ops" }] });
});
after(async () => {
  await cdp?.close().catch(() => {});
  srv?.kill();
  for (const d of [root, home]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});
// Each test: a fresh canvas, at 100 %, with the three texts as they were.
beforeEach(async () => {
  if (skip) return;
  net = "ok";
  for (const n of readBoard(root).nodes) if (![a, b, title].includes(n.id)) await agent({ op: "rm", id: n.id });
  await agent({ op: "set", id: a, text: "Note A", x: 0, y: 0 });
  await agent({ op: "set", id: b, text: "Note B", x: 0, y: 200 });
  await agent({ op: "set", id: title, text: "A title", x: 0, y: 400 });
  for (const p of readBoard(root).pages) if (p.id !== "main") await agent({ op: "page-rm", id: p.id, nodes: true });
  await agent({ op: "page-set", id: "main", title: "Main" });
  await tab.go("about:blank", 5000);
  await tab.go(`${url}/#v=300,100,1`, 15_000);
  await until("the canvas is up", async () => (await js(() => document.querySelectorAll(".react-flow__node").length)) === 3);
  await sleep(400); // the view of the link, the first measures
  ops = [];
});

test("words that the board did not take stay in their editor, with the reason", { skip }, async () => {
  for (const how of ["fail", "refuse"]) {
    await openNote(a);
    net = how;
    await type(" and five minutes of typing");
    const words = await editor(a);
    assert.match(words, /five minutes/);
    await away();
    await until("the reason shows", async () => /^Not saved: /.test(await says()));
    await until("the words are still there", async () => (await editor(a)) === words);
    assert.equal(node(a).text, "Note A");
    assert.equal(await js(() => document.activeElement?.tagName === "TEXTAREA"), false, "the editor does not take the focus back");
    // The board answers again: a click in the editor and out of it sends the words.
    net = "ok";
    const p = await boxOf(a);
    await click(p.x, p.y);
    await away();
    await until("the words are on the board", () => node(a).text === words.trim());
    await until("the editor is closed", async () => (await editor(a)) === null);
    await agent({ op: "set", id: a, text: "Note A" });
    await sleep(200);
  }
});

test("two editors that cannot save do not open and close for ever", { skip }, async () => {
  net = "fail";
  await openNote(a);
  await type(" one");
  await openNote(b);
  await type(" two");
  await away();
  await until("both are open with their words", async () => /one/.test((await editor(a)) ?? "") && /two/.test((await editor(b)) ?? ""));
  const sent = ops.length;
  await sleep(1000);
  assert.equal(ops.length, sent, "nothing more is sent");
  assert.equal(sent, 2);
});

test("words typed in a note are saved when a pan takes it out of view", { skip }, async () => {
  await openNote(a);
  await type(" typed, then a pan");
  const words = await editor(a);
  const pan = (dy) => send("Input.dispatchMouseEvent", { type: "mouseWheel", x: 1200, y: 500, deltaX: 0, deltaY: dy });
  for (let i = 0; i < 12; i++) await pan(300);
  await until("the note is off the canvas", async () => (await boxOf(a)) === null);
  await until("the words are on the board", () => node(a).text === words.trim());

  // The same with no answer: the words are in the editor when the note is on screen again.
  for (let i = 0; i < 12; i++) await pan(-300);
  await until("the note is back", async () => (await boxOf(b)) !== null);
  await openNote(b);
  await type(" with no server");
  net = "fail";
  for (let i = 0; i < 12; i++) await pan(300);
  await until("the reason shows", async () => /^Not saved: /.test(await says()));
  for (let i = 0; i < 12; i++) await pan(-300);
  await until("the words are back", async () => /with no server/.test((await editor(b)) ?? ""));
  assert.equal(node(b).text, "Note B");
});

test("an editor that is only open does not put the old words back over the agent's new ones", { skip }, async () => {
  await openNote(a);
  await agent({ op: "set", id: a, text: "The agent's new words" });
  await sleep(300);
  await away();
  await until("the editor is closed", async () => (await editor(a)) === null);
  await sleep(300);
  assert.equal(node(a).text, "The agent's new words");
  assert.deepEqual(ops.filter((o) => o.text !== undefined), []);
});

test("a delete that the board did not take puts the nodes back, with the reason", { skip }, async () => {
  for (const how of ["refuse", "fail"]) {
    net = how;
    const p = await boxOf(b);
    await click(p.x, p.y);
    await key("Backspace");
    await until("the reason shows", async () => (await says()) === `Not deleted: ${how === "fail" ? "the board server did not answer" : "refused by the test"}`);
    await until("the node is on the canvas", async () => (await boxOf(b)) !== null);
    assert.ok(node(b));
    await away();
  }
});

test("a move that the board did not take goes back, with the reason", { skip }, async () => {
  net = "fail";
  const was = await at(title);
  const p = await boxOf(title);
  await drag(p.x, p.y, p.x + 200, p.y + 60);
  await until("the reason shows", async () => /^Not saved: /.test(await says()));
  await until("the title is where the board has it", async () => (await at(title)) === was);
});

test("arrow keys: a burst is one op and one ⌘Z step; ⌘Z with no answer keeps the step", { skip }, async () => {
  const p = await boxOf(title);
  await click(p.x, p.y);
  for (let i = 0; i < 4; i++) await key("ArrowRight");
  assert.equal(ops.length, 0, "nothing is sent while the keys go");
  await until("the move is on the board", () => node(title).x === 20);
  assert.equal(ops.length, 1);

  net = "fail";
  await key("z", META);
  await until("the reason shows", async () => /^Not undone: /.test(await says()));
  assert.equal(node(title).x, 20);
  net = "ok";
  await key("z", META);
  await until("the undo is on the board and on the canvas", async () => node(title).x === 0 && /translate\(0px/.test(await at(title)));

  // A move that still waits is saved first, so ⌘Z undoes that one.
  await click(p.x, p.y);
  await key("ArrowRight");
  await key("z", META);
  await until("the canvas and the board agree", async () => node(title).x === 0 && /translate\(0px/.test(await at(title)));
  assert.deepEqual(ops.slice(-2).map((o) => o.x), [5, 0]);
});

test("arrow keys: two nodes are one step; a tab that closes sends what waits", { skip }, async () => {
  const p = await boxOf(title);
  const q = await boxOf(b);
  await click(p.x, p.y);
  await click(q.x, q.y, 1, META);
  await until("both are selected", async () => (await js(() => document.querySelectorAll(".react-flow__node.selected").length)) === 2);
  await key("ArrowRight");
  await until("both moves are on the board", () => node(title).x === 5 && node(b).x === 5);
  await until("the canvas knows it", () => js(() => !document.querySelector(".bd-image-note")));
  await sleep(200);
  await key("z", META);
  await until("one undo takes both back", async () => node(title).x === 0 && node(b).x === 0 && /translate\(0px/.test(await at(b)));

  await key("ArrowRight");
  await tab.go("about:blank", 5000);
  await until("the last press is on the board", () => node(title).x === 5 && node(b).x === 5);
});

test("⌘Z held down undoes a step for each press", { skip }, async () => {
  // Each press compared with the canvas, which did not have the undo before it yet: its step was dropped with
  // «Not undone: it was changed since». With a slow answer the board's events come in between.
  for (const [how, presses] of [["ok", 2], ["late", 4]]) {
    net = "ok";
    for (let k = 1, x = 0; k <= presses; k++) {
      const p = await boxOf(title);
      await drag(p.x, p.y, p.x + 60, p.y);
      x = await until("the drag is saved", () => node(title).x > x && node(title).x);
      await sleep(300);
    }
    net = how;
    for (let k = 0; k < presses; k++) {
      await key("z", META);
      if (how === "late") await sleep(80);
    }
    await until(`${presses} drags are undone (${how})`, () => node(title).x === 0);
    assert.equal(await says(), "");
    await sleep(400);
  }
  net = "ok";
  // the board changed by another hand in between: that is still not undone
  const p = await boxOf(title);
  await drag(p.x, p.y, p.x + 60, p.y);
  await until("the drag is saved", () => node(title).x > 0);
  await agent({ op: "set", id: title, x: 500, y: 300 });
  await sleep(500);
  await key("z", META);
  await until("the note", async () => /changed since/.test(await says()));
  assert.equal(node(title).x, 500);
});

/** A page with one setting (`size`, 40) and its settings node; `rect` = a part of that node on the screen. */
const settingsPanel = async () => {
  fs.writeFileSync(path.join(root, "s.html"), `<!doctype html><title>s</title><script type="application/freym-settings">{"params":{"size":{"label":"Size","type":"range","min":10,"max":100,"step":1,"default":40,"var":"--size"}}}</script><style>:root{--size:40}</style><p>x</p>`);
  const page = (await apply(root, { op: "add", src: "s.html", title: "S", page: "main", x: 500, y: 0, w: 300, h: 200 })).node.id;
  const panel = (await apply(root, { op: "add", kind: "settings", target: page, page: "main", x: 500, y: 300 })).node.id;
  const rect = (sel) => js((i, s) => { const r = document.querySelector(`.react-flow__node[data-id="${i}"] ${s}`)?.getBoundingClientRect(); return r && { x: r.x, y: r.y, w: r.width, h: r.height }; }, panel, sel);
  const track = await until("the panel shows its control", () => rect(".bd-s-track"));
  return { panel, rect, track };
};

test("a settings node deleted just after a value change: the value goes first", { skip }, async () => {
  const { panel, track } = await settingsPanel();
  const box = await js((i) => { const r = document.querySelector(`.react-flow__node[data-id="${i}"]`).getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width }; }, panel);
  await click(box.x + box.w / 2, box.y + 12);
  await sleep(300);
  ops = [];
  await click(track.x + track.w * 0.8, track.y + track.h / 2);
  await key("Backspace");
  await until("the panel is gone", () => !node(panel));
  await sleep(900); // longer than the wait of a value
  assert.equal(await says(), "", "no «Not saved»");
  assert.deepEqual(ops.map((o) => o.op), ["set", "rm"]);
  await key("z", META);
  await until("⌘Z brings it back with the value", () => node(panel)?.values?.size > 40);
  // the board refuses the delete: the panel is back, and the value that was picked just before is kept
  const was = node(panel).values.size;
  net = "keep";
  await click(box.x + box.w / 2, box.y + 12);
  await sleep(300);
  await click(track.x + track.w * 0.2, track.y + track.h / 2);
  await key("Backspace");
  await until("the reason shows", async () => (await says()) === "Not deleted: refused by the test");
  await sleep(900);
  assert.ok(node(panel).values.size < was, "the value is on the board");
  assert.ok(await js((i) => !!document.querySelector(`.react-flow__node[data-id="${i}"]`), panel), "the panel is on the canvas");
});

test("a settings value that goes back while the write before it is still on its way goes back on the board", { skip }, async () => {
  const { panel, rect, track } = await settingsPanel();
  const sent = () => ops.filter((o) => "values" in o).map((o) => o.values); // the panel also writes its height
  net = "slow";
  await click(track.x + track.w * 0.8, track.y + track.h / 2);
  await until("the first write is sent", () => sent().length === 1);
  assert.ok(sent()[0].size > 40);
  const reset = await until("the row's way back", () => rect(".bd-s-reset"));
  await click(reset.x + reset.w / 2, reset.y + reset.h / 2);
  await until("the way back is sent too", () => sent().length === 2);
  assert.equal(sent()[1], null);
  await sleep(1900);
  assert.equal(node(panel).values, undefined);
});

test("a drawing on a new pin stays when the page's state arrives", { skip }, async () => {
  // The state of a heavy page takes a moment: it went into the draft, and the drawing and the pen were gone.
  const late = (e) => {
    if (e.data?.freym !== "state" || e.late) return;
    e.stopImmediatePropagation();
    window.held = (window.held ?? 0) + 1;
    setTimeout(() => (window.dispatchEvent(Object.assign(new MessageEvent("message", { data: e.data, origin: e.origin, source: e.source }), { late: true })), window.held--), 1000);
  };
  const { identifier } = await send("Page.addScriptToEvaluateOnNewDocument", { source: `window.addEventListener("message",${late},true)` });
  fs.writeFileSync(path.join(root, "p.html"), "<!doctype html><title>p</title><h1>Page</h1><p>words</p>");
  const page = (await apply(root, { op: "add", src: "p.html", title: "P", page: "main", x: 500, y: 0, w: 400, h: 300 })).node.id;
  try {
    await tab.go("about:blank", 5000);
    await tab.go(`${url}/#v=300,100,1`, 15_000);
    await until("the page is live", () => js((i) => Boolean(document.querySelector(`.react-flow__node[data-id="${i}"] iframe`)), page));
    await sleep(1200); // its scripts have answered
    const c = await boxOf(page);
    await key("c");
    await sleep(200);
    await click(c.x, c.y);
    const pen = await until("the box of the new pin", () => js(() => { const r = document.querySelector(".bd-thread .bd-ink-btn")?.getBoundingClientRect(); return r && r.width ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null; }));
    await click(pen.x, pen.y);
    await drag(c.x - 150, c.y - 100, c.x - 60, c.y - 60);
    const state = () => js(() => [["on", "has"].filter((c) => document.querySelector(".bd-thread .bd-ink-btn")?.classList.contains(c)).join(" "), window.held ?? null]);
    assert.deepEqual(await state(), ["on has", 1], "a stroke, and the state is still on its way");
    await until("the state is here", async () => (await state())[1] === 0);
    await sleep(200);
    assert.deepEqual(await state(), ["on has", 0]);
  } finally {
    await send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
  }
});

test("a drawing that was not saved stays in the pen and is saved the next time", { skip }, async () => {
  await key("p");
  await until("the pen is on", () => js(() => Boolean(document.querySelector(".bd-draw.pen"))));
  await drag(900, 200, 1000, 300);
  await drag(1000, 200, 900, 300);
  net = "refuse";
  await key("Enter");
  await until("the reason shows", async () => /^The drawing was not saved: /.test(await says()));
  const pen = () => js(() => document.querySelectorAll(".bd-draw.pen path").length);
  await until("the pen is on again with both strokes", async () => (await pen()) === 2);
  // A second time in a row: the person is not held in the pen; the strokes show when it is used again.
  await key("Enter");
  await until("sent again", () => ops.length === 2);
  await sleep(200);
  assert.equal(await js(() => Boolean(document.querySelector(".bd-draw.pen"))), false);
  await key("p");
  await until("the strokes are in the pen", async () => (await pen()) === 2);
  net = "ok";
  await key("Enter");
  const sketch = await until("the drawing is on the board", () => readBoard(root).nodes.find((n) => n.kind === "sketch"));
  assert.equal(ops.length, 3);
  assert.equal(ops[2].strokes.length, 2, "both strokes");
  assert.ok(sketch.w >= 100);
});

test("a drawing of a page that was left before the answer is saved when that page opens again", { skip }, async () => {
  const other = (await agent({ op: "page-add", title: "Other" })).page.id;
  const open = (id) => js((i) => document.querySelector(`.bd-page[data-page="${i}"]`).click(), id);
  const drawings = () => readBoard(root).nodes.filter((n) => n.kind === "sketch");
  await until("the page is in the list", () => js((i) => Boolean(document.querySelector(`.bd-page[data-page="${i}"]`)), other));
  await key("p");
  await until("the pen is on", () => js(() => Boolean(document.querySelector(".bd-draw.pen"))));
  await drag(900, 200, 1000, 300);
  net = "fail";
  await open(other);
  await until("the reason shows", async () => /^The drawing was not saved: /.test(await says()));
  assert.equal(await js(() => document.querySelectorAll(".bd-draw.pen path").length), 0, "no strokes of the other page here");
  net = "ok";
  await open("main");
  await until("the drawing is on the board", () => drawings().length === 1);
  assert.equal(drawings()[0].page, "main");
});

for (const what of ["node", "page"]) {
  test(`a ${what}'s name that the board did not take stays in its field`, { skip }, async () => {
    fs.writeFileSync(path.join(root, "p.html"), "<!doctype html><title>p</title><p>p</p>");
    const html = (await apply(root, { op: "add", src: "p.html", title: "Old name", page: "main", x: 500, y: 100, w: 300, h: 200 })).node.id;
    const label = what === "node" ? `.react-flow__node[data-id="${html}"] .bd-title` : '.bd-page[data-page="main"]';
    const field = what === "node" ? ".bd-title-input" : ".bd-page-input";
    const read = () => (what === "node" ? node(html).title : readBoard(root).pages[0].title);
    const middle = (sel) =>
      js((q) => {
        const r = document.querySelector(q)?.getBoundingClientRect();
        return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
      }, sel);
    const value = () => js((q) => document.querySelector(q)?.value ?? null, field);
    const was = read();
    const p = await until("the name shows", () => middle(label));
    await click(p.x, p.y, 2);
    await until("the field is open", async () => (await value()) !== null);
    await type("New name");
    // Enter of an input method picks a word: the field stays open.
    await key("Enter", 0, 229);
    assert.equal(await value(), "New name");
    assert.equal(ops.length, 0);
    net = "fail";
    await key("Enter");
    await until("the reason shows", async () => /^Not saved: /.test(await says()));
    await until("the words are in the field", async () => (await value()) === "New name");
    assert.equal(read(), was);
    net = "ok";
    const f = await middle(field);
    await click(f.x, f.y);
    await key("Enter");
    await until("the name is on the board", () => read() === "New name");
    assert.equal(ops.length, 2);
  });
}

test("after the server was away the canvas shows what the board has", { skip }, async () => {
  net = "lie"; // the tab believes that the node is deleted
  const p = await boxOf(b);
  await click(p.x, p.y);
  await key("Backspace");
  await until("the node leaves the canvas", async () => (await boxOf(b)) === null);
  assert.ok(node(b));
  const port = new URL(url).port;
  const gone = new Promise((r) => srv.once("exit", r));
  srv.kill();
  await gone;
  serve(port);
  await until("the node is back", async () => (await boxOf(b)) !== null, 15_000);
});
