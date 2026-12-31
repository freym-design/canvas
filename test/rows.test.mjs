// A round inside a card: --under, the adds after it, freym move. Runs against dist/.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { apply, initBoard, readBoard } from "../dist/store.js";
import { clashes, footOf, GAP, CAPTION_ZONE, PH_ZONE } from "../dist/layout.js";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/cli.js");

function project() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "board-rows-")));
  initBoard(root);
  fs.mkdirSync(path.join(root, "art"));
  fs.writeFileSync(path.join(root, "art", "a.html"), "<h1>a</h1>");
  return root;
}

function run(root, args) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { cwd: root, env: { ...process.env, BOARD_HOME: root } });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", (code) => resolve({ code, out }));
  });
}

// Desktop-wide nodes: 4 fit in a row of 6000 px (MAX_ROW_W), the 5th starts a second line.
const add = async (root, extra = {}) => (await apply(root, { op: "add", src: "art/a.html", w: 1280, h: 100, page: "main", ...extra })).node;
const X = [0, 1360, 2720, 4080];
const title = async (root, text, extra = {}) => (await apply(root, { op: "add", kind: "text", text, page: "main", ...extra })).node;
const get = (root, id) => readBoard(root).nodes.find((n) => n.id === id);
const noClash = (root) => {
  const nodes = readBoard(root).nodes;
  for (const n of nodes) assert.deepEqual(clashes(nodes, n).map((m) => m.id), [], `${n.id} "${n.title}" touches another node`);
};

async function twoCards(root) {
  const t1 = await title(root, "1 · Comment box");
  const one = [];
  for (let i = 0; i < 4; i++) one.push(await add(root));
  const t2 = await title(root, "2 · Corner pill");
  const two = [await add(root), await add(root)];
  return { t1, one, t2, two };
}

test("--under: a round inside a card is a new row under it, and card 2 moves down", async () => {
  const root = project();
  const { one, t2, two } = await twoCards(root);
  const gapBefore = t2.y - (one[0].y + one[0].h);

  const r = await apply(root, { op: "add", kind: "text", text: "Design · without the title", under: one[3].id });
  const t = r.node;
  assert.equal(t.page, "main");
  assert.equal(t.x, 0, "from the row's left edge");
  assert.equal(t.y, one[0].y + one[0].h + GAP * 2, "two gaps under a row of nodes");
  assert.deepEqual(r.pushed.ids.sort(), [t2.id, ...two.map((n) => n.id)].sort(), "card 2 moves, card 1 does not");
  assert.equal(get(root, t2.id).y - (t.y + t.h), gapBefore, "the gap under the new row is the gap that was there");
  assert.ok(get(root, t2.id).movedAt, "a pushed node says it moved");
  assert.equal(get(root, one[0].id).y, one[0].y);

  const round = [];
  for (let i = 0; i < 5; i++) round.push(await add(root));
  assert.deepEqual(round.slice(0, 4).map((n) => [n.x, n.y]), X.map((x) => [x, t.y + t.h + GAP * 2]));
  assert.deepEqual([round[4].x, round[4].y], [0, round[0].y + round[0].h + GAP], "the 5th starts a row right under the round");
  const last = get(root, round[4].id);
  assert.equal(get(root, t2.id).y - (last.y + last.h), gapBefore, "card 2 stays under the round, the same gap");
  noClash(root);

  // A new title with no --under still starts a new card at the end of the page.
  const t3 = await title(root, "3 · Thread");
  assert.ok(t3.y > get(root, two[0].id).y);
});

test("at the end of the page nothing moves: the old placement", async () => {
  const root = project();
  const { t2, two } = await twoCards(root);
  const r = await apply(root, { op: "add", src: "art/a.html", w: 200, h: 100 });
  assert.equal(r.pushed, undefined);
  assert.deepEqual([r.node.x, r.node.y], [two[1].x + two[1].w + GAP, two[1].y]);
  assert.equal(get(root, t2.id).y, t2.y);
});

