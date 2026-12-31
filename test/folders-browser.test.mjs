// Real browser E2E test for dragging and dropping folders (including empty folders) and pages in the page list.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { hasChrome, launch, openTab } from "../dist/cdp.js";
import { apply, initBoard } from "../dist/store.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "dist/cli.js");
const skip = (!hasChrome && "no Chrome on this machine") || (!fs.existsSync(path.join(ROOT, "ui-dist/index.html")) && "no ui-dist (npm run build:ui)");
const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DEAD = "http://127.0.0.1:9";

const root = tmp("folders-dnd-");
const home = tmp("board-home-");
let srv;
let url;
let cdp;
let tab;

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
const mouse = (type, x, y, o = {}) =>
  send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mouseReleased" ? 0 : (o.buttons ?? 1), clickCount: 1 });
const drag = async (x0, y0, x1, y1) => {
  await mouse("mouseMoved", x0, y0, { buttons: 0 });
  await mouse("mousePressed", x0, y0);
  for (let i = 1; i <= 8; i++) {
    await mouse("mouseMoved", x0 + ((x1 - x0) * i) / 8, y0 + ((y1 - y0) * i) / 8);
    await sleep(16);
  }
  await mouse("mouseReleased", x1, y1);
};
const topOrder = () =>
  js(() => {
    const list = document.querySelector(".bd-pages-list");
    if (!list) return [];
    return Array.from(list.children)
      .map((el) => {
        if (el.dataset.folderWrap) return `folder:${el.dataset.folderWrap}`;
        if (el.dataset.page) return `page:${el.dataset.page}`;
        return null;
      })
      .filter(Boolean);
  });
const rectOf = (sel) =>
  js((s) => {
    const r = document.querySelector(s)?.getBoundingClientRect();
    return r ? { x: r.x, y: r.y, w: r.width, h: r.height } : null;
  }, sel);

const isOpen = (id) => js((i) => document.querySelector(`[data-folder="${i}"]`)?.getAttribute("aria-expanded") === "true", id);
/** The pages under an open folder; null while it is closed. */
const kidsOf = (id) =>
  js((i) => {
    const kids = document.querySelector(`.bd-folder-wrap[data-folder-wrap="${i}"] .bd-folder-kids`);
    return kids && Array.from(kids.querySelectorAll(".bd-page-sub")).map((el) => el.dataset.page);
  }, id);

let pAlpha;
let pBeta;
let fEmpty;
let fFull;
let pInside;

