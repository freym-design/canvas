// A page or placeholder with no size takes the size of the page beside it. Runs against dist/.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { apply, initBoard, readBoard } from "../dist/store.js";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/cli.js");

function project() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "board-size-like-")));
  initBoard(root);
  fs.mkdirSync(path.join(root, "art"));
  for (const n of ["a", "b", "c"]) fs.writeFileSync(path.join(root, "art", `${n}.html`), `<h1>${n}</h1>`);
  fs.writeFileSync(path.join(root, "art", "p.png"), "png");
  return root;
}
const size = (n) => [n.w, n.h];

test("a placeholder or page with no size takes the size of the page beside it", async () => {
  const root = project();
  const phone = (await apply(root, { op: "add", src: "art/a.html", w: 390, h: 844 })).node;
  // the next free place is in phone's row: the same size
  const ph = (await apply(root, { op: "add", state: "pending", title: "v3" })).node;
  assert.deepEqual(size(ph), [390, 844], "a placeholder beside a phone page is a phone page");
  assert.equal(ph.y, phone.y, "in the same row");
  const page = (await apply(root, { op: "add", src: "art/b.html" })).node;
  assert.deepEqual(size(page), [390, 844], "a page with no size too");
  // --under: the size of that node
  const wide = (await apply(root, { op: "add", src: "art/c.html", w: 1440, h: 900, x: 0, y: 3000 })).node;
  const under = (await apply(root, { op: "add", state: "pending", title: "round 2", under: wide.id })).node;
  assert.deepEqual(size(under), [1440, 900]);
  // a size given always wins
  const given = (await apply(root, { op: "add", state: "pending", title: "given", w: 800, h: 500, under: phone.id })).node;
  assert.deepEqual(size(given), [800, 500]);
  // a title starts a new row: no page beside it, the default size
  await apply(root, { op: "add", kind: "text", text: "Round 3" });
  const fresh = (await apply(root, { op: "add", state: "pending", title: "after a title" })).node;
  assert.deepEqual(size(fresh), [1280, 800]);
  // an image beside gives nothing (not a page); an empty page: the default
  await apply(root, { op: "page-add", title: "Pictures" });
  const pid = readBoard(root).pages.find((p) => p.title === "Pictures").id;
  await apply(root, { op: "add", src: "art/p.png", w: 300, h: 300, page: pid });
  const afterImg = (await apply(root, { op: "add", state: "pending", title: "x", page: pid })).node;
  assert.deepEqual(size(afterImg), [1280, 800]);
});

test("--size <node id> takes that node's size; an unknown id fails", () => {
  const root = project();
  const env = { ...process.env, BOARD_HOME: root };
  const cli = (...a) => spawnSync(process.execPath, [CLI, ...a], { cwd: root, env, encoding: "utf8" });
  const a = JSON.parse(cli("add", "art/a.html", "--size", "768x1024", "--x", "0", "--y", "0", "--json").stdout).node;
  const b = JSON.parse(cli("add", "--pending", "B", "--size", a.id, "--x", "2000", "--y", "0", "--json").stdout).node;
  assert.deepEqual(size(b), [768, 1024]);
  const bad = cli("add", "--pending", "C", "--size", "n_000000");
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /no node with that id/);
});
