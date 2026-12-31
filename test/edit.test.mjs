// The canvas Edit tool (E): source stamps on the frame copy, the `style` write at one element,
// undo / redo, and the /api/edit route. Every server test uses a temporary BOARD_HOME and port 0.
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
import { parseDecls, mergeStyle, checkSet, editStyle, editText, stepEdit, retext, moveStamp, EditError } from "../dist/handedit.js";
import { deleteBlock } from "../dist/handpaste.js";
import { textsAt } from "../dist/stamp.js";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/cli.js");
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const stamps = (html) => [...html.matchAll(/<([a-zA-Z][\w-]*) data-freym-at="(\d+)"/g)].map((m) => [m[1], Number(m[2])]);
/** The frame's stamps, moved as a write says, are the stamps of the new text. */
const movesOk = (before, after, moves) =>
  assert.deepEqual(
    stamps(stampHtml(before).html).map(([t, at]) => [t, moveStamp(at, moves)]),
    stamps(stampHtml(after).html),
    "the moved stamps are the new file's stamps",
  );

function project(files) {
  const root = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "board-edit-"))), "p");
  fs.mkdirSync(path.join(root, "art"), { recursive: true });
  initBoard(root);
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(root, name), text);
  return root;
}

test("stamps: each source start tag gets its offset; made-up elements and <template> contents get none", () => {
  const src = '﻿<!doctype html>\r\n<p>héllo<b id=x>hi</b></p><table><tr><td>a</table><br/><svg viewBox="0 0 1 1"><linearGradient/><path d=1 /></svg><template><div class="card"><span>item</span></div></template><!-- <i>no</i> --><script>"<em>no</em>"</script><a href=x/>y</a>';
  const { html, stamped } = stampHtml(src);
  assert.ok(stamped);
  for (const [tag, at] of stamps(html)) assert.equal(src.slice(at, at + 1 + tag.length).toLowerCase(), "<" + tag.toLowerCase(), `${tag} at ${at}`);
  const tags = stamps(html).map(([t]) => t);
  assert.deepEqual(tags, ["p", "b", "table", "tr", "td", "br", "svg", "linearGradient", "path", "template", "script", "a"]);
  assert.ok(!/tbody data-freym-at/.test(html) && !/<i data-freym-at/.test(html) && !/<em data-freym-at/.test(html));
  assert.ok(!/<div data-freym-at/.test(html) && !/<span data-freym-at/.test(html), "template contents stay unstamped so JS clones never collide");
  assert.ok(html.includes('<br data-freym-at="'), "after the name, before the slash");
  // without the stamps it is the file again
  assert.equal(html.replace(/ data-freym-at="\d+"/g, ""), src);
});

test("stamps: no element, or a page the parser cannot place, goes without stamps", () => {
  assert.deepEqual(stampHtml("just words"), { html: "just words", stamped: false });
});

test("style declarations: split, merge in place, remove, quotes and parentheses kept", () => {
  assert.deepEqual(parseDecls(`color: red; font-family: "A; B", serif;background:url(a;b.png) ;--x: 1`), [
    { prop: "color", value: "red" },
    { prop: "font-family", value: '"A; B", serif' },
    { prop: "background", value: "url(a;b.png)" },
    { prop: "--x", value: "1" },
  ]);
  assert.equal(mergeStyle("color: red; margin: 0", { color: "blue", translate: "4px 2px" }), "color: blue; margin: 0; translate: 4px 2px");
  assert.equal(mergeStyle("Color: red; margin: 0", { color: null }), "margin: 0");
  assert.equal(mergeStyle("", { opacity: "0.5" }), "opacity: 0.5");
});

test("only the panel's properties and safe values are written", () => {
  assert.deepEqual(checkSet({ "font-size": " 24px ", translate: null }), { "font-size": "24px", translate: null });
  for (const bad of [{ position: "fixed" }, { color: 'red" onload="x' }, { color: "red; background: blue" }, { "background-color": "url(x)" }, { width: "1px\n" }, {}, null, []])
    assert.throws(() => checkSet(bad), EditError, JSON.stringify(bad));
});

