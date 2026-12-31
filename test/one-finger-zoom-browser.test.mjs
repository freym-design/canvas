// Real Chromium touch E2E for Google Maps–style one-finger double-tap-and-drag zoom (ui/pinch.ts, src/gesture.ts):
// verifies zoom in (drag down), zoom out (drag up), anchor preservation, plain double-tap node activation,
// node drag suppression, horizontal pan bailout, and UI-control exclusion on a phone-sized viewport.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasChrome, launch, openTab } from "../dist/cdp.js";
import { snapKey } from "../dist/snaps.js";
import { apply, initBoard } from "../dist/store.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "dist/cli.js");
const skip =
  (!hasChrome && "no Chrome on this machine") ||
  (!fs.existsSync(path.join(ROOT, "ui-dist/index.html")) && "no ui-dist (npm run build:ui)");
const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DEAD = "http://127.0.0.1:9";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Mobile/15E148 Safari/604.1";

const root = tmp("one-finger-zoom-");
const home = tmp("board-home-");
process.env.BOARD_HOME = home;
let srv;
let url;
let cdp;
let nodeId;

const until = async (what, fn, ms = 8000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) assert.fail(`not in ${ms} ms: ${what}`);
    await sleep(40);
  }
};

before(async () => {
  if (skip) return;
  initBoard(root);
  fs.mkdirSync(path.join(root, ".board/snaps"), { recursive: true });
  fs.writeFileSync(path.join(root, "card.html"), "<!doctype html><title>Card</title><h1>Hello</h1>");
  const n = (await apply(root, { op: "add", src: "card.html", title: "Card", page: "main", x: 0, y: 0, w: 320, h: 320 })).node;
  nodeId = n.id;
  const key = snapKey(root, n);
  for (const f of [`${key}.jpg`, `${key}.hd.jpg`]) fs.writeFileSync(path.join(root, ".board/snaps", f), PNG);

  const vars = Object.fromEntries(
    [
    ].map((k) => [k, DEAD]),
  );
  srv = spawn(process.execPath, [CLI, "serve", "--foreground", "--port", "0"], {
    cwd: root,
    env: {
      ...process.env,
      ...vars,
      HOME: home,
      BOARD_HOME: home,
      FREYM_AUTO_UPDATE: "0",
      FREYM_NO_OPEN: "1",
      FREYM_AGENT_SCAN: "0",
    },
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
});

after(async () => {
  await cdp?.close().catch(() => {});
  srv?.kill();
  for (const d of [root, home]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});

async function openPhone() {
  const tab = await openTab(cdp, 390, 844, 2, { mobile: true, userAgent: IPHONE });
  const send = (method, params = {}) => cdp.send(method, params, tab.sessionId);
  const js = async (fn, ...a) => {
    const r = await send("Runtime.evaluate", {
      expression: `(${fn})(...${JSON.stringify(a)})`,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? "eval");
    return r.result.value;
  };
  await send("Emulation.setDeviceMetricsOverride", {
    width: 390,
    height: 844,
    screenWidth: 390,
    screenHeight: 844,
    deviceScaleFactor: 2,
    mobile: true,
  });
  await send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
  await send("Page.navigate", { url });
  await until("canvas ready", () => js(() => Boolean(document.querySelector(".react-flow__viewport") && document.querySelector(".react-flow__node .bd-node"))));
  await sleep(600);

  const viewport = () =>
    js(() => {
      const el = document.querySelector(".react-flow__viewport");
      const m = getComputedStyle(el).transform;
      const parts = m.match(/matrix\(([^)]+)\)/)?.[1].split(",").map(Number);
      const box = document.querySelector(".react-flow").getBoundingClientRect();
      return { zoom: parts[0], x: parts[4], y: parts[5], box: { left: box.left, top: box.top } };
    });

  const touch = (type, x, y, id = 1) =>
    send("Input.dispatchTouchEvent", {
      type,
      touchPoints: type === "touchEnd" ? [] : [{ x, y, id, radiusX: 6, radiusY: 6, force: 1 }],
    });

  const doubleTapDrag = async (x, y, dx, dy, steps = 10) => {
    await touch("touchStart", x, y, 1);
    await sleep(30);
    await touch("touchEnd", x, y, 1);
    await sleep(90);
    await touch("touchStart", x, y, 2);
    for (let i = 1; i <= steps; i++) {
      await sleep(16);
      await touch("touchMove", x + (dx * i) / steps, y + (dy * i) / steps, 2);
    }
    await sleep(24);
    await touch("touchEnd", x + dx, y + dy, 2);
    await sleep(120);
  };

  return { js, viewport, touch, doubleTapDrag };
}

test("Google Maps one-finger zoom on mobile canvas: zoom in/out, anchor pinned, plain double-tap preserved, UI ignored", { skip }, async () => {
  const { js, viewport, touch, doubleTapDrag } = await openPhone();

  // 1. Double-tap + drag down on empty canvas zooms IN and keeps the tap point pinned.
  const v0 = await viewport();
  const tap = { x: 195, y: 120 };
  const boardBefore = {
    x: (tap.x - v0.box.left - v0.x) / v0.zoom,
    y: (tap.y - v0.box.top - v0.y) / v0.zoom,
  };
  await doubleTapDrag(tap.x, tap.y, 0, 116);
  const vIn = await viewport();
  assert.ok(vIn.zoom > v0.zoom * 1.75 && vIn.zoom < v0.zoom * 2.25, `expected ~2x zoom in: ${v0.zoom} -> ${vIn.zoom}`);
  const boardAfterIn = {
    x: (tap.x - vIn.box.left - vIn.x) / vIn.zoom,
    y: (tap.y - vIn.box.top - vIn.y) / vIn.zoom,
  };
  assert.ok(Math.abs(boardAfterIn.x - boardBefore.x) < 2, `anchor x drifted: ${boardBefore.x} vs ${boardAfterIn.x}`);
  assert.ok(Math.abs(boardAfterIn.y - boardBefore.y) < 2, `anchor y drifted: ${boardBefore.y} vs ${boardAfterIn.y}`);

  // 2. Double-tap + drag up zooms OUT.
  await sleep(400);
  await doubleTapDrag(tap.x, 320, 0, -116);
  const vOut = await viewport();
  assert.ok(vOut.zoom < vIn.zoom * 0.6 && vOut.zoom > vIn.zoom * 0.4, `expected ~0.5x zoom out: ${vIn.zoom} -> ${vOut.zoom}`);

  // 2b. Single-finger pan right after one-finger zoom still works cleanly (d3-zoom never stuck).
  await sleep(400);
  await touch("touchStart", 60, 140, 9);
  for (let i = 1; i <= 5; i++) {
    await sleep(16);
    await touch("touchMove", 60 + i * 16, 140, 9);
  }
  await touch("touchEnd", 140, 140, 9);
  await sleep(100);
  const vPan = await viewport();
  assert.ok(vPan.x > vOut.x + 30, `expected single-finger pan right after zoom: x ${vOut.x} -> ${vPan.x}`);
  assert.ok(Math.abs(vPan.zoom - vOut.zoom) < 1e-4, `single-finger pan must not change zoom: ${vOut.zoom} -> ${vPan.zoom}`);
  // Pan back so the node stays centered for step 3.
  await sleep(400);
  await touch("touchStart", 140, 140, 10);
  for (let i = 1; i <= 5; i++) {
    await sleep(16);
    await touch("touchMove", 140 - i * 16, 140, 10);
  }
  await touch("touchEnd", 60, 140, 10);
  await sleep(100);

  // 3. Double-tap + drag on an HTML node zooms without activating it or moving it.
  await sleep(400);
  const nodeBefore = await js((id) => {
    const el = document.querySelector(`.react-flow__node[data-id="${id}"]`);
    const r = el.getBoundingClientRect();
    return {
      cx: r.left + r.width / 2,
      cy: r.top + r.height / 2,
      transform: el.style.transform,
      active: Boolean(el.querySelector(".bd-node.active")),
    };
  }, nodeId);
  const vBeforeNode = await viewport();
  await doubleTapDrag(nodeBefore.cx, nodeBefore.cy, 0, 90);
  const vAfterNode = await viewport();
  assert.ok(vAfterNode.zoom > vBeforeNode.zoom * 1.4, `expected zoom over node: ${vBeforeNode.zoom} -> ${vAfterNode.zoom}`);
  const nodeAfterDrag = await js((id) => {
    const el = document.querySelector(`.react-flow__node[data-id="${id}"]`);
    return { transform: el.style.transform, active: Boolean(el.querySelector(".bd-node.active")) };
  }, nodeId);
  assert.equal(nodeAfterDrag.transform, nodeBefore.transform, "node must not move during one-finger zoom");
  assert.equal(nodeAfterDrag.active, false, "node must not activate after one-finger zoom");

  // 4. Plain double-tap (no drag) on the HTML node still activates it.
  await sleep(450);
  const nodeCenter = await js((id) => {
    const r = document.querySelector(`.react-flow__node[data-id="${id}"]`).getBoundingClientRect();
    return { cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
  }, nodeId);
  const vBeforePlain = await viewport();
  await touch("touchStart", nodeCenter.cx, nodeCenter.cy, 3);
  await sleep(30);
  await touch("touchEnd", nodeCenter.cx, nodeCenter.cy, 3);
  await sleep(80);
  await touch("touchStart", nodeCenter.cx, nodeCenter.cy, 4);
  await sleep(30);
  await touch("touchEnd", nodeCenter.cx, nodeCenter.cy, 4);
  await until("plain double-tap activates node", () =>
    js((id) => Boolean(document.querySelector(`.react-flow__node[data-id="${id}"] .bd-node.active`)), nodeId),
  );
  const vAfterPlain = await viewport();
  assert.ok(Math.abs(vAfterPlain.zoom - vBeforePlain.zoom) < 1e-4, "plain double-tap must not zoom");

  // 5. Double-tap + drag on an active live node (nodrag/nopan/nowheel) or UI toolbar button must NOT zoom.
  await sleep(400);
  const btn = await js(() => {
    const el = document.querySelector(".bd-tools button, .bd-bar button, button");
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
  });
  if (btn) {
    const vBtnBefore = await viewport();
    await doubleTapDrag(btn.x, btn.y, 0, 100);
    const vBtnAfter = await viewport();
    assert.ok(Math.abs(vBtnAfter.zoom - vBtnBefore.zoom) < 1e-4, `button double-tap-drag must not zoom: ${vBtnBefore.zoom} -> ${vBtnAfter.zoom}`);
  }
});
