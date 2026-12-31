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
const root = path.join(tmp("links-"), "a-project-name-that-a-person-really-typed-for-the-spring-campaign");
const home = tmp("board-home-");
let srv, url, cdp, tab, target, second;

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
const press = async (words, modifiers = 0) => {
  const p = await until(`the link ${words}`, () => js((w) => {
    const r = [...document.querySelectorAll(".react-flow__node a")].find((a) => a.innerText.trim() === w)?.getBoundingClientRect();
    return r?.width ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
  }, words));
  await send("Input.dispatchMouseEvent", { type: "mouseMoved", ...p, modifiers });
  for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, ...p, button: "left", clickCount: 1, modifiers });
};
const onPage = (title) => until(`the page ${title}`, () => js((t) => document.querySelector(".bd-page.on .bd-page-title")?.innerText.trim() === t, title));
const open = async () => {
  await send("Page.navigate", { url: "about:blank" });
  await send("Page.navigate", { url: `${url}#page=main` });
  await until("the note", () => js(() => document.querySelectorAll(".react-flow__node a").length >= 6));
  await sleep(400); // the view comes to rest
  // A tab that would open: its address is kept, and no tab. (A link stops the event, so the listener stands beside React's.)
  await js(() => {
    window.tabs = [];
    document.getElementById("root").addEventListener("click", (e) => {
      const a = e.target.closest?.("a");
      if (a && !e.defaultPrevented) (window.tabs.push(a.href), e.preventDefault());
    });
  });
};
const tabs = () => js(() => window.tabs);

before(async () => {
  if (skip) return;
  process.env.BOARD_HOME = home;
  fs.mkdirSync(root);
  initBoard(root);
  await apply(root, { op: "page-add", title: "Pricing" });
  second = readBoard(root).pages.at(-1).id;
  target = (await apply(root, { op: "add", kind: "text", text: "The plan cards", page: second, x: 5000, y: 3000 })).node;
  const dead = {};
  srv = spawn(process.execPath, [path.join(ROOT, "dist/cli.js"), "serve", "--foreground", "--port", "0"], { cwd: root, env: { ...process.env, ...dead, HOME: home, BOARD_HOME: home, FREYM_AUTO_UPDATE: "0", FREYM_NO_OPEN: "1" }, stdio: "ignore" });
  url = await until("the server", async () => JSON.parse(fs.readFileSync(path.join(root, ".board/server.json"), "utf8")).url);
  const at = "http://board.localhost:4470/#page";
  const text = `[A node](${at}=${second}&node=${target.id})\n\n[Gone](${at}=${second}&node=n_ffffff)\n\n[A copy](https://pages.example/s/x#page=${second}&node=${target.id})\n\n[Another project](http://other.localhost:4470/#page=main)\n\n[A page](${new URL(url).origin.replace(/\d+$/, "4470")}/#page=${second})\n\n[Web](https://example.com/)`;
  await apply(root, { op: "add", kind: "text", style: "note", text, page: "main", x: 0, y: 0, w: 420, h: 340 });
  cdp = await launch();
  tab = await openTab(cdp, 1280, 860, 1);
});
after(async () => {
  await cdp?.close?.();
  srv?.kill();
  await sleep(200);
  for (const d of [path.dirname(root), home]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});

test("a link in a note goes to the node, or to the page, in the same window", { skip }, async () => {
  await open();
  await press("A node");
  await onPage("Pricing");
  await until("the node in the view", () => js((id) => {
    const r = document.querySelector(`.react-flow__node[data-id="${id}"]`)?.getBoundingClientRect();
    return Boolean(r && r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight);
  }, target.id));
  assert.deepEqual(await tabs(), []);
  await open();
  await press("A page");
  await onPage("Pricing");
  assert.deepEqual(await tabs(), []);
});

test("⌘, a node that is gone, a copy, another project and the web open a tab; this board stays", { skip }, async () => {
  await open();
  await press("A node", 4);
  for (const w of ["Gone", "A copy", "Another project", "Web"]) await press(w);
  await sleep(200);
  assert.equal((await tabs()).length, 5);
  await onPage("Main");
});

test("a long project name ends in «…» before the toolbar, also beside the agent's panel, with the Mac's buttons and with ↶", { skip }, async () => {
  await open();
  const left = () => js(() => document.querySelector('.bd-tool[data-tool="move"]').getBoundingClientRect().left);
  const was = await left();
  // a step to undo: the note is moved by a key
  const p = await js(() => {
    const r = document.querySelector(".react-flow__node").getBoundingClientRect();
    return { x: r.right - 6, y: r.bottom - 6 };
  });
  for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, ...p, button: "left", clickCount: 1 });
  for (const type of ["keyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 });
  await until("↶", () => js(() => Boolean(document.querySelector(".bd-undo-tool"))));
  assert.equal(await left(), was, "↶ stands after the tools: no tool moves");
  for (const [w, side, mac] of [[1280, 0, true], [1280, 420, true], [1000, 340, true], [1000, 0, false], [760, 0, false]]) {
    await send("Emulation.setDeviceMetricsOverride", { width: w, height: 760, deviceScaleFactor: 1, mobile: false });
    const m = await js((s, m) => {
      const r = document.documentElement;
      s ? r.style.setProperty("--side", `${s}px`) : r.style.removeProperty("--side");
      r.classList.toggle("agent-open", s > 0);
      r.classList.toggle("is-mac-app", m);
      const box = (q) => document.querySelector(q).getBoundingClientRect();
      const n = document.querySelector(".bd-chip-name");
      return { gap: box(".bd-toolbar").left - box(".bd-left .bd-chip").right, name: n.offsetWidth, cut: n.scrollWidth > n.clientWidth, h: box(".bd-left .bd-chip").height };
    }, side, mac);
    assert.ok(m.gap >= 6 && m.name >= 24 && m.cut && m.h === 36, `${w} ${side} ${mac}: ${JSON.stringify(m)}`);
  }
});