test("a hand edit changes only that start tag's style, in place; undo and redo walk it back and forth", async () => {
  const page = `<!doctype html>\n<section class="hero">\n  <h1 class="title" data-x='1'>Said? Done.</h1>\n  <p style="color: red;margin:0">Copy</p>\n  <img src="a.png" alt="x"/>\n</section>\n`;
  const root = project({ "art/hero.html": page });
  const file = path.join(root, "art/hero.html");
  const n = (await apply(root, { op: "add", src: "art/hero.html", w: 1280, h: 800 })).node;
  const ino = fs.statSync(file).ino;
  const at = (tag) => sourceTags(fs.readFileSync(file, "utf8")).find((t) => t.tag === tag).at;

  // a new style attribute goes last in the tag
  const h1 = at("h1");
  const r1 = await editStyle(root, { node: n.id, at: h1, tag: "h1", sha: sha(page), set: { translate: "24px -8px", "font-family": "'SF Pro Display', sans-serif" } });
  const t1 = fs.readFileSync(file, "utf8");
  assert.equal(t1, page.replace(`<h1 class="title" data-x='1'>`, `<h1 class="title" data-x='1' style="translate: 24px -8px; font-family: 'SF Pro Display', sans-serif">`));
  assert.deepEqual([r1.sha, r1.at, r1.style], [sha(t1), h1, "translate: 24px -8px; font-family: 'SF Pro Display', sans-serif"]);
  movesOk(page, t1, r1.moves);
  assert.equal(fs.statSync(file).ino, ino, "written in place");

  // an old style keeps its other declarations; a self-closing tag keeps its slash
  const r2 = await editStyle(root, { node: n.id, at: at("p"), tag: "p", sha: r1.sha, set: { color: "#373737", opacity: "0.5" } });
  const r3 = await editStyle(root, { node: n.id, at: at("img"), tag: "img", sha: r2.sha, set: { width: "320px" } });
  const t3 = fs.readFileSync(file, "utf8");
  assert.ok(t3.includes(`<p style="color: #373737; margin: 0; opacity: 0.5">Copy</p>`), t3);
  assert.ok(t3.includes(`<img src="a.png" alt="x" style="width: 320px"/>`), t3);

  // a stale sha or a wrong element is never written
  await assert.rejects(editStyle(root, { node: n.id, at: at("p"), tag: "p", sha: r1.sha, set: { color: "red" } }), (e) => e.status === 409);
  await assert.rejects(editStyle(root, { node: n.id, at: at("p") + 1, tag: "p", sha: r3.sha, set: { color: "red" } }), (e) => e.status === 409);
  await assert.rejects(editStyle(root, { node: n.id, at: at("p"), tag: "h1", sha: r3.sha, set: { color: "red" } }), (e) => e.status === 409);
  assert.equal(fs.readFileSync(file, "utf8"), t3);

  // removing every value removes the attribute
  const r4 = await editStyle(root, { node: n.id, at: at("img"), tag: "img", sha: r3.sha, set: { width: null } });
  assert.ok(fs.readFileSync(file, "utf8").includes(`<img src="a.png" alt="x"/>`));
  assert.equal(r4.style, null);

  // undo ×4 = the page as it was; redo ×2; a new edit drops the redo steps
  for (let i = 0; i < 4; i++) await stepEdit(root, n.id, "undo");
  assert.equal(fs.readFileSync(file, "utf8"), page);
  assert.equal((await stepEdit(root, n.id, "undo")).nothing, true);
  const re = await stepEdit(root, n.id, "redo");
  assert.equal(fs.readFileSync(file, "utf8"), t1);
  assert.deepEqual([re.at, re.style, re.sha], [h1, "translate: 24px -8px; font-family: 'SF Pro Display', sans-serif", sha(t1)]);
  assert.equal(fs.statSync(file).ino, ino, "undo and redo write in place too");

  // an agent changes the file: undo stops, nothing is lost
  const agent = t1.replace("Copy", "New copy");
  fs.writeFileSync(file, agent);
  await assert.rejects(stepEdit(root, n.id, "undo"), (e) => e.status === 409);
  assert.equal(fs.readFileSync(file, "utf8"), agent);
  assert.ok(fs.readFileSync(path.join(root, ".board/.gitignore"), "utf8").includes("edits/"));
});

