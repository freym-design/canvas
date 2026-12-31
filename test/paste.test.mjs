// A block copied into another page with the canvas Edit tool (⌘C ⌘V, or a drag onto another page):
// src/handpaste.ts. Every server test uses a temporary BOARD_HOME and port 0.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { initBoard, apply } from "../dist/store.js";
import { stampHtml, sourceTags } from "../dist/stamp.js";
import { stepEdit, moveStamp, EditError } from "../dist/handedit.js";
import { rebaseUrl, rebaseSrcset, rebaseCss, folderRel, cutBlock, clipBlock, pasteBlock, checkPlace } from "../dist/handpaste.js";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/cli.js");
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const stamps = (html) => [...html.matchAll(/<([a-zA-Z][\w-]*) data-freym-at="(\d+)"/g)].map((m) => [m[1], Number(m[2])]);

function project(files) {
  const root = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "board-paste-"))), "p");
  initBoard(root);
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
  return root;
}

const SHEET = `<!doctype html>
<html><head><style>.tile img { display: block }</style></head>
<body>
<main class="grid">
  <figure class="card" id="moon">
    <div class="tile"><img src="png/moon.png" srcset="png/moon.png 1x, png/moon@2x.png 2x" width="120" height="134" alt="Луна"></div>
    <figcaption style="background: url('png/paper.png')">Луна<script>console.log(1)</script></figcaption>
  </figure>
  <table><tr><td id="cell">a</td></tr></table>
  <svg viewBox="0 0 1 1"><path d="M0 0"/></svg>
</main>
</body>
</html>
`;
const HERO = `<!doctype html>
<html><head><title>Hero</title></head>
<body>
<header class="site-header" style="position: relative"><a href="#">client</a></header>
<main class="stage" style="position: relative; height: 820px">
  <h1 class="said">You talk.</h1>
  <p class="lead">It records <b>Zoom</b>.</p>
</main>
<div id="moon">a block with the same id</div>
</body>
</html>
`;

test("addresses: relative ones are rebased to the folder of the page they go into; others stay", () => {
  assert.equal(folderRel("/r/a/illustrations", "/r/a/hero"), "../illustrations");
  assert.equal(folderRel("/r/a/my pics", "/r/a"), "my%20pics");
  assert.equal(folderRel("/r/a", "/r/a"), "");
  const rel = "../illustrations";
  assert.equal(rebaseUrl("png/moon.png", rel), "../illustrations/png/moon.png");
  assert.equal(rebaseUrl("./png/a.png?v=2#x", rel), "../illustrations/png/a.png?v=2#x");
  assert.equal(rebaseUrl("../hero/x.png", rel), "../hero/x.png", "correct from the hero folder too");
  assert.equal(rebaseUrl("../../x.png", rel), "../../x.png");
  for (const keep of ["https://x.com/a.png", "//cdn/a.png", "/abs.png", "#top", "?q=1", "data:image/png;base64,AAA", "mailto:a@b.c", ""])
    assert.equal(rebaseUrl(keep, rel), keep, keep);
  assert.equal(rebaseUrl("png/moon.png", ""), "png/moon.png", "the same folder: as it is");
  assert.equal(rebaseSrcset("a.png 1x, b.png 2x", rel), "../illustrations/a.png 1x, ../illustrations/b.png 2x");
  assert.equal(rebaseSrcset("data:image/png;base64,A,B 1x", rel), "data:image/png;base64,A,B 1x");
  assert.equal(rebaseCss(`background: url('p.png'), url(data:x), url("q r.png")`, rel), `background: url('../illustrations/p.png'), url(data:x), url("../illustrations/q r.png")`);
});

test("a copy: the element's source, addresses rebased, no scripts, no id the target has; parts that cannot stand alone are refused", () => {
  const fig = sourceTags(SHEET).find((t) => t.tag === "figure");
  const c = cutBlock(SHEET, fig.at, "figure", "/r/illustrations", "/r/hero", HERO);
  assert.equal(
    c.html,
    `<figure class="card">
    <div class="tile"><img src="../illustrations/png/moon.png" srcset="../illustrations/png/moon.png 1x, ../illustrations/png/moon@2x.png 2x" width="120" height="134" alt="Луна"></div>
    <figcaption style="background: url('../illustrations/png/paper.png')">Луна</figcaption>
  </figure>`,
  );
  assert.equal(c.tags, 4);
  // the root's place goes into its style (a new attribute last)
  const img = sourceTags(SHEET).find((t) => t.tag === "img");
  const ci = cutBlock(SHEET, img.at, "img", "/r/illustrations", "/r/illustrations", SHEET, { position: "absolute", left: "10px", top: "-4px" });
  assert.equal(ci.html, `<img src="png/moon.png" srcset="png/moon.png 1x, png/moon@2x.png 2x" width="120" height="134" alt="Луна" style="position: absolute; left: 10px; top: -4px">`);
  assert.equal(ci.style, "position: absolute; left: 10px; top: -4px");
  const at = (tag) => sourceTags(SHEET).find((t) => t.tag === tag).at;
  assert.throws(() => cutBlock(SHEET, at("td"), "td", "/r", "/r", HERO), (e) => e instanceof EditError && e.status === 400, "a table cell alone");
  assert.throws(() => cutBlock(SHEET, at("path"), "path", "/r", "/r", HERO), (e) => e.status === 400, "a part of an svg");
  assert.throws(() => cutBlock(SHEET, at("style"), "style", "/r", "/r", HERO), (e) => e.status === 400, "a style");
  assert.throws(() => cutBlock(SHEET, at("body"), "body", "/r", "/r", HERO), (e) => e.status === 400, "the body");
  assert.throws(() => cutBlock(SHEET, at("figure") + 1, "figure", "/r", "/r", HERO), (e) => e.status === 409, "a wrong place");
  assert.ok(cutBlock(SHEET, at("svg"), "svg", "/r", "/r", HERO).html.startsWith("<svg"), "a whole svg is a block");
});