test("a node the agent placed by hand in a full row: the next add goes under it and makes room", async () => {
  const root = project();
  const { one, t2 } = await twoCards(root);
  await add(root, { x: 4 * 1360, y: one[0].y });
  const next = await add(root);
  assert.deepEqual([next.x, next.y], [0, one[0].y + one[0].h + GAP], "a new row under the row, not at the end of the page");
  assert.ok(get(root, t2.id).y > next.y + next.h);
  noClash(root);
});

test("freym move: a long row becomes rounds, one row each", async () => {
  const root = project();
  const t1 = await title(root, "1");
  const row = [];
  for (let i = 0; i < 4; i++) row.push(await add(root));
  for (let i = 0; i < 3; i++) row.push(await add(root, { x: (4 + i) * 1360, y: row[0].y })); // a later round, by hand
  const t2 = await title(root, "2");
  const below = await add(root);

  const head = await apply(root, { op: "add", kind: "text", text: "Design · round 2", under: row[0].id });
  // The row's own nodes do not move for a title under them.
  assert.equal(get(root, row[6].id).y, row[0].y);
  const r = await apply(root, { op: "move", ids: [row[4].id, row[5].id, row[6].id], under: head.node.id });
  assert.deepEqual(r.nodes.map((n) => [n.x, n.y]), X.slice(0, 3).map((x) => [x, head.node.y + head.node.h + GAP * 2]));
  assert.ok(r.nodes.every((n) => n.movedAt));
  assert.ok(get(root, t2.id).y > r.nodes[0].y + r.nodes[0].h, "card 2 moved under the new row");
  assert.ok(get(root, below.id).y > get(root, t2.id).y);
  assert.equal(get(root, t1.id).y, t1.y);
  noClash(root);

  // The round's title is still the newest node: the next add goes on from its row, never between them.
  const after = await add(root);
  assert.deepEqual([after.x, after.y], [4080, r.nodes[0].y], "next to the moved row");
  const fifth = await add(root);
  assert.deepEqual([fifth.x, fifth.y], [0, r.nodes[0].y + r.nodes[0].h + GAP], "then a row under it");
  assert.equal(get(root, row[4].id).y, r.nodes[0].y, "the moved row stays under its title");
  noClash(root);

  await assert.rejects(apply(root, { op: "move", ids: [row[0].id], under: row[0].id }), { code: 1 });
  await assert.rejects(apply(root, { op: "move", ids: [row[0].id, row[0].id], under: t2.id }), { code: 1 });
  await assert.rejects(apply(root, { op: "move", ids: ["n_nope"], under: t2.id }), { code: 2 });
});

test("freym move: a row past 6000 px goes on in a second line, and the page under it makes room", async () => {
  const root = project();
  const { one, t2 } = await twoCards(root);
  const extra = [];
  for (let i = 0; i < 6; i++) extra.push(await add(root, { x: 20000 + i * 1360, y: -5000 })); // somewhere far off
  const head = (await apply(root, { op: "add", kind: "text", text: "Design · 2", under: one[0].id })).node;
  const r = await apply(root, { op: "move", ids: extra.map((n) => n.id), under: head.id });
  const top = head.y + head.h + GAP * 2;
  assert.deepEqual(r.nodes.map((n) => [n.x, n.y]), [...X.map((x) => [x, top]), [0, top + 100 + GAP], [1360, top + 100 + GAP]]);
  assert.ok(get(root, t2.id).y > top + 100 + GAP + 100, "card 2 is under both lines");
  noClash(root);
});