test("retext: the typed middle is new; entities, line ends and astral characters around it stay as written", () => {
  assert.equal(retext("Said &amp; done&mdash;now.", "Said & done—now.", "Said & made—now."), "Said &amp; made&mdash;now.");
  assert.equal(retext("a &lt;b&gt;", "a <b>", "a <b> & <i>"), "a &lt;b&gt; &amp; &lt;i&gt;");
  assert.equal(retext("x\r\n  y", "x\n  y", "x\n  y z"), "x\r\n  y z");
  assert.equal(retext("ok 🙂 go", "ok 🙂 go", "ok 🙂 gone"), "ok 🙂 gone");
  assert.equal(retext("a&nbsp;b", "a b", "a bc"), "a&nbsp;bc");
  assert.equal(retext("&notit; x", "¬it; x", "¬it; y"), "&notit; y", "a legacy reference reads as the parser reads it");
  assert.equal(retext("abc", "abd", "x"), null, "a source that does not read as old");
});

test("typed words change only the element's text nodes; stamps move as the new file has them; undo and redo", async () => {
  const page =
    '<!doctype html>\r\n<main>\r\n  <h1 class="t">Said &amp; <em>done</em>&mdash;now.</h1>\r\n  <style>.x{}</style>\r\n  <p>Copy &lt;here&gt;</p>\r\n  <a href="#">x</a>\r\n</main>\r\n';
  const root = project({ "art/w.html": page });
  const file = path.join(root, "art/w.html");
  const n = (await apply(root, { op: "add", src: "art/w.html", w: 1280, h: 800 })).node;
  const ino = fs.statSync(file).ino;
  const at = (tag, text = fs.readFileSync(file, "utf8")) => sourceTags(text).find((t) => t.tag === tag).at;
  const h1 = at("h1");
  const old = textsAt(page, h1).texts.map((t) => t.value);
  assert.deepEqual(old, ["Said & ", "done", "—now."], "the words the frame reads: text nodes whose parent has a stamp");

  // a check writes nothing
  const c = await editText(root, { node: n.id, at: h1, tag: "h1", sha: sha(page), old, new: old, check: true });
  assert.equal(c.nothing, true);
  assert.equal(fs.readFileSync(file, "utf8"), page);

  // typed: an & and a < too; the entity and the tags around stay as written
  const next = ["Made & ", "done", "—now <b>!"];
  const r = await editText(root, { node: n.id, at: h1, tag: "h1", sha: sha(page), old, new: next });
  const t1 = fs.readFileSync(file, "utf8");
  assert.equal(t1, page.replace("Said &amp; ", "Made &amp; ").replace("&mdash;now.", "&mdash;now &lt;b&gt;!"));
  assert.deepEqual([r.sha, r.at, r.text], [sha(t1), h1, next]);
  movesOk(page, t1, r.moves);
  assert.equal(fs.statSync(file).ino, ino, "written in place");

  // words a script made (not the file's), a stale sha, raw text: never written
  await assert.rejects(editText(root, { node: n.id, at: h1, tag: "h1", sha: r.sha, old: ["Other", "done", "x"], new: ["a", "b", "c"] }), (e) => e.status === 409);
  await assert.rejects(editText(root, { node: n.id, at: h1, tag: "h1", sha: sha(page), old: next, new: old }), (e) => e.status === 409);
  await assert.rejects(editText(root, { node: n.id, at: at("style"), tag: "style", sha: r.sha, old: [".x{}"], new: ["body{}"] }), (e) => e.status === 400);
  await assert.rejects(editText(root, { node: n.id, at: h1, tag: "h1", sha: r.sha, old: next, new: ["a"] }), (e) => e.status === 400);
  assert.equal(fs.readFileSync(file, "utf8"), t1);

  // a style after the words, on a later element; then undo ×2 and redo ×2, the stamps right at each step
  const p = at("p");
  const s = await editStyle(root, { node: n.id, at: p, tag: "p", sha: r.sha, set: { color: "red" } });
  const t2 = fs.readFileSync(file, "utf8");
  movesOk(t1, t2, s.moves);
  const u1 = await stepEdit(root, n.id, "undo");
  movesOk(t2, t1, u1.moves);
  assert.equal(u1.text, undefined, "a style step has no words");
  const u2 = await stepEdit(root, n.id, "undo");
  assert.equal(fs.readFileSync(file, "utf8"), page);
  assert.deepEqual(u2.text, old, "the undo of typed words gives the old words back to the live page");
  movesOk(t1, page, u2.moves);
  const r2 = await stepEdit(root, n.id, "redo");
  assert.deepEqual(r2.text, next);
  movesOk(page, t1, r2.moves);
  const r3 = await stepEdit(root, n.id, "redo");
  assert.equal(fs.readFileSync(file, "utf8"), t2);
  movesOk(t1, t2, r3.moves);

  // all words picked and typed over: the inline tag stays (empty), its words and the rest go
  const s2 = await editText(root, { node: n.id, at: h1, tag: "h1", sha: r3.sha, old: next, new: ["All new", "", ""] });
  const t3 = fs.readFileSync(file, "utf8");
  assert.ok(t3.includes('<h1 class="t">All new<em></em></h1>'), t3);
  assert.deepEqual(s2.text, ["All new"], "the file has no empty text node");
  movesOk(t2, t3, s2.moves);
  const u3 = await stepEdit(root, n.id, "undo");
  assert.deepEqual(u3.text, next);
  assert.equal(fs.readFileSync(file, "utf8"), t2);
});