test("place values: position absolute, left and top in px, a size; nothing else", () => {
  assert.deepEqual(checkPlace({ position: "absolute", left: "12px", top: "-3.5px", width: "120px" }), { position: "absolute", left: "12px", top: "-3.5px", width: "120px" });
  assert.equal(checkPlace({ position: "absolute", left: "1px", top: "1px", "z-index": "3" })["z-index"], "3");
  for (const bad of [
    { position: "absolute", left: "1px", top: "1px", "z-index": "-1" },
    { position: "absolute", left: "1px", top: "1px", "z-index": "auto" },{ position: "fixed", left: "1px", top: "1px" }, { position: "absolute", left: "1em", top: "1px" }, { position: "absolute", left: "1px" }, { position: "absolute", left: "1px", top: "1px", color: "red" }, null])
    assert.throws(() => checkPlace(bad), EditError, JSON.stringify(bad));
});

test("paste: the copy goes last into the block, on its own line; stamps move; undo takes it out, redo puts it back", async () => {
  const root = project({ "illustrations/index.html": SHEET, "hero/index.html": HERO });
  const heroFile = path.join(root, "hero/index.html");
  const sheet = (await apply(root, { op: "add", src: "illustrations/index.html", w: 1600, h: 900 })).node;
  const hero = (await apply(root, { op: "add", src: "hero/index.html", w: 1440, h: 900 })).node;
  const img = sourceTags(SHEET).find((t) => t.tag === "img").at;
  const main = sourceTags(HERO).find((t) => t.tag === "main").at;
  const from = { node: sheet.id, at: img, tag: "img", sha: sha(SHEET) };

  const clip = await clipBlock(root, { from, to: hero.id });
  assert.ok(clip.html.startsWith(`<img src="../illustrations/png/moon.png"`));

  const css = { position: "absolute", left: "820px", top: "120px" };
  const r = await pasteBlock(root, { node: hero.id, sha: sha(HERO), into: { at: main, tag: "main" }, from, css });
  const after = fs.readFileSync(heroFile, "utf8");
  const line = `  <img src="../illustrations/png/moon.png" srcset="../illustrations/png/moon.png 1x, ../illustrations/png/moon@2x.png 2x" width="120" height="134" alt="Луна" style="position: absolute; left: 820px; top: 120px">\n`;
  assert.equal(after, HERO.replace("</main>", line + "</main>"));
  assert.equal(r.sha, sha(after));
  assert.equal(after.slice(r.at, r.at + 4), "<img");
  assert.deepEqual(r.stamps, [r.at]);
  assert.equal(r.style, "position: absolute; left: 820px; top: 120px");
  // the frame's old stamps, moved, plus the new ones, are the new file's stamps
  const moved = stamps(stampHtml(HERO).html).map(([t, at]) => [t, moveStamp(at, r.moves)]);
  const want = stamps(stampHtml(after).html);
  assert.deepEqual(want.filter(([, at]) => !r.stamps.includes(at)), moved);
  assert.equal(fs.readFileSync(path.join(root, "illustrations/index.html"), "utf8"), SHEET, "the page it came from never changes");

  // the same old sha again: 409, nothing written
  await assert.rejects(pasteBlock(root, { node: hero.id, sha: sha(HERO), into: { at: main, tag: "main" }, from, css }), (e) => e.status === 409);

  const u = await stepEdit(root, hero.id, "undo");
  assert.equal(fs.readFileSync(heroFile, "utf8"), HERO);
  assert.deepEqual([u.kind, u.gone, u.moves], ["paste", true, null]);
  const re = await stepEdit(root, hero.id, "redo");
  assert.equal(fs.readFileSync(heroFile, "utf8"), after);
  assert.deepEqual([re.kind, re.gone, re.at], ["paste", undefined, r.at]);
});

