import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { compactLayout } from "../dist/compact-layout.js";
import { clashes } from "../dist/layout.js";
import { apply, initBoard } from "../dist/store.js";

const heading = (id, y, size, x = 0) => ({ id, page: "main", kind: "text", style: "title", size, x, y, w: 600, h: 160 });
const image = (id, x, y, caption) => ({ id, page: "main", x, y, w: 1200, h: 820, caption });

function reviewPage() {
  const nodes = [heading("page", 0, "xxl")];
  const pairs = [];
  for (let i = 0; i < 6; i++) {
    const top = 1400 + 9600 * i;
    nodes.push(heading(`topic-${i}`, top, "l"));
    for (let j = 0; j < 4; j++) {
      const y = top + 900 + 1600 * j;
      const id = `${i}-${j}`;
      const title = heading(`round-${id}`, y, "s");
      const light = image(`light-${id}`, 0, y + 320, "Light");
      const dark = image(`dark-${id}`, 1280, y + 320, "Dark");
      nodes.push(title, light, dark);
      pairs.push([title, light, dark]);
    }
  }
  return { nodes, pairs };
}

test("layout balances long review pages and keeps comparison rounds intact", () => {
  const { nodes, pairs } = reviewPage();
  const layout = compactLayout([...nodes].reverse());
  const { before, after, placements } = layout;
  assert.ok(after.h < before.h / 2);
  assert.ok(after.w / after.h > 0.85 && after.w / after.h < 1.8);
  assert.equal(placements.length, nodes.length);
  const byId = new Map(placements.map((node) => [node.id, node]));
  assert.deepEqual([byId.get("page").x, byId.get("page").y], [0, 0]);
  for (const [title, light, dark] of pairs) {
    const [a, b, c] = [title, light, dark].map((node) => byId.get(node.id));
    assert.equal(a.x, b.x, "round title and its first option share a left edge");
    assert.ok(a.y < b.y);
    assert.equal(c.x - b.x, dark.x - light.x);
    assert.equal(c.y, b.y);
  }
  const laid = nodes.map((node) => {
    const { x, y } = byId.get(node.id);
    return { ...node, x, y };
  });
  for (const node of laid) assert.deepEqual(clashes(laid, node), [], node.id);
  assert.deepEqual(layout, compactLayout(nodes), "visual order is independent of creation order");
});

test("layout previews single-level pages and skips already arranged pages", () => {
  const a = heading("a", -180, "m", -200);
  const b = heading("b", 3000, "m", -200);
  const preview = compactLayout([a, b]);
  assert.deepEqual([preview.placements[0].x, preview.placements[0].y], [a.x, a.y]);
  assert.equal(compactLayout([a, { ...b, x: 1200 }]), null);
  assert.equal(compactLayout([a]), null);
});

test("freym layout reads the requested page without writing board data", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "freym-layout-"));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  initBoard(root);
  await apply(root, { op: "page-add", id: "review", title: "Review" });
  for (const text of ["Topic 1", "Round", "Topic 2"]) {
    await apply(root, { op: "add", kind: "text", text, size: "l", page: "review" });
  }
  const file = path.join(root, ".board", "board.json");
  const before = fs.readFileSync(file, "utf8");
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, "layout", ...args], { cwd: root, encoding: "utf8" });
  const round = JSON.parse(before).nodes.find((node) => node.text === "Round");
  const res = run("--page", "review", "--round", round.id, "--json");
  assert.equal(res.status, 0, res.stderr);
  const data = JSON.parse(res.stdout);
  assert.equal(data.page, "review");
  assert.equal(data.placements.length, 3);
  assert.equal(run("--page", "review", "--round", "missing").status, 1);
  assert.equal(run("--page", "missing").status, 2);
  assert.equal(fs.readFileSync(file, "utf8"), before);
});