test("deleteBlock removes a block cleanly in place, shifts remaining stamps, refuses unsafe tags, and supports undo/redo", async () => {
  const page =
    '<!doctype html>\n<html><head><title>T</title></head>\n<body>\n<main>\n  <div class="card"><h2>One</h2><p>Body</p></div>\n  <p class="inline"><span>a</span><span>b</span></p>\n  <img src="x.png" alt="x"/>\n  <svg viewBox="0 0 1 1"><path d="M0 0"/></svg>\n  <footer>End</footer>\n</main>\n</body></html>\n';
  const root = project({ "art/del.html": page });
  const file = path.join(root, "art/del.html");
  const n = (await apply(root, { op: "add", src: "art/del.html", w: 800, h: 600 })).node;
  const ino = fs.statSync(file).ino;
  const at = (tag, idx = 0, text = fs.readFileSync(file, "utf8")) => sourceTags(text).filter((t) => t.tag === tag)[idx].at;

  // Refusals: document/head/svg-inner, stale sha, wrong tag
  await assert.rejects(deleteBlock(root, { node: n.id, at: at("body"), tag: "body", sha: sha(page) }), (e) => e.status === 400);
  await assert.rejects(deleteBlock(root, { node: n.id, at: at("title"), tag: "title", sha: sha(page) }), (e) => e.status === 400);
  await assert.rejects(deleteBlock(root, { node: n.id, at: at("path"), tag: "path", sha: sha(page) }), (e) => e.status === 400);
  await assert.rejects(deleteBlock(root, { node: n.id, at: at("div"), tag: "div", sha: "0".repeat(64) }), (e) => e.status === 409);
  await assert.rejects(deleteBlock(root, { node: n.id, at: at("div"), tag: "span", sha: sha(page) }), (e) => e.status === 409);
  assert.equal(fs.readFileSync(file, "utf8"), page);

  // Own-line nested block: trims its line cleanly; remaining stamps shift via moves
  const divAt = at("div");
  const r1 = await deleteBlock(root, { node: n.id, at: divAt, tag: "div", sha: sha(page) });
  const t1 = fs.readFileSync(file, "utf8");
  assert.equal(r1.kind, "delete");
  assert.equal(r1.gone, true);
  assert.equal(t1, page.replace('  <div class="card"><h2>One</h2><p>Body</p></div>\n', ""));
  assert.equal(moveStamp(at("footer", 0, page), r1.moves), at("footer", 0, t1));
  assert.equal(fs.statSync(file).ino, ino, "written in place");

  // Inline sibling: removes only that element, leaving its neighbor untouched
  const span0 = at("span", 0, t1);
  const r2 = await deleteBlock(root, { node: n.id, at: span0, tag: "span", sha: r1.sha });
  const t2 = fs.readFileSync(file, "utf8");
  assert.ok(t2.includes('<p class="inline"><span>b</span></p>'), t2);
  assert.equal(moveStamp(at("footer", 0, t1), r2.moves), at("footer", 0, t2));

  // Void element and whole <svg>
  const r3 = await deleteBlock(root, { node: n.id, at: at("img", 0, t2), tag: "img", sha: r2.sha });
  const t3 = fs.readFileSync(file, "utf8");
  assert.ok(!t3.includes("<img"), t3);
  const r4 = await deleteBlock(root, { node: n.id, at: at("svg", 0, t3), tag: "svg", sha: r3.sha });
  const t4 = fs.readFileSync(file, "utf8");
  assert.ok(!t4.includes("<svg"), t4);

  // Undo x4 restores exact file (kind: "delete", not gone); redo x1 removes div again (gone: true)
  for (let i = 0; i < 4; i++) {
    const u = await stepEdit(root, n.id, "undo");
    assert.equal(u.kind, "delete");
    assert.notEqual(u.gone, true);
  }
  assert.equal(fs.readFileSync(file, "utf8"), page);
  const re = await stepEdit(root, n.id, "redo");
  assert.equal(re.kind, "delete");
  assert.equal(re.gone, true);
  assert.equal(fs.readFileSync(file, "utf8"), t1);
  assert.equal(fs.statSync(file).ino, ino);
});

