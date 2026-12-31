// Pages with an old picture: Snaps.stale() names them, so the canvas runs them live until the new picture comes.
// Runs against the built dist/ (npm test builds first). No Chrome: the pictures are files we write.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { initBoard } from "../dist/store.js";
import { Snaps, snapKey } from "../dist/snaps.js";

test("stale: a page resized or edited is stale until its new picture exists; images never", async () => {
  // A Chrome that does not exist: a capture fails at once and the old picture stays (still stale).
  process.env.BOARD_CHROME = "/nonexistent/chrome";
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "board-stale-")));
  initBoard(root);
  fs.writeFileSync(path.join(root, "a.html"), "<h1>a</h1>");
  fs.writeFileSync(path.join(root, "p.png"), "png");
  let changes = 0;
  const snaps = new Snaps(root, () => "http://127.0.0.1:1", () => changes++);
  const dir = path.join(root, ".board", "snaps");
  const pic = (n) => fs.writeFileSync(path.join(dir, `${snapKey(root, n)}.jpg`), "jpg");

  const page = { id: "n_page", src: "a.html", w: 1200, h: 700, page: "main" };
  const img = { id: "n_img", src: "p.png", w: 400, h: 300, page: "main" };
  pic(page);
  pic(img);
  snaps.sync([page, img]);
  assert.deepEqual(snaps.stale(), [], "both have the picture of their size");
  assert.ok(snaps.map().n_page && snaps.map().n_img);

  // A resize: the page keeps its old picture on the map and is stale; the image is never stale.
  const before = changes;
  const wide = { ...page, w: 466 };
  snaps.sync([wide, { ...img, w: 200, h: 150 }]);
  assert.deepEqual(snaps.stale(), ["n_page"]);
  assert.ok(snaps.map().n_page, "the old picture stays on the map (a page past the live slots shows it)");
  assert.ok(changes > before, "a change of the stale list is sent to the canvases");

  // The new picture exists: no longer stale.
  pic(wide);
  snaps.sync([wide, img]);
  assert.deepEqual(snaps.stale(), []);

  // Rewriting the same bytes with a newer mtime (e.g. bundler rebuild): NOT stale.
  fs.writeFileSync(path.join(root, "a.html"), "<h1>a</h1>");
  const same = new Date(Date.now() + 2000);
  fs.utimesSync(path.join(root, "a.html"), same, same);
  snaps.sync([wide, img]);
  assert.deepEqual(snaps.stale(), []);

  // An edit of the file: stale again until its picture.
  fs.writeFileSync(path.join(root, "a.html"), "<h1>b</h1>");
  const t = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(root, "a.html"), t, t);
  snaps.sync([wide, img]);
  assert.deepEqual(snaps.stale(), ["n_page"]);

  // A removed node leaves the list (and its capture timer).
  snaps.sync([img]);
  assert.deepEqual(snaps.stale(), []);
  snaps.sync([]);
});

// one moved node made the server look at the files of all nodes of the board, 90 ms on a board of 229.
test("quick sync: a board change looks only at the nodes that changed; a file change and one minute look at all", () => {
  process.env.BOARD_CHROME = "/nonexistent/chrome";
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "board-quick-")));
  initBoard(root);
  const snaps = new Snaps(root, () => "http://127.0.0.1:1", () => {});
  const dir = path.join(root, ".board", "snaps");
  const pic = (n) => ["", ".hd"].forEach((x) => fs.writeFileSync(path.join(dir, `${snapKey(root, n)}${x}.jpg`), "jpg"));
  const nodes = [];
  for (let i = 0; i < 20; i++) {
    fs.writeFileSync(path.join(root, `p${i}.html`), `<h1>${i}</h1>`);
    nodes.push({ id: `n_${i}`, src: `p${i}.html`, w: 1200, h: 700, page: "main", x: 0 });
  }
  nodes.forEach(pic);
  // The files of the project that the server looks at during `run`.
  const looked = (run) => {
    const real = fs.statSync;
    const seen = new Set();
    fs.statSync = (f, ...a) => (/p\d+\.html$/.test(String(f)) && seen.add(path.basename(String(f))), real(f, ...a));
    try {
      run();
    } finally {
      fs.statSync = real;
    }
    return [...seen].sort();
  };
  snaps.sync(nodes); // finds the pictures
  snaps.sync(nodes); // each one is the final one
  const map = snaps.map();
  const moved = nodes.map((n) => (n.id === "n_3" ? { ...n, x: 500 } : { ...n }));
  assert.deepEqual(looked(() => snaps.sync(moved, true)), [], "a move changes no picture");
  assert.deepEqual(snaps.map(), map);

  const wide = moved.map((n) => (n.id === "n_5" ? { ...n, w: 800 } : n));
  assert.deepEqual(looked(() => snaps.sync(wide, true)), ["p5.html"], "a resize looks at that node");
  assert.deepEqual(snaps.stale(), ["n_5"]);
  pic(wide[5]);
  snaps.sync(wide, true);
  assert.deepEqual(snaps.stale(), [], "and takes its new picture");

  // An edit: the server's file watcher runs a full sync.
  fs.writeFileSync(path.join(root, "p7.html"), "<h1>seven</h1>");
  snaps.sync(wide);
  assert.deepEqual(snaps.stale(), ["n_7"]);
  snaps.sync(wide, true);
  assert.deepEqual(snaps.stale(), ["n_7"], "a quick one keeps it stale");

  // A change that no watcher saw: found by the first board change after a minute.
  fs.writeFileSync(path.join(root, "p9.html"), "<h1>nine</h1>");
  snaps.sync(wide, true);
  assert.deepEqual(snaps.stale(), ["n_7"]);
  snaps.fullAt -= 60_000;
  snaps.sync(wide, true);
  assert.deepEqual(snaps.stale(), ["n_7", "n_9"]);

  // A removed node, and the same id again later (undo).
  snaps.sync(wide.slice(1), true);
  assert.equal(snaps.map().n_0, undefined);
  snaps.sync(wide, true);
  assert.equal(snaps.map().n_0, map.n_0);
  snaps.sync([]);
});

