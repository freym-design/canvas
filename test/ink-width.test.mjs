import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasChrome, launch, openTab } from "../dist/cdp.js";
import { inkPath, inkWidth } from "../dist/inkline.js";
import { apply, initBoard } from "../dist/store.js";
import { cleanStrokes } from "../dist/strokes.js";

const numbers = (d) => d.match(/-?[\d.]+/g).map(Number);
const loop = Array.from({ length: 60 }, (_, i) => [300 + Math.cos(i / 7) * 120, 200 + Math.sin(i / 7) * 80 + i, 0.5]);

test("the width: 4 px from 50 % up, evenly down to 2 px at 10 %, never less", () => {
  assert.deepEqual([0.02, 0.1, 0.25, 0.5, 1, 2, 4, 16].map(inkWidth), [2, 2, 2.75, 4, 4, 4, 4, 4]);
  assert.ok(Math.abs(inkWidth(0.3) - 3) < 1e-9);
});

test("the path: the same shape at each zoom it is drawn at, from the first point to the last; pressure changes nothing", () => {
  const a = numbers(inkPath(loop));
  for (const k of [0.1, 25]) {
    // The same hand movement at another zoom: every point k times further apart.
    const b = numbers(inkPath(loop.map(([x, y, p]) => [x * k, y * k, p])));
    assert.equal(b.length, a.length);
    a.forEach((n, i) => assert.ok(Math.abs(b[i] / k - n) < 0.06, `${n} is ${b[i] / k} at ${k}`));
  }
  assert.deepEqual(a.slice(0, 2), [420, 200]);
  assert.deepEqual(a.slice(-2), loop.at(-1).slice(0, 2).map((n) => Math.round(n * 100) / 100));
  assert.equal(inkPath(loop.map(([x, y], i) => [x, y, i / 60])), inkPath(loop));
  assert.doesNotMatch(inkPath(loop), /Z|NaN/, "a line, not a shape");
});

test("the path: one point, and points on one place, are a line of no length (its round ends draw a dot)", () => {
  assert.equal(inkPath([]), "");
  assert.equal(inkPath([[10, 20, 0.5]]), "M10 20L10 20");
  assert.equal(inkPath([[10, 20, 0.5], [10, 20, 0.5]]), "M10 20L10 20");
  assert.match(inkPath([[0, 0, 0.5], [40, 0, 0.5]]), /^M0 0Q.* 40 0$/);
});

test("a drawing on a node comes back where it was drawn, on a long page too", () => {
  const h = 21382;
  const pts = Array.from({ length: 40 }, (_, i) => [0.5 + i / 1440, (9000 + i * 0.3) / h, 0.5]);
  const [back] = cleanStrokes([{ points: pts }], "near");
  back.points.forEach(([, y], i) => assert.ok(Math.abs(y - pts[i][1]) * h < 0.02, "within 0.02 px of the page"));
});

// ---- in the canvas ----

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const skip = (!hasChrome && "no Chrome on this machine") || (!fs.existsSync(path.join(ROOT, "ui-dist/index.html")) && "no ui-dist (npm run build:ui)");
const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DEAD = "http://127.0.0.1:9";
const root = tmp("ink-width-");
const home = tmp("board-home-");
let srv, url, cdp, tab;

const send = (method, params = {}) => cdp.send(method, params, tab.sessionId);
const js = async (fn, ...a) => {
  const r = await send("Runtime.evaluate", { expression: `(${fn})(...${JSON.stringify(a)})`, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? "eval");
  return r.result.value;
};
const until = async (what, fn, ms = 10_000) => {
  for (const end = Date.now() + ms; ; await sleep(40)) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) assert.fail(`not in ${ms} ms: ${what}`);
  }
};
const mouse = (type, x, y) => send("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" ? "none" : "left", buttons: type === "mouseReleased" ? 0 : 1, clickCount: type === "mouseMoved" ? 0 : 1 });
const click = async (x, y) => {
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await mouse("mousePressed", x, y);
  await mouse("mouseReleased", x, y);
};
/** How many px of the line's colour stand over each other at (x, y): red less blue, the greys and white have none. */
const thick = async (x, y) => {
  const { data } = await send("Page.captureScreenshot", { format: "png", clip: { x: x - 10, y: y - 60, width: 20, height: 120, scale: 2 } });
  return js(async (b64) => {
    const bmp = await createImageBitmap(new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], { type: "image/png" }));
    const g = new OffscreenCanvas(bmp.width, bmp.height).getContext("2d");
    g.drawImage(bmp, 0, 0);
    const { data: px } = g.getImageData(0, 0, bmp.width, bmp.height);
    let sum = 0;
    for (let i = 0; i < px.length; i += 4) sum += Math.max(0, px[i] - px[i + 2]) / (0xd9 - 0x57);
    return Math.round((sum / bmp.width / (bmp.height / 120)) * 10) / 10;
  }, data);
};
const zoom = () => js(() => new DOMMatrix(getComputedStyle(document.querySelector(".react-flow__viewport")).transform).a);
const look = async (x, y, z) => {
  await js((h) => void (location.hash = h), `v=${Math.round(x)},${Math.round(y)},${z}`);
  await until(`the view at ${z}`, async () => Math.abs((await zoom()) - z) < 1e-6);
  await sleep(400);
};

