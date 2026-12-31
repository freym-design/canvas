// Files dropped on the canvas window: the place of the drop says who gets them, the agent's sidebar, the
// field in the middle or the canvas. Chrome's own drag events with files from the disk, so its hit test runs too: the
// sidebar lay over the overlay that took the drop. The built canvas (npm run build:ui), a temp project, a temp
// BOARD_HOME, port 0. SHOTS=<dir> keeps pictures.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { trustProject } from "../dist/agent-trust.js";
import { hasChrome, launch, openTab } from "../dist/cdp.js";
import { apply, initBoard, readBoard } from "../dist/store.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "dist/cli.js");
const skip = (!hasChrome && "no Chrome on this machine") || (!fs.existsSync(path.join(ROOT, "ui-dist/index.html")) && "no ui-dist (npm run build:ui)");
const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DEAD = "http://127.0.0.1:9";
const root = tmp("drop-");
const home = tmp("board-home-");
const disk = tmp("drop-files-");
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const make = (name, bytes) => {
  fs.writeFileSync(path.join(disk, name), bytes);
  return path.join(disk, name);
};
const shotPng = make("Screenshot 1.png", PNG);
const pdf = make("Бриф Q3 (final).pdf", "%PDF-1.7\nbrief");
const words = make("notes.txt", "make the header smaller\n");
const clip = make("clip.mp4", Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom\x00\x00\x02\x00isommp42"), Buffer.alloc(5000)]));
fs.mkdirSync(path.join(disk, "folder"));
let srv, url, cdp, tab;

const send = (method, params = {}) => cdp.send(method, params, tab.sessionId);
const js = async (fn, ...a) => {
  const r = await send("Runtime.evaluate", { expression: `(${fn})(...${JSON.stringify(a)})`, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? "eval");
  return r.result.value;
};
const until = async (what, fn, ms = 15_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) assert.fail(`not in ${ms} ms: ${what}`);
    await sleep(50);
  }
};
const middle = (sel) =>
  js((s) => {
    const r = document.querySelector(s).getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  }, sel);
const drag = (type, at, files) => send("Input.dispatchDragEvent", { type, ...at, data: { items: [], files, dragOperationsMask: 1 } });
const zone = () => js(() => document.querySelector(".bd-drop-zone")?.className.replace("bd-drop-zone ", "") ?? null);
const drop = async (at, files, over, name) => {
  await drag("dragEnter", at, files);
  await drag("dragOver", at, files);
  await until(`the ${over} says that it takes the drop`, async () => (await zone()) === over);
  if (name) await shot(name);
  await drag("dragOver", at, files);
  await drag("drop", at, files);
  await until("the overlay is gone", () => js(() => !document.querySelector(".bd-drop")));
};
/** What a field holds: a picture, or a file's name. */
const held = (field) => js((s) => [...document.querySelectorAll(`${s} .bd-task-pics:not(.sent) .bd-task-pic`)].map((e) => e.querySelector(".bd-file b")?.textContent ?? "(picture)"), field);
const tasks = () => fetch(`${url}/api/comments`).then((r) => r.json()).then((r) => (r.comments ?? r).filter((c) => c.kind === "task"));
const enter = async () => {
  for (const type of ["rawKeyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
};
const shot = async (name) => {
  if (!process.env.SHOTS) return;
  await sleep(200);
  const { data } = await send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(process.env.SHOTS, `${name}.png`), Buffer.from(data, "base64"));
};
const SIDE = ".bd-ag .bd-task";
const MID = ".bd-task:not(.bd-ag *)";

before(async () => {
  if (skip) return;
  initBoard(root);
  fs.writeFileSync(path.join(root, "a.html"), "<h1>A page</h1>");
  await apply(root, { op: "add", src: "a.html", title: "A page", page: "main", x: 0, y: 0, w: 1200, h: 900 });
  const vars = Object.fromEntries(
    [],
  );
  // A connected agent that does nothing: with none, Send asks to connect one as soon as the panel has the list of agents
  // (a race that a machine with no agent always lost).
  const agent = make("claude", `#!${process.execPath}\nif (process.argv[2] === "--version") console.log("2.1.0 (Claude Code)");\nelse if (process.argv[2] === "auth") console.log('{"loggedIn":true}');\nelse if (process.argv[2] === "agents") console.log("[]");\nelse setTimeout(() => {}, 60_000);\n`);
  fs.chmodSync(agent, 0o755);
  process.env.BOARD_HOME = home;
  trustProject(root);
  srv = spawn(process.execPath, [CLI, "serve", "--foreground", "--port", "0"], {
    cwd: root,
    env: { ...process.env, ...vars, FREYM_CLAUDE_BIN: agent, HOME: home, BOARD_HOME: home, FREYM_AUTO_UPDATE: "0", FREYM_NO_OPEN: "1", FREYM_AGENT_SCAN: "0" },
    stdio: "ignore",
  });
  url = await until("the server is up", () => {
    try {
      return JSON.parse(fs.readFileSync(path.join(root, ".board/server.json"), "utf8")).url;
    } catch {
      return null;
    }
  });
  cdp = await launch();
  tab = await openTab(cdp, 1400, 860);
  await send("Page.navigate", { url: `${url}/api/board` });
  await until("a page with no canvas", () => js(() => location.pathname === "/api/board" && document.readyState === "complete"));
  await js((name) => localStorage.setItem(`board:task-shown:${name}`, '{"open":true}'), path.basename(root));
  await send("Page.navigate", { url: `${url}/#agent` });
  await until("both fields are there", () => js((a, b) => !!document.querySelector(`${a} textarea`) && !!document.querySelector(`${b} textarea`), SIDE, MID));
});
after(async () => {
  await cdp?.close().catch(() => {});
  srv?.kill();
  for (const d of [root, home, disk]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});

test("a drop anywhere on the sidebar gives the files to the agent's field there; Send takes them to the agent", { skip }, async () => {
  const feed = await js(() => {
    const r = document.querySelector(".bd-ag").getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 3) };
  });
  await drop(feed, [shotPng, pdf, words, clip], "side", "drop-over-sidebar");
  await until("four files wait in the sidebar's field", async () => (await held(SIDE)).length === 4);
  assert.deepEqual(await held(SIDE), ["(picture)", "Бриф Q3 (final).pdf", "notes.txt", "clip.mp4"]);
  assert.deepEqual(await held(MID), []);
  assert.equal(readBoard(root).nodes.length, 1, "no node was made under the sidebar");
  assert.equal(await js((s) => document.activeElement === document.querySelector(`${s} textarea`), SIDE), true, "the words can be typed at once");
  await shot("dropped-in-sidebar");
  // macOS deletes a screenshot dragged from the corner of the screen: the field has its bytes already.
  fs.rmSync(shotPng);
  await send("Input.insertText", { text: "look at these" });
  await enter();
  const [t] = await until("the task is on the board", async () => ((await tasks()).length ? tasks() : null));
  assert.equal(t.text, "look at these");
  assert.equal(t.draft, undefined);
  assert.equal(t.pictures.length, 1);
  assert.deepEqual(t.files.map((f) => f.replace(/^f_[0-9a-f]{12}-/, "")), ["Бриф-Q3-final.pdf", "notes.txt", "clip.mp4"]);
  const dir = path.join(root, ".board/context", t.id);
  assert.deepEqual(fs.readFileSync(path.join(dir, t.pictures[0])), PNG);
  assert.equal(fs.readFileSync(path.join(dir, t.files[1]), "utf8"), "make the header smaller\n");
  assert.equal(fs.statSync(path.join(dir, t.files[2])).size, fs.statSync(clip).size);
  const line = spawnSync(process.execPath, [CLI, "comments"], { cwd: root, env: { ...process.env, BOARD_HOME: home }, encoding: "utf8" }).stdout;
  assert.match(line, /look at these · a picture from the user: \S+\.png · 3 files from the user: \S+Бриф-Q3-final\.pdf, \S+notes\.txt, \S+clip\.mp4/);
  assert.deepEqual(await held(SIDE), [], "the field is empty again");
  await until("the feed shows what was sent", () => js(() => document.querySelectorAll(".bd-ag .bd-task-pics.sent .bd-file").length === 3 && document.querySelectorAll(".bd-ag .bd-task-pics.sent img").length === 1));
  await shot("sent-in-feed");
});

