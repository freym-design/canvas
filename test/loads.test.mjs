// What a page loaded for its picture: a file that only a script loads counts for the
// picture's name and is watched, so its change reaches the live page and makes a new picture.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { hasChrome } from "../dist/cdp.js";
import { loadsName, readLoads, requestList, writeLoads } from "../dist/loads.js";
import { Snaps, loadedRefs, snapKey } from "../dist/snaps.js";
import { apply, initBoard } from "../dist/store.js";

const CLI = path.join(import.meta.dirname, "..", "dist", "cli.js");
const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const until = async (fn, ms = 30_000) => {
  for (let t = 0; t < ms; t += 100) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  return null;
};
const write = (root, files) => {
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
};

test("requestList: the files of the page's own folder, no query, no hidden path, not the page; null when nothing was asked", () => {
  const l = requestList("http://f.x.localhost:1", "/art/a%20b.html");
  assert.equal(l.files(), null, "no request: nothing is known");
  for (const u of [
    "http://f.x.localhost:1/__board/hint.html?src=/art/a%20b.html",
    "http://f.x.localhost:1/art/a%20b.html?v=3",
    "http://f.x.localhost:1/art/z.js?x=1#y",
    "http://f.x.localhost:1/art/z.js",
    "http://f.x.localhost:1/art/b.css",
    "http://f.x.localhost:1/art/",
    "http://f.x.localhost:1/favicon.ico",
    "http://f.x.localhost:1/.board/board.json",
    "http://f.x.localhost:1/node_modules/x/y.js",
    "http://f.x.localhost:1/~n_1/other.js",
    "http://f.x.localhost:1/%zz.js",
    "http://f.x.localhost:12/art/port.js",
    "https://cdn.example/lib.js",
    "data:image/png;base64,AA",
  ])
    l.add(u);
  assert.deepEqual(l.files(), ["art/b.css", "art/z.js"]);
  // a page outside the project: paths in its own folder only
  const out = requestList("http://f.x.localhost:1", "/~n_1/page.html");
  for (const u of ["http://f.x.localhost:1/~n_1/page.html", "http://f.x.localhost:1/~n_1/js/a.js", "http://f.x.localhost:1/art/z.js"]) out.add(u);
  assert.deepEqual(out.files(), ["js/a.js"]);
});

test("snapKey: a loaded file counts, there or gone; a page that loads nothing more keeps the name it had", () => {
  const root = tmp("loads-key-");
  initBoard(root);
  write(root, { "a.html": '<script src="a.js"></script>', "a.js": "1", "part.js": "one" });
  const dir = path.join(root, ".board", "snaps");
  fs.mkdirSync(dir, { recursive: true });
  const n = { id: "n_1", src: "a.html", w: 1200, h: 700, page: "main" };
  const plain = snapKey(root, n);
  assert.equal(readLoads(dir, n), null);
  assert.equal(writeLoads(dir, n, plain, ["a.js"]), true);
  assert.equal(snapKey(root, n), plain, "only what the text names: the same name");
  assert.equal(writeLoads(dir, n, plain, ["a.js"]), false, "the same list again");
  assert.equal(writeLoads(dir, n, plain, ["a.js", "part.js", "late.js"]), true);
  const more = snapKey(root, n);
  assert.notEqual(more, plain);
  assert.deepEqual(loadedRefs(root, n).map((f) => path.relative(root, f)), ["a.js", "part.js", "late.js"], "the missing one is watched too");
  write(root, { "part.js": "two" });
  const edited = snapKey(root, n);
  assert.notEqual(edited, more, "an edit of the loaded file is a new picture");
  write(root, { "late.js": "here" });
  assert.notEqual(snapKey(root, n), edited, "the file that was missing is there");
  assert.equal(snapKey(root, { ...n, w: 390 }), snapKey(root, { ...n, w: 390 }, true, []), "another size has no list yet");
  // a broken file, or a path out of the folder, is as no list
  fs.writeFileSync(path.join(dir, loadsName(n)), '{"v":1,"files":["../x.js","/etc/hosts",".env",7,"part.js"]}');
  assert.deepEqual(readLoads(dir, n).files, ["part.js"]);
  fs.writeFileSync(path.join(dir, loadsName(n)), "{");
  assert.equal(readLoads(dir, n), null);
});

/** A page whose script puts a frame in it 200 ms after the load; the frame's own script loads `part.js`. */
const PAGE = {
  "page.html": "<!doctype html><title>p</title><script src=\"page.js\"></script>",
  "page.js": "addEventListener('load', () => setTimeout(() => { const f = document.createElement('iframe'); f.src = ['in', 'ner.html'].join(''); document.body.append(f); }, 200));",
  "inner.html": "<!doctype html><body><script>const s = document.createElement('script'); s.src = ['pa', 'rt.js'].join(''); document.body.append(s);</script>",
  "part.js": "document.body.append('one');",
};

