// A comment's drawing that goes past its node: the points are kept, and the line
// names what each stroke marks on the board.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { apply, initBoard } from "../dist/store.js";
import { addComment, readComments } from "../dist/comments.js";
import { strokeTargets, leavesNode, sketchesOnNode, sketchesOverInfo, sketchesOverLine, renderMarks, pinPoint, contextDir } from "../dist/context.js";
import { hasChrome } from "../dist/snapshot.js";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/cli.js");

/** A circle around a box in board px, as node-space points of `node`. */
const circle = (node, b) => {
  const pts = [];
  for (let i = 0; i <= 24; i++) {
    const a = (i / 24) * 2 * Math.PI;
    const x = b.x + b.w / 2 + (b.w / 2 + 40) * Math.cos(a);
    const y = b.y + b.h / 2 + (b.h / 2 + 40) * Math.sin(a);
    pts.push([(x - node.x) / node.w, (y - node.y) / node.h, 0.5]);
  }
  return { points: pts };
};

test("a drawing past its node keeps its points, and the line names the nodes each stroke marks", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "board-draw-")));
  initBoard(root);
  fs.mkdirSync(path.join(root, "art"));
  for (const f of ["a", "b", "c", "d"]) fs.writeFileSync(path.join(root, "art", `${f}.html`), `<h1>${f}</h1>`);
  const { node: a } = await apply(root, { op: "add", src: "art/a.html", title: "Library", x: 0, y: 0, w: 1461, h: 940 });
  const { node: b } = await apply(root, { op: "add", src: "art/b.html", title: "Photo 3", x: 4500, y: 0, w: 960, h: 600 });
  const { node: c } = await apply(root, { op: "add", src: "art/c.html", title: "Photo 5", x: 7000, y: 0, w: 960, h: 600 });
  await apply(root, { op: "add", src: "art/d.html", title: "Far", x: 0, y: 5000, w: 960, h: 600 });
  // stroke 1 circles Photo 3; stroke 2 is a short line on Photo 5 (its middle on it)
  const line = { points: [[(7100 - a.x) / a.w, 100 / a.h, 0.5], [(7300 - a.x) / a.w, 120 / a.h, 0.5]] };
  const com = await addComment(root, a.id, "more like these (I will mark)", "you", { marks: [circle(a, b), line] });

  const kept = readComments(root).comments.find((x) => x.id === com.id).marks;
  assert.ok(Math.max(...kept[0].points.map((p) => p[0])) > 3.5, "the circle 4500 px right of the node is not cut to the edge");
  assert.ok(leavesNode(kept));

  const t = strokeTargets(a, kept, [a, b, c]);
  assert.deepEqual(
    t.map((x) => [x.stroke, x.how, x.ids[0]]),
    [
      [1, "circles", b.id],
      [2, "on", c.id],
    ],
  );

  const r = spawnSync(process.execPath, [CLI, "comments"], { cwd: root, encoding: "utf8" });
  assert.match(r.stdout, new RegExp(`past the node: stroke 1 circles ${b.id} "Photo 3"; stroke 2 on ${c.id} "Photo 5"`));

  // a drawing on the node itself says nothing more
  const own = await addComment(root, a.id, "this", "you", { marks: [{ points: [[0.2, 0.2, 0.5], [0.4, 0.3, 0.5]] }] });
  const r2 = spawnSync(process.execPath, [CLI, "comments"], { cwd: root, encoding: "utf8" });
  const ownLine = r2.stdout.split("\n").find((l) => l.startsWith(own.id));
  assert.doesNotMatch(ownLine, /past the node/);
  assert.ok(!leavesNode(readComments(root).comments.find((x) => x.id === own.id).marks));
});

test("a stroke that marks nothing names the nearest node and its distance", () => {
  const a = { id: "n_a", page: "p", x: 0, y: 0, w: 1000, h: 1000, title: "A" };
  const z = { id: "n_z", page: "p", x: 5000, y: 0, w: 500, h: 500, title: "Z" };
  const other = { id: "n_o", page: "q", x: 3000, y: 0, w: 500, h: 500, title: "other page" };
  const t = strokeTargets(a, [{ points: [[3, 0.1, 0.5], [3.1, 0.2, 0.5]] }], [a, z, other]);
  assert.equal(t[0].how, "near");
  // the stroke's middle is at x 3050: 1950 px from Z, 2050 px from A; the node on another page does not count
  assert.equal(t[0].ids[0], "n_z");
  assert.equal(t[0].px, 1950);
});

