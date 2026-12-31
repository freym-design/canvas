// What a page's picture shows: a page can say
// that it is not ready yet, all tiles of a tall page show one moment, an entrance is at its end, and a page can ask for
// the motion a person sees. The real server makes the pictures; a temp project, a temp BOARD_HOME, port 0.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { hasChrome, launch, openTab } from "../dist/cdp.js";
import { wantsMotion } from "../dist/snapshot.js";
import { apply, initBoard } from "../dist/store.js";

const CLI = path.join(import.meta.dirname, "..", "dist", "cli.js");
const skip = !hasChrome && "no Chrome on this machine";
const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DEAD = "http://127.0.0.1:9";
const root = tmp("shot-ready-");
const home = tmp("board-home-");
const page = (attr, body) => `<!doctype html><html${attr}><head><style>html,body{margin:0;height:100%}</style></head><body>${body}</body></html>`;
const PAGES = {
  ready: [600, 400, page(' data-freym-ready="no"', `<script>document.body.style.background="#f00";setTimeout(()=>{document.body.style.background="#0f0";document.documentElement.dataset.freymReady="yes"},3000)</script>`)],
  inner: [600, 400, page("", `<iframe src="ready.html" style="border:0;width:600px;height:400px;display:block"></iframe>`)],
  tall: [1440, 16000, page("", `<script>let n=0;(function f(){n=(n+1)%200;document.body.style.background="rgb("+n+",120,"+(200-n)+")";requestAnimationFrame(f)})();setInterval(()=>n+=7,30)</script>`)],
  enter: [600, 400, page("", `<style>@keyframes in{from{opacity:0}to{opacity:1}}div{height:400px;background:#0f0;animation:in 20s linear both}</style><div></div>`)],
  calm: [600, 400, page("", `<style>body{background:#0f0}@media (prefers-reduced-motion:reduce){body{background:#f00}}</style>`)],
  full: [600, 400, page(' data-freym-motion="full"', `<style>body{background:#0f0}@media (prefers-reduced-motion:reduce){body{background:#f00}}</style>`)],
};
const ids = {};
let srv;
let info;
let cdp;
let tab;

/** The colour in the middle of a picture. */
const colour = async (file) => {
  const uri = `data:image/jpeg;base64,${fs.readFileSync(file).toString("base64")}`;
  const r = await cdp.send(
    "Runtime.evaluate",
    {
      expression: `(async()=>{const i=new Image();i.src=${JSON.stringify(uri)};await i.decode();const c=document.createElement("canvas");c.width=i.width;c.height=i.height;const x=c.getContext("2d");x.drawImage(i,0,0);return [...x.getImageData(i.width>>1,i.height>>1,1,1).data].slice(0,3)})()`,
      returnByValue: true,
      awaitPromise: true,
    },
    tab.sessionId,
  );
  return r.result.value;
};
const near = (a, b, most = 12) => a.every((v, i) => Math.abs(v - b[i]) <= most);
const until = async (what, fn, ms = 60_000) => {
  for (const end = Date.now() + ms; ; await sleep(100)) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) assert.fail(`not in ${ms} ms: ${what}`);
  }
};
/** The files of a node's picture: the small one, and its tiles when it is tall. */
const picture = (name) =>
  until(`the picture of ${name}`, async () => {
    const { snaps } = await fetch(`${info.url}/api/board`).then((r) => r.json());
    const key = /snap\/([0-9a-f]{20})/.exec(snaps[ids[name]] ?? "")?.[1];
    return key && path.join(root, ".board/snaps", key);
  });

before(async () => {
  if (skip) return;
  initBoard(root);
  let x = 0;
  for (const [name, [w, h, html]] of Object.entries(PAGES)) {
    fs.writeFileSync(path.join(root, `${name}.html`), html);
    ids[name] = (await apply(root, { op: "add", src: `${name}.html`, title: name, page: "main", x, y: 0, w, h })).node.id;
    x += w + 100;
  }
  const vars = Object.fromEntries(
    [],
  );
  srv = spawn(process.execPath, [CLI, "serve", "--foreground", "--port", "0"], {
    cwd: root,
    env: { ...process.env, ...vars, HOME: home, BOARD_HOME: home, FREYM_AUTO_UPDATE: "0", FREYM_NO_OPEN: "1", FREYM_AGENT_SCAN: "0" },
    stdio: "ignore",
  });
  info = await until("the server is up", () => {
    try {
      return JSON.parse(fs.readFileSync(path.join(root, ".board/server.json"), "utf8"));
    } catch {
      return null;
    }
  });
  cdp = await launch();
  tab = await openTab(cdp, 200, 200);
});
after(async () => {
  await cdp?.close().catch(() => {});
  srv?.kill();
  for (const d of [root, home]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});

test("data-freym-ready=\"no\": the picture waits until the page says that it is ready, also for a page inside it", { skip }, async () => {
  assert.ok(near(await colour(`${await picture("ready")}.jpg`), [0, 255, 0]), "green: the page as it is when ready");
  assert.ok(near(await colour(`${await picture("inner")}.jpg`), [0, 255, 0]), "the page inside too");
});

test("a tall page that never stops: all its tiles show one moment", { skip }, async () => {
  const key = await picture("tall");
  const tiles = fs.readdirSync(path.dirname(key)).filter((f) => f.startsWith(`${path.basename(key)}.t`) && f.endsWith(".jpg"));
  assert.ok(tiles.length >= 3, `tiles: ${tiles}`);
  const all = await Promise.all([`${key}.jpg`, ...tiles.map((t) => path.join(path.dirname(key), t))].map(colour));
  for (const c of all) assert.ok(near(c, all[0], 3), `one colour: ${JSON.stringify(all)}`);
});

test("an entrance is at its end in the picture; the full motion only for a page that asks for it", { skip }, async () => {
  assert.ok(near(await colour(`${await picture("enter")}.jpg`), [0, 255, 0]), "an entrance of 20 s");
  assert.ok(near(await colour(`${await picture("calm")}.jpg`), [255, 0, 0]), "the reduced form");
  assert.ok(near(await colour(`${await picture("full")}.jpg`), [0, 255, 0]), "the motion a person sees");
  const f = path.join(root, "motion.html");
  for (const [html, want] of [["<html lang=ru data-freym-motion=full>", true], ["<html\n data-freym-motion='full' >", true], ["<html data-freym-motion=\"off\">", false], ["<html><p data-freym-motion=\"full\">", false]]) {
    fs.writeFileSync(f, html);
    assert.equal(wantsMotion(f), want, html);
  }
  assert.equal(wantsMotion(path.join(root, "none.html")), false);
});