test("a capture notes the files of the frames that a script adds; a page with an old picture gets its list later", { skip: !hasChrome }, async (t) => {
  const root = tmp("loads-cap-");
  initBoard(root);
  write(root, PAGE);
  const { node } = await apply(root, { op: "add", src: "page.html", title: "Page", w: 600, h: 400 });
  const home = tmp("loads-home-");
  // The picture from before there were lists: made up, under the name without a list.
  const dir = path.join(root, ".board", "snaps");
  fs.mkdirSync(dir, { recursive: true });
  const old = snapKey(root, node);
  for (const f of [`${old}.jpg`, `${old}.hd.jpg`]) fs.writeFileSync(path.join(dir, f), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  fs.writeFileSync(path.join(root, ".board", "view.json"), JSON.stringify({ page: node.page }));
  const srv = spawn(process.execPath, [CLI, "serve", "--foreground", "--port", "0"], { cwd: root, env: { ...process.env, BOARD_HOME: home }, stdio: "ignore" });
  t.after(() => srv.kill());
  const info = await until(() => {
    try {
      return JSON.parse(fs.readFileSync(path.join(root, ".board", "server.json"), "utf8"));
    } catch {
      return null;
    }
  });
  assert.ok(info, "the server starts");
  const state = async () => (await fetch(`${info.url}/api/board`)).json();
  const name = (s) => /snap\/([0-9a-f]{20})/.exec(s.snaps[node.id] ?? "")?.[1];
  assert.equal(name(await until(async () => ((s) => (s.snaps[node.id] ? s : null))(await state()))), old, "the old picture stays until the new one is there");
  const first = await until(async () => ((k) => (k && k !== old ? k : null))(name(await state())));
  assert.ok(first, "a new picture, with its list");
  assert.deepEqual(readLoads(dir, node), { v: 1, src: "page.html", key: first, files: ["inner.html", "page.js", "part.js"] });
  assert.equal(first, snapKey(root, node));
  const shots = () => fs.readdirSync(dir).filter((f) => f.endsWith(".hd.jpg")).length;
  const made = shots();

  // The file that only the inner frame's script loads: the canvas hears of it, and the picture is made again.
  const stop = new AbortController();
  t.after(() => stop.abort());
  let heard = "";
  void (async () => {
    const events = await fetch(`${info.url}/events`, { signal: stop.signal });
    for await (const chunk of events.body) heard += Buffer.from(chunk).toString();
  })().catch(() => {});
  await until(() => heard.includes("event:"));
  write(root, { "part.js": "document.body.append('two');" });
  assert.ok(await until(() => /event: file\ndata: \{"src":"page\.html"/.test(heard)), "the live page loads again");
  const second = await until(async () => ((k) => (k !== first ? k : null))(name(await state())));
  assert.ok(second, "the picture is new");
  assert.equal(second, snapKey(root, node));
  // It ends there: the same page is not captured again and again.
  await new Promise((r) => setTimeout(r, 3500));
  assert.equal(name(await state()), second);
  assert.equal(shots(), made + 1, "one capture for one change");
});

test("a file that changes during the shot: the picture does not get the name of the new content", { skip: !hasChrome }, async (t) => {
  const root = tmp("loads-race-");
  initBoard(root);
  write(root, PAGE);
  const { node } = await apply(root, { op: "add", src: "page.html", title: "Page", w: 600, h: 400 });
  const { createServer } = await import("node:http");
  const { FRAME_PAGE, FRAME_PATH } = await import("../dist/snapshot.js");
  // Its server writes part.js right after it handed out the old one.
  let once = true;
  const srv = createServer((req, res) => {
    const p = new URL(req.url, "http://x").pathname;
    if (p === FRAME_PATH) return res.writeHead(200, { "Content-Type": "text/html" }).end(FRAME_PAGE);
    const file = path.join(root, p);
    if (!fs.existsSync(file)) return res.writeHead(404).end();
    res.writeHead(200, { "Content-Type": p.endsWith(".js") ? "text/javascript" : "text/html" }).end(fs.readFileSync(file));
    if (p === "/part.js" && once) {
      once = false;
      write(root, { "part.js": "document.body.append('two');" });
    }
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  t.after(() => srv.close());
  let lists = 0;
  const snaps = new Snaps(root, () => `http://127.0.0.1:${srv.address().port}`, () => {});
  snaps.onLoads = () => lists++;
  snaps.sync([node]);
  assert.ok(await until(() => lists === 1 && snaps.map()[node.id]), "the list came");
  const wrong = snapKey(root, node);
  assert.equal(fs.existsSync(path.join(snaps.dir, `${wrong}.jpg`)), false, "no picture has the new content's name");
  snaps.sync([node]); // what the server does when a list is new
  assert.deepEqual(snaps.stale(), [node.id], "so the page counts as old");
  assert.ok(await until(() => fs.existsSync(path.join(snaps.dir, `${wrong}.jpg`)) && !snaps.stale().length), "and gets its picture once more");
});

test("a capture that fails is tried again by itself, not only at the next change", { skip: !hasChrome }, async () => {
  const root = tmp("loads-again-");
  initBoard(root);
  write(root, { "page.html": "<!doctype html><p>one</p>" });
  const { node } = await apply(root, { op: "add", src: "page.html", title: "Page", w: 600, h: 400 });
  const snaps = new Snaps(root, () => "http://127.0.0.1:1", () => {});
  const tries = [];
  snaps.capture = async (n, key) => {
    tries.push(Date.now());
    if (tries.length < 2) return null;
    for (const f of [`${key}.jpg`, `${key}.hd.jpg`]) fs.writeFileSync(path.join(snaps.dir, f), "x");
    return key;
  };
  snaps.sync([node]);
  assert.ok(await until(() => tries.length === 1));
  snaps.sync([node]); // a change of the board that is not of this page
  const hold = setInterval(() => {}, 1000); // the wait for the next try does not keep the process
  assert.ok(await until(() => snaps.map()[node.id], 15_000), "its picture came");
  clearInterval(hold);
  assert.equal(tries.length, 2);
  assert.ok(tries[1] - tries[0] >= 4500, "after a wait");
  assert.equal(snaps.busy, 0);
});