test("the field in the middle takes a drop too; the canvas beside it makes a node, as before; a folder says why not", { skip }, async () => {
  await drop(await middle(MID), [pdf], "mid", "drop-over-middle");
  await until("it waits in the middle", async () => (await held(MID)).length === 1);
  assert.deepEqual([await held(MID), await held(SIDE)], [["Бриф Q3 (final).pdf"], []]);
  await shot("dropped-in-middle");
  await js((s) => document.querySelector(`${s} .bd-task-pic button`).click(), MID);
  await until("× takes it out", async () => (await held(MID)).length === 0);
  const png = make("hero.png", PNG);
  await drop({ x: 200, y: 300 }, [png], "canvas", "drop-over-canvas");
  await until("a picture on the canvas is a node", () => readBoard(root).nodes.length === 2);
  assert.deepEqual([await held(MID), await held(SIDE)], [[], []]);
  await drop(await middle(SIDE), [path.join(disk, "folder"), words], "side");
  await until("the folder says why, the file beside it is taken", async () => (await held(SIDE)).join() === "notes.txt" && (await js(() => document.body.textContent.includes("A folder cannot go to the agent"))));
  // Nine: eight stay.
  await drop(await middle(SIDE), Array.from({ length: 8 }, (_, i) => make(`n${i}.txt`, "x")), "side");
  await until("eight at most", async () => (await held(SIDE)).length === 8 && (await js(() => document.body.textContent.includes("A task takes at most 8 files"))));
  await shot("eight-files");
  assert.equal((await tasks()).length, 1, "nothing goes without Send");
});

test("a drag that ends elsewhere leaves no overlay; a closed sidebar leaves the canvas its whole width", { skip }, async () => {
  await drag("dragEnter", { x: 1200, y: 300 }, [pdf]);
  await drag("dragOver", { x: 1200, y: 300 }, [pdf]);
  await until("over the sidebar", async () => (await zone()) === "side");
  await drag("dragOver", { x: 200, y: 300 }, [pdf]);
  await until("then over the canvas", async () => (await zone()) === "canvas");
  // `dragCancel` gives the page no event at all: the overlay must not stay over the sidebar and the canvas.
  await drag("dragCancel", { x: 200, y: 300 }, [pdf]);
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 210, y: 310 });
  await until("gone", () => js(() => !document.querySelector(".bd-drop")));
  await js(() => document.querySelector('[aria-label="Hide agent sidebar"]').click());
  await until("the sidebar is closed", () => js(() => !document.querySelector(".bd-ag")));
  await until("what waited in it is in the middle", async () => (await held(MID)).length === 8);
  await drag("dragEnter", { x: 1200, y: 300 }, [pdf]);
  await drag("dragOver", { x: 1200, y: 300 }, [pdf]);
  await until("the canvas is there now", async () => (await zone()) === "canvas");
  await drag("dragCancel", { x: 1200, y: 300 }, [pdf]);
});