before(async () => {
  if (skip) return;
  initBoard(root);
  fs.writeFileSync(path.join(root, "p.html"), "<!doctype html><title>p</title><style>html{background:#fff}</style>");
  await apply(root, { op: "add", src: "p.html", title: "P", page: "main", x: 0, y: 0, w: 1280, h: 820 });
  const vars = Object.fromEntries(
    [],
  );
  srv = spawn(process.execPath, [path.join(ROOT, "dist/cli.js"), "serve", "--foreground", "--port", "0"], {
    cwd: root,
    env: { ...process.env, ...vars, HOME: home, BOARD_HOME: home, FREYM_AUTO_UPDATE: "0", FREYM_NO_OPEN: "1", FREYM_AGENT_SCAN: "0" },
    stdio: "ignore",
  });
  url = await until("the server is up", () => {
    try {
      return JSON.parse(fs.readFileSync(path.join(root, ".board/server.json"), "utf8")).url;
    } catch {
      return null;
    }
  }, 15_000);
  cdp = await launch();
  tab = await openTab(cdp, 1400, 900);
});
after(async () => {
  await cdp?.close?.();
  if (srv && srv.exitCode === null) await new Promise((r) => (srv.once("exit", r), srv.kill()));
  for (const d of [root, home]) fs.rmSync(d, { recursive: true, force: true });
});

for (const [z, px] of [[0.1, 2], [1, 4], [8, 4]]) {
  test(`drawn at ${z * 100} %: ${px} px under the hand and saved; at another zoom its width there, with no new path`, { skip }, async () => {
    // The middle of the page at (900, 600); the line goes from (300, 300) to (600, 300).
    const v = { x: Math.round(900 - 640 * z), y: Math.round(600 - 410 * z) };
    await tab.go("about:blank", 5000);
    await tab.go(`${url}/#v=${v.x},${v.y},${z}`, 15_000);
    await until("the canvas", () => js(() => Boolean(document.querySelector(".react-flow__node") && document.querySelector(".bd-avatar"))), 15_000);
    await sleep(500);
    for (const type of ["rawKeyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, key: "c", code: "KeyC", windowsVirtualKeyCode: 67 });
    await sleep(150);
    await click(900, 600);
    const pen = await until("the pin's box", () => js(() => { const r = document.querySelector(".bd-thread .bd-ink-btn")?.getBoundingClientRect(); return r?.width ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null; }));
    await click(pen.x, pen.y);
    await until("the pen", () => js(() => Boolean(document.querySelector(".bd-draw.ink"))));
    await mouse("mousePressed", 300, 300);
    for (let x = 310; x <= 600; x += 10) await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y: 300, button: "left", buttons: 1 });
    await sleep(80);
    assert.equal(await thick(450, 300), px, "under the hand");
    await mouse("mouseReleased", 600, 300);
    const path = await until("the line is kept", () => js(() => document.querySelector(".bd-ink path")?.getAttribute("d")));
    await sleep(80);
    assert.equal(await thick(450, 300), px, "saved");
    const at = { x: (450 - v.x) / z, y: (300 - v.y) / z };
    for (const [to, want] of [[0.1, 2], [0.3, 3], [1, 4], [4, 4]]) {
      await look(450 - at.x * to, 300 - at.y * to, to);
      if ((300 / z) * to > 40) assert.equal(await thick(450, 300), want, `seen at ${to * 100} %`);
      assert.equal(await js(() => document.querySelector(".bd-ink path").getAttribute("d")), path, "the same path");
    }
  });
}