test("a comment on the empty canvas under the new row moves with it; one above stays", async () => {
  const root = project();
  const { one, t2 } = await twoCards(root);
  const file = path.join(root, ".board", "comments.json");
  const at = (y) => ({ page: "main", pin: { in: "canvas", x: 10, y }, text: "here", by: "you", at: "2026-12-01T00:00:00Z", status: "open", replies: [] });
  const under = { id: "c_under", ...at(t2.y + 20), marks: [{ points: [[10, t2.y + 30, 0.5]] }] };
  const above = { id: "c_above", ...at(one[0].y + 10) };
  const onNode = { id: "c_node", nodeId: t2.id, pin: { in: "node", x: 0.5, y: 0.5 }, text: "x", by: "you", at: "2026-12-01T00:00:00Z", status: "open", replies: [] };
  fs.writeFileSync(file, JSON.stringify({ version: 1, comments: [under, above, onNode] }));

  const r = await apply(root, { op: "add", kind: "text", text: "Design · 2", under: one[0].id });
  const after = JSON.parse(fs.readFileSync(file, "utf8")).comments;
  const byId = Object.fromEntries(after.map((c) => [c.id, c]));
  assert.equal(byId.c_under.pin.y, t2.y + 20 + r.pushed.dy);
  assert.equal(byId.c_under.marks[0].points[0][1], t2.y + 30 + r.pushed.dy);
  assert.equal(byId.c_above.pin.y, one[0].y + 10);
  assert.deepEqual(byId.c_node.pin, onNode.pin, "a pin on a node is the node's: it moves with it");
});

test("CLI: --under and move print what moved; --under refuses --x/--y and another page", async () => {
  const root = project();
  const { one, t2 } = await twoCards(root);
  const r = await run(root, ["text", "Design · 2", "--under", one[3].id, "--json"]);
  assert.equal(r.code, 0, r.out);
  const j = JSON.parse(r.out);
  assert.ok(j.pushed.ids.includes(t2.id));
  const plain = await run(root, ["text", "Design · 3", "--under", one[3].id]);
  assert.match(plain.out, /made room: \d+ nodes under it moved down \d+ px/);

  assert.equal((await run(root, ["text", "x", "--under", one[0].id, "--x", "5", "--y", "5"])).code, 1);
  await apply(root, { op: "page-add", title: "Other", id: "other" });
  assert.equal((await run(root, ["text", "x", "--under", one[0].id, "--page", "other"])).code, 1);

  const m = await run(root, ["move", one[2].id, one[3].id, "--under", j.node.id]);
  assert.equal(m.code, 0, m.out);
  assert.match(m.out, /^moved /);
  assert.equal((await run(root, ["move", one[0].id])).code, 1, "move needs --under");
  // A node put at the end of a row by hand, past 6000 px: a warning says what to do.
  const far = await run(root, ["add", "art/a.html", "--w", "1280", "--h", "100", "--page", "main", "--x", String(4 * 1360), "--y", String(one[0].y)]);
  assert.match(far.out, /makes its row \d+ px wide \(more than 6000\)/);
  noClash(root);
});

test("a placeholder's words under it: --under and the adds after it keep their room; the row under it does not touch them", async () => {
  const root = project();
  const { one, t2 } = await twoCards(root);
  const gapBefore = t2.y - (one[0].y + one[0].h);
  const ph = async (extra = {}) => (await apply(root, { op: "add", state: "pending", title: "Hero", brief: "dark, one photo", agent: "claude", w: 800, h: 500, page: "main", ...extra })).node;

  const first = await ph({ under: one[3].id });
  assert.equal(first.y, one[0].y + one[0].h + GAP, "one gap under the row");
  assert.equal(get(root, t2.id).y - (first.y + first.h + PH_ZONE), gapBefore, "card 2 starts under the words, the same gap");
  // The next ones go on in that row; one with a caption too keeps room for both.
  const second = await ph();
  const third = await ph({ caption: "{tag: B} the product in the middle" });
  assert.equal(second.y, first.y);
  assert.equal(third.y, first.y);
  noClash(root);

  // A failed one keeps its words (the reason); one that got its file has none.
  await apply(root, { op: "set", id: second.id, state: "failed", error: "the model refused the prompt" });
  assert.equal(footOf(get(root, second.id)), PH_ZONE);
  await apply(root, { op: "set", id: first.id, src: "art/a.html" });
  assert.equal(footOf(get(root, first.id)), 0);
  assert.equal(footOf(get(root, third.id)), CAPTION_ZONE + PH_ZONE);

  // A title at the end of the page goes under the words of a last-row placeholder.
  const end = await ph({ x: 0, y: 5000 });
  const t3 = await title(root, "3 · Thread");
  assert.equal(t3.y, end.y + end.h + PH_ZONE + GAP * 2);
});