test("sketch nodes overlapping a target node are surfaced in comments, tasks, and rendered context", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "board-sketch-over-")));
  initBoard(root);
  fs.mkdirSync(path.join(root, "art"));
  fs.writeFileSync(path.join(root, "art/hero.html"), "<h1>Hero</h1>");
  const { node: hero } = await apply(root, { op: "add", src: "art/hero.html", title: "Hero", x: 100, y: 200, w: 1000, h: 600 });
  const { node: sk } = await apply(root, {
    op: "add",
    kind: "sketch",
    title: "Napkin",
    x: 400,
    y: 440,
    strokes: [{ points: [[0, 0, 0.5], [300, 180, 0.5], [0, 180, 0.5], [0, 0, 0.5]] }],
  });
  const { node: far } = await apply(root, {
    op: "add",
    kind: "sketch",
    title: "Far",
    x: 2000,
    y: 200,
    strokes: [{ points: [[0, 0, 0.5], [80, 80, 0.5]] }],
  });
  // Edge-touching only (0 px overlap) is ignored
  const { node: edge } = await apply(root, {
    op: "add",
    kind: "sketch",
    title: "Edge",
    x: 1100,
    y: 200,
    strokes: [{ points: [[0, 0, 0.5], [80, 80, 0.5]] }],
  });
  const all = [hero, sk, far, edge];
  assert.deepEqual(sketchesOnNode(hero, all).map((n) => n.id), [sk.id]);
  assert.deepEqual(sketchesOnNode(sk, all), [], "sketch-on-sketch does not list itself");
  const info = sketchesOverInfo(root, hero, all);
  assert.equal(info.length, 1);
  assert.equal(info[0].id, sk.id);
  assert.equal(info[0].svg, `.board/sketches/${sk.id}.svg`);
  assert.equal(info[0].px.x, 300);
  assert.equal(info[0].px.y, 240);
  assert.match(sketchesOverLine(root, hero, all), new RegExp(`sketch on node: ${sk.id} "Napkin"`));

  // Comment on hero (with pin inside the sketch) & task mentioning @hero both report the sketch
  const com = await addComment(root, hero.id, "apply this sketch", "you", { pin: { x: 450, y: 300 } });
  const task = await addComment(root, null, "apply sketch to @Hero", "you", { page: "main", send: true, task: { nodes: [hero.id] } });
  const txt = spawnSync(process.execPath, [CLI, "comments"], { cwd: root, encoding: "utf8" }).stdout;
  const comLine = txt.split("\n").find((l) => l.startsWith(com.id));
  const taskLine = txt.split("\n").find((l) => l.startsWith(task.id));
  assert.match(comLine, new RegExp(`sketch on node: ${sk.id} "Napkin"`));
  assert.match(taskLine, new RegExp(`sketch on node: ${sk.id} "Napkin" on ${hero.id}`));

  const json = JSON.parse(spawnSync(process.execPath, [CLI, "comments", "--json"], { cwd: root, encoding: "utf8" }).stdout);
  const jc = json.comments.find((x) => x.comment.id === com.id);
  const jt = json.comments.find((x) => x.comment.id === task.id);
  assert.equal(jc.sketchesOver?.[0]?.id, sk.id);
  assert.equal(jt.sketchesOver?.[0]?.id, sk.id);
  assert.equal(jt.sketchesOver?.[0]?.onNode, hero.id);

  // When Chrome is available (and not disabled via BOARD_CHROME=/nonexistent), renderMarks composites
  // the sketch and writes sketchesOver into target.json while cleaning up temp copies.
  if (hasChrome) {
    const ok = await renderMarks(root, com.id, hero, [], null, [sk], { pin: pinPoint(com.pin, hero.w, hero.h) });
    assert.equal(ok, true);
    const dir = contextDir(root, com.id);
    assert.ok(fs.existsSync(path.join(dir, "mark.png")));
    assert.ok(fs.existsSync(path.join(dir, "crop.png")));
    const target = JSON.parse(fs.readFileSync(path.join(dir, "target.json"), "utf8"));
    assert.equal(target.sketchesOver?.[0]?.id, sk.id);
    assert.equal(fs.readdirSync(dir).some((f) => f.startsWith("sketch-")), false, "temp sketch copies removed");
  }
});