test("paste: into the body, the same page (a duplicate loses its id), never where the parser would move it", async () => {
  const root = project({ "illustrations/index.html": SHEET, "hero/index.html": HERO, "hero/bare.html": "<p>no body tags</p>" });
  const sheet = (await apply(root, { op: "add", src: "illustrations/index.html", w: 1600, h: 900 })).node;
  const hero = (await apply(root, { op: "add", src: "hero/index.html", w: 1440, h: 900 })).node;
  const bare = (await apply(root, { op: "add", src: "hero/bare.html", w: 800, h: 600 })).node;
  const fig = sourceTags(SHEET).find((t) => t.tag === "figure").at;
  const css = { position: "absolute", left: "1px", top: "2px" };
  const from = { node: sheet.id, at: fig, tag: "figure", sha: sha(SHEET) };

  // into the body: before </body>; the id the hero has already is dropped
  const r = await pasteBlock(root, { node: hero.id, sha: sha(HERO), into: { at: null, tag: "body" }, from, css });
  const after = fs.readFileSync(path.join(root, "hero/index.html"), "utf8");
  assert.ok(after.includes(`</div>\n  <figure class="card" style="position: absolute; left: 1px; top: 2px">\n`), after);
  assert.ok(after.endsWith("</figure>\n</body>\n</html>\n"));
  assert.equal(r.stamps.length, 4);

  // a page with no body tags: at its end
  await pasteBlock(root, { node: bare.id, sha: sha("<p>no body tags</p>"), into: { at: null, tag: "body" }, from, css });
  assert.ok(fs.readFileSync(path.join(root, "hero/bare.html"), "utf8").startsWith(`<p>no body tags</p><figure class="card" id="moon" style=`), "its id stays: that page has none like it");

  // into a <p> or an <h1>: refused (the parser would close the p)
  const h1 = sourceTags(after).find((t) => t.tag === "h1").at;
  await assert.rejects(pasteBlock(root, { node: hero.id, sha: sha(after), into: { at: h1, tag: "h1" }, from, css }), (e) => e.status === 400);

  // the same page: a duplicate of the figure, without its id
  const sheetFile = path.join(root, "illustrations/index.html");
  const main = sourceTags(SHEET).find((t) => t.tag === "main").at;
  await pasteBlock(root, { node: sheet.id, sha: sha(SHEET), into: { at: main, tag: "main" }, from, css });
  const twice = fs.readFileSync(sheetFile, "utf8");
  assert.equal(twice.match(/id="moon"/g).length, 1);
  assert.equal(twice.match(/<figure/g).length, 2);
  assert.ok(twice.includes(`<img src="png/moon.png"`), "the same folder: addresses as they were");
});

test("/api/edit clip and paste: canvas origin only; the frame copy has the place script", async () => {
  const root = project({ "illustrations/index.html": SHEET, "hero/index.html": HERO });
  const sheet = (await apply(root, { op: "add", src: "illustrations/index.html", w: 1600, h: 900 })).node;
  const hero = (await apply(root, { op: "add", src: "hero/index.html", w: 1440, h: 900 })).node;
  const env = { BOARD_HOME: fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "board-home-"))) };
  const srv = spawn(process.execPath, [CLI, "serve", "--foreground", "--port", "0"], { cwd: root, env: { ...process.env, ...env } });
  let info;
  for (let i = 0; i < 300 && !info; i++) {
    await new Promise((r) => setTimeout(r, 100));
    try {
      info = JSON.parse(fs.readFileSync(path.join(root, ".board", "server.json"), "utf8"));
      process.kill(info.pid, 0);
    } catch {
      info = undefined;
    }
  }
  if (!info) srv.kill(); // else this file never ends
  assert.ok(info, "the server writes .board/server.json");
  try {
    const framed = await fetch(`${info.artifactBase}/hero/index.html`, { headers: { "Sec-Fetch-Dest": "iframe" } }).then((r) => r.text());
    assert.ok(framed.includes("function framePlace()"), "the place script is in the frame copy");
    assert.ok(framed.includes("ow:e instanceof HTMLElement?e.offsetWidth:null"), "the edit script tells the layout size");
    const post = (b, origin = info.url) =>
      fetch(`${info.url}/api/edit`, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify(b) });
    const from = { node: sheet.id, at: sourceTags(SHEET).find((t) => t.tag === "img").at, tag: "img", sha: sha(SHEET) };
    assert.equal((await post({ op: "clip", from, to: hero.id }, "http://evil.localhost")).status, 403);
    const c = await post({ op: "clip", from, to: hero.id }).then((r) => r.json());
    assert.ok(c.ok && c.html.includes("../illustrations/png/moon.png"));
    assert.equal((await post({ op: "clip", from: { ...from, sha: "0".repeat(64) }, to: hero.id })).status, 409);
    const main = sourceTags(HERO).find((t) => t.tag === "main").at;
    const p = await post({ op: "paste", node: hero.id, sha: sha(HERO), into: { at: main, tag: "main" }, from, css: { position: "absolute", left: "5px", top: "6px" } });
    assert.equal(p.status, 200);
    const r = await p.json();
    assert.ok(fs.readFileSync(path.join(root, "hero/index.html"), "utf8").includes(`style="position: absolute; left: 5px; top: 6px">\n</main>`));
    assert.deepEqual(r.moves.length, 1);
  } finally {
    srv.kill();
  }
});