before(async () => {
  if (skip) return;
  initBoard(root);
  pAlpha = (await apply(root, { op: "page-add", title: "Alpha" })).page.id;
  pBeta = (await apply(root, { op: "page-add", title: "Beta" })).page.id;
  fFull = (await apply(root, { op: "folder-add", name: "Populated" })).folder.id;
  pInside = (await apply(root, { op: "page-add", title: "Inside", folder: fFull })).page.id;
  fEmpty = (await apply(root, { op: "folder-add", name: "Empty" })).folder.id;

  const vars = Object.fromEntries(
    [],
  );
  srv = spawn(process.execPath, [CLI, "serve", "--foreground", "--port", "0"], {
    cwd: root,
    env: { ...process.env, ...vars, HOME: home, BOARD_HOME: home, FREYM_AUTO_UPDATE: "0", FREYM_NO_OPEN: "1", FREYM_AGENT_SCAN: "0" },
    stdio: "ignore",
  });
  url = await until(
    "server is up",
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
  await tab.go(`${url}/`, 15_000);
  await until("page list rendered", async () => (await topOrder()).length === 5);
});

after(async () => {
  await cdp?.close().catch(() => {});
  srv?.kill();
  for (const d of [root, home]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});

test("drag and drop empty and populated folders in the pages list", { skip }, async () => {
  assert.deepEqual(await topOrder(), ["page:main", `page:${pAlpha}`, `page:${pBeta}`, `folder:${fFull}`, `folder:${fEmpty}`]);

  // 1. Drag empty folder to the very top (above Main).
  const emptyRect = await rectOf(`.bd-folder[data-folder="${fEmpty}"]`);
  const mainRect = await rectOf(`.bd-page[data-page="main"]`);
  assert.ok(emptyRect && mainRect);
  await drag(emptyRect.x + emptyRect.w / 2, emptyRect.y + emptyRect.h / 2, mainRect.x + mainRect.w / 2, mainRect.y + 3);
  await until("empty folder moved to top", async () => (await topOrder())[0] === `folder:${fEmpty}`);
  assert.deepEqual(await topOrder(), [`folder:${fEmpty}`, "page:main", `page:${pAlpha}`, `page:${pBeta}`, `folder:${fFull}`]);

  // 2. Reload page and verify the empty folder stays at the top.
  await tab.go("about:blank", 5000);
  await tab.go(`${url}/`, 15_000);
  await until("page list reloaded", async () => (await topOrder()).length === 5);
  assert.deepEqual(await topOrder(), [`folder:${fEmpty}`, "page:main", `page:${pAlpha}`, `page:${pBeta}`, `folder:${fFull}`]);

  // 3. Drag empty folder between Alpha and Beta (after Alpha).
  const emptyRect2 = await rectOf(`.bd-folder[data-folder="${fEmpty}"]`);
  const alphaRect = await rectOf(`.bd-page[data-page="${pAlpha}"]`);
  assert.ok(emptyRect2 && alphaRect);
  await drag(emptyRect2.x + emptyRect2.w / 2, emptyRect2.y + emptyRect2.h / 2, alphaRect.x + alphaRect.w / 2, alphaRect.y + alphaRect.h - 3);
  await until("empty folder moved after Alpha", async () => (await topOrder())[2] === `folder:${fEmpty}`);
  assert.deepEqual(await topOrder(), ["page:main", `page:${pAlpha}`, `folder:${fEmpty}`, `page:${pBeta}`, `folder:${fFull}`]);

  // 4. Drag populated folder before empty folder.
  const fullRect = await rectOf(`.bd-folder[data-folder="${fFull}"]`);
  const emptyWrap = await rectOf(`.bd-folder-wrap[data-folder-wrap="${fEmpty}"]`);
  assert.ok(fullRect && emptyWrap);
  await drag(fullRect.x + fullRect.w / 2, fullRect.y + fullRect.h / 2, emptyWrap.x + emptyWrap.w / 2, emptyWrap.y + 4);
  await until("populated folder moved before empty folder", async () => (await topOrder())[2] === `folder:${fFull}`);
  assert.deepEqual(await topOrder(), ["page:main", `page:${pAlpha}`, `folder:${fFull}`, `folder:${fEmpty}`, `page:${pBeta}`]);

  // 5. Drag Beta into Empty folder: Empty folder stays right where it is (index 3) and receives Beta.
  const betaRect = await rectOf(`.bd-page[data-page="${pBeta}"]`);
  const emptyHeader = await rectOf(`.bd-folder[data-folder="${fEmpty}"]`);
  assert.ok(betaRect && emptyHeader);
  await drag(betaRect.x + betaRect.w / 2, betaRect.y + betaRect.h / 2, emptyHeader.x + emptyHeader.w / 2, emptyHeader.y + emptyHeader.h * 0.6);
  await until("Beta moved into empty folder", async () => (await topOrder()).length === 4);
  assert.deepEqual(await topOrder(), ["page:main", `page:${pAlpha}`, `folder:${fFull}`, `folder:${fEmpty}`]);
  assert.equal(await isOpen(fEmpty), false, "the drop does not open the folder");
  await js((id) => document.querySelector(`[data-folder="${id}"]`).click(), fEmpty);
  assert.deepEqual(await until("the folder is open", () => kidsOf(fEmpty)), [pBeta]);
  assert.ok(pInside);
});

test("a page moved into a folder leaves the folder as it is: closed stays closed, open stays open, also after a reload", { skip }, async () => {
  const folderOf = () => js(async () => Object.fromEntries((await (await fetch("/api/board")).json()).board.pages.map((p) => [p.id, p.folder ?? null])));
  const at = () => js(() => document.querySelector(".bd-page.on")?.dataset.page ?? null);
  const reload = async () => {
    await tab.go("about:blank", 5000);
    await tab.go(`${url}/`, 15_000);
    await until("the list is back", async () => (await topOrder()).length > 0);
    await sleep(300); // the effect that opens the folder of the open page runs after the first board
  };
  const drop = async (page, folder) => {
    const p = await rectOf(`.bd-page[data-page="${page}"]`);
    const f = await rectOf(`.bd-folder[data-folder="${folder}"]`);
    await drag(p.x + p.w / 2, p.y + p.h / 2, f.x + f.w / 2, f.y + f.h * 0.6);
    await until("the page is in the folder", async () => (await folderOf())[page] === folder);
    await sleep(300);
  };
  const add = async (op) => {
    const r = await apply(root, op);
    const id = (r.page ?? r.folder).id;
    await until("the list shows it", () => js((i) => !!document.querySelector(`[data-page="${i}"], [data-folder="${i}"]`), id));
    return id;
  };
  const closed = await add({ op: "folder-add", name: "Closed" });
  const menu = await add({ op: "folder-add", name: "By menu" });
  const other = await add({ op: "page-add", title: "Other" });
  const moved = await add({ op: "page-add", title: "Moved by menu" });
  const mine = await add({ op: "page-add", title: "Mine" });
  const last = await add({ op: "page-add", title: "Last" });

  // another page on a folder that was never opened
  await drop(other, closed);
  assert.equal(await isOpen(closed), false, "another page");

  // the page the user looks at: it stays open on the canvas, its folder stays closed
  await js((id) => document.querySelector(`[data-page="${id}"]`).click(), mine);
  await until("Mine is open", async () => (await at()) === mine);
  await drop(mine, closed);
  assert.equal(await isOpen(closed), false, "the open page");
  await reload();
  assert.equal(await isOpen(closed), false, "the open page, after a reload");

  // «Move to …» in the page's menu
  await js((id) => [...document.querySelectorAll(`[data-page="${id}"] .bd-page-tool`)].at(-1).click(), moved);
  await until("the menu", () => js(() => {
    const b = [...document.querySelectorAll("button")].find((x) => x.textContent.trim() === "Move to By menu");
    b?.click();
    return !!b;
  }));
  await until("moved by the menu", async () => (await folderOf())[moved] === menu);
  await sleep(300);
  assert.equal(await isOpen(menu), false, "the menu");

  // an open folder stays open
  assert.equal(await isOpen(fEmpty), true);
  await drop(last, fEmpty);
  assert.equal(await isOpen(fEmpty), true, "an open folder");
  await reload();
  assert.deepEqual([await isOpen(closed), await isOpen(menu), await isOpen(fEmpty)], [false, false, true], "after the last reload");

  // but going to a page of a closed folder still opens the folder, so its row shows
  await js((id) => document.querySelector(`[data-page="${id}"]`).click(), "main");
  await sleep(200);
  await js((id) => (location.hash = `#page=${id}`), other);
  await until("the folder of the page the user went to is open", () => isOpen(closed));
  assert.deepEqual((await kidsOf(closed)).sort(), [mine, other].sort());
});
