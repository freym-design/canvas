import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasChrome, launch, openTab } from "../dist/cdp.js";
import { PARKED_MAX } from "../dist/livepages.js";
import { snapKey } from "../dist/snaps.js";
import { apply, initBoard } from "../dist/store.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "dist/cli.js");
const skip = (!hasChrome && "no Chrome on this machine") || (!fs.existsSync(path.join(ROOT, "ui-dist/index.html")) && "no ui-dist (npm run build:ui)");
const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DEAD = "http://127.0.0.1:9";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const root = tmp("used-pages-");
const home = tmp("board-home-");
process.env.BOARD_HOME = home; // never the real one
let srv;
let url;
let cdp;
let tab;
/** 12 icons, 4 in a row: all in view at the first fit. */
const icons = [];

const send = (method, params = {}) => cdp.send(method, params, tab.sessionId);
const js = async (fn, ...a) => {
  const r = await send("Runtime.evaluate", { expression: `(${fn})(...${JSON.stringify(a)})`, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? "eval");
  return r.result.value;
};
const until = async (what, fn, ms = 8000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) assert.fail(`not in ${ms} ms: ${what}`);
    await sleep(40);
  }
};
/** The nodes in the DOM: id → why it is live, and its box on screen. Fails when the canvas stopped. */
const look = async () => {
  const s = await js(() => ({
    up: !!document.querySelector(".react-flow"),
    nodes: [...document.querySelectorAll(".react-flow__node")].map((e) => {
      const r = e.getBoundingClientRect();
      return [e.dataset.id, { live: e.querySelector(".bd-node")?.dataset.live ?? null, x: r.x, y: r.y, w: r.width, h: r.height }];
    }),
  }));
  assert.ok(s.up, "the canvas runs (it did not stop with an error)");
  return new Map(s.nodes);
};
const wheel = async (steps, dy) => {
  for (let i = 0; i < steps; i++) {
    await send("Input.dispatchMouseEvent", { type: "mouseWheel", x: 640, y: 400, deltaX: 0, deltaY: dy });
    await sleep(16);
  }
};
const click = async (id, modifiers = 0) => {
  const n = (await look()).get(id);
  const at = { x: n.x + n.w / 2, y: n.y + n.h / 2, button: "left", clickCount: 1, modifiers };
  await send("Input.dispatchMouseEvent", { type: "mousePressed", ...at });
  await send("Input.dispatchMouseEvent", { type: "mouseReleased", ...at });
};
const inView = (n) => n && n.x < 1280 && n.x + n.w > 0 && n.y < 800 && n.y + n.h > 0;
const runs = (n) => Boolean(n) && n.live !== null && n.live !== "parked";

before(async () => {
  if (skip) return;
  initBoard(root);
  fs.mkdirSync(path.join(root, ".board/snaps"), { recursive: true });
  for (let i = 0; i < PARKED_MAX + 4; i++) {
    fs.writeFileSync(path.join(root, `icon-${i}.html`), `<!doctype html><title>Icon ${i}</title><h1>${i}</h1>`);
    const n = (await apply(root, { op: "add", src: `icon-${i}.html`, title: `Icon ${i}`, page: "main", x: (i % 4) * 600, y: Math.floor(i / 4) * 600, w: 540, h: 540 })).node;
    const key = snapKey(root, n);
    for (const f of [`${key}.jpg`, `${key}.hd.jpg`]) fs.writeFileSync(path.join(root, ".board/snaps", f), PNG);
    icons.push(n.id);
  }
  const vars = Object.fromEntries(
    [],
  );
  srv = spawn(process.execPath, [CLI, "serve", "--foreground", "--port", "0"], {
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
  });
  cdp = await launch();
  tab = await openTab(cdp, 1280, 800);
});
after(async () => {
  await cdp?.close().catch(() => {});
  srv?.kill();
  for (const d of [root, home]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});
/** A new tab state each time: no page used yet, the first fit of the view. */
beforeEach(async () => {
  if (skip) return;
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: "about:blank" });
  await send("Storage.clearDataForOrigin", { origin: url, storageTypes: "local_storage,session_storage" }).catch(() => {});
  await send("Page.navigate", { url });
  await until("the canvas shows the icons", () => js((n) => document.querySelectorAll(".react-flow__node .bd-node").length >= n, icons.length));
  await sleep(500);
});

/** Away until nothing is in view, a stop (the canvas notes what is off the screen), and back. */
async function awayAndBack(used) {
  await wheel(30, 160);
  await until("the icons are off the screen", async () => ![...(await look()).values()].some(inView));
  await sleep(600);
  await wheel(30, -160);
  await until("the icons are back", async () => {
    const n = await look();
    return used.every((id) => inView(n.get(id)));
  });
  await until("the used ones run once the view stands still", async () => {
    const n = await look();
    return used.every((id) => runs(n.get(id)));
  });
}

test("more used pages than the canvas keeps stopped leave the screen and come back: the canvas runs", { skip }, async () => {
  const used = icons.slice(0, PARKED_MAX + 1);
  for (const id of used) {
    await click(id);
    await until("the click selects it", async () => runs((await look()).get(id)));
  }
  await awayAndBack(used);
  await awayAndBack(used);
});

test("the same with many selected pages", { skip }, async () => {
  const used = icons.slice(0, PARKED_MAX + 2);
  await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Meta", code: "MetaLeft", windowsVirtualKeyCode: 91, modifiers: 4 });
  for (const id of used) await click(id, 4);
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Meta", code: "MetaLeft", windowsVirtualKeyCode: 91 });
  assert.equal(await js(() => document.querySelectorAll(".react-flow__node.selected").length), used.length);
  await awayAndBack(used);
});

test("a wider canvas brings a page into view with no move: it runs when it is used", { skip }, async () => {
  const last = icons[3]; // the right end of the first row
  const x = (await look()).get(last).x;
  await send("Emulation.setDeviceMetricsOverride", { width: Math.floor(x) - 20, height: 800, deviceScaleFactor: 1, mobile: false });
  await sleep(300);
  await wheel(1, 4); // a small move: the canvas notes what is off the screen
  await sleep(600);
  await send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await until("the page is drawn", async () => (await look()).has(last));
  await sleep(500);
  await click(last);
  await until("it runs", async () => runs((await look()).get(last)), 3000);
  await sleep(500);
  assert.ok(runs((await look()).get(last)), "and goes on");
});