test("not for a URL, an image, a missing file or a hidden path", async () => {
  const root = project({ "art/a.html": "<h1>a</h1>" });
  const url = (await apply(root, { op: "add", src: "https://example.com/", w: 800, h: 600 })).node;
  await assert.rejects(editStyle(root, { node: url.id, at: 0, tag: "h1", sha: "0".repeat(64), set: { color: "red" } }), (e) => e.status === 400);
  await assert.rejects(editStyle(root, { node: "n_000000", at: 0, tag: "h1", sha: "0".repeat(64), set: { color: "red" } }), (e) => e.status === 404);
});

// read as UTF-8 and written back, every accented letter of the page became U+FFFD in the user's file.
test("a page that is not UTF-8 is never written: a hand edit is refused, its bytes stay", async () => {
  const root = project({ "art/a.html": "" });
  const file = path.join(root, "art", "a.html");
  const bytes = Buffer.from('<!doctype html><meta charset="iso-8859-1"><h1>caf\u00e9</h1>', "latin1");
  fs.writeFileSync(file, bytes);
  const { node } = await apply(root, { op: "add", src: "art/a.html", w: 800, h: 600 });
  const text = fs.readFileSync(file, "utf8");
  const at = text.indexOf("<h1>");
  await assert.rejects(editStyle(root, { node: node.id, at, tag: "h1", sha: sha(text), set: { color: "red" } }), /not saved as UTF-8/);
  assert.deepEqual(fs.readFileSync(file), bytes);
});

async function startServer(root, env) {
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
  return { srv, info };
}

test("/api/edit: the canvas origin only; the frame copy has stamps and the page's sha; the file event has the sha", async () => {
  const page = `<!doctype html><main><h1>Title</h1></main>`;
  const root = project({ "art/a.html": page });
  const file = path.join(root, "art/a.html");
  const n = (await apply(root, { op: "add", src: "art/a.html", w: 800, h: 600 })).node;
  const env = { BOARD_HOME: fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "board-home-"))) };
  const { srv, info } = await startServer(root, env);
  const ctl = new AbortController();
  try {
    const framed = await fetch(`${info.artifactBase}/art/a.html`, { headers: { "Sec-Fetch-Dest": "iframe" } }).then((r) => r.text());
    assert.ok(framed.includes(`let sha=${JSON.stringify(sha(page))};const ST=true;`), "the edit script knows the page's sha");
    assert.ok(framed.includes("function frameText()"), "the typing script is in the frame copy");
    const h1 = Number(/<h1 data-freym-at="(\d+)"/.exec(framed)[1]);
    assert.equal(page.slice(h1, h1 + 3), "<h1");
    assert.equal(await fetch(`${info.artifactBase}/art/a.html`).then((r) => r.text()), page, "a tab gets the file as it is");

    // the canvas hears the file event with the new sha
    const events = [];
    const es = await fetch(`${info.url}/events`, { signal: ctl.signal });
    const reader = es.body.getReader();
    void (async () => {
      const dec = new TextDecoder();
      for (;;) {
        const { value, done } = await reader.read().catch(() => ({ done: true }));
        if (done) return;
        events.push(dec.decode(value));
      }
    })();
    await new Promise((r) => setTimeout(r, 300));

    const post = (b, origin = info.url) =>
      fetch(`${info.url}/api/edit`, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify(b) });
    const body = { op: "style", node: n.id, at: h1, tag: "h1", sha: sha(page), set: { "font-size": "96px" } };
    assert.equal((await post(body, "http://evil.localhost")).status, 403);
    const ok = await post(body);
    assert.equal(ok.status, 200);
    const r = await ok.json();
    assert.equal(fs.readFileSync(file, "utf8"), `<!doctype html><main><h1 style="font-size: 96px">Title</h1></main>`);
    assert.equal((await post(body)).status, 409, "the old sha is stale now");
    assert.equal((await post({ ...body, sha: r.sha, set: { position: "fixed" } })).status, 400);
    for (let i = 0; i < 50 && !events.join("").includes(r.sha); i++) await new Promise((res) => setTimeout(res, 100));
    assert.ok(events.join("").includes(`"sha":"${r.sha}"`), "the file event carries the new sha");
    const u = await post({ op: "undo", node: n.id }).then((x) => x.json());
    assert.deepEqual([u.at, u.style, u.sha], [h1, null, sha(page)]);
    assert.equal(fs.readFileSync(file, "utf8"), page);
    const w = await post({ op: "text", node: n.id, at: h1, tag: "h1", sha: sha(page), old: ["Title"], new: ["Better title"] });
    assert.equal(w.status, 200);
    assert.equal(fs.readFileSync(file, "utf8"), `<!doctype html><main><h1>Better title</h1></main>`);
    const wj = await w.json();
    assert.equal((await post({ op: "delete", node: n.id, at: h1, tag: "h1", sha: wj.sha }, "http://evil.localhost")).status, 403);
    const del = await post({ op: "delete", node: n.id, at: h1, tag: "h1", sha: wj.sha });
    assert.equal(del.status, 200);
    assert.equal(fs.readFileSync(file, "utf8"), `<!doctype html><main></main>`);
    await post({ op: "undo", node: n.id });
    assert.equal(fs.readFileSync(file, "utf8"), `<!doctype html><main><h1>Better title</h1></main>`);
  } finally {
    ctl.abort();
    srv.kill();
  }
});
