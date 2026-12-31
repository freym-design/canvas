import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { hasChrome } from "../dist/snapshot.js";
import { closeView, wideView, viewZoom, renderMarks, contextDir, marksLine, pinLine } from "../dist/context.js";
import { addComment } from "../dist/comments.js";
import { apply, initBoard, readBoard } from "../dist/store.js";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/cli.js");
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const project = () => {
  const root = tmp("board-pics-");
  initBoard(root);
  return root;
};

/** A PNG's pixels (8-bit RGB or RGBA, not interlaced: what Chrome writes). */
function png(file) {
  const b = fs.readFileSync(file);
  const w = b.readUInt32BE(16);
  const h = b.readUInt32BE(20);
  const ch = b[25] === 6 ? 4 : 3;
  const idat = [];
  for (let i = 8; i < b.length; ) {
    const len = b.readUInt32BE(i);
    if (b.toString("latin1", i + 4, i + 8) === "IDAT") idat.push(b.subarray(i + 8, i + 8 + len));
    i += len + 12;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const row = w * ch;
  const px = Buffer.alloc(row * h);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (row + 1)];
    for (let x = 0; x < row; x++) {
      const a = x >= ch ? px[y * row + x - ch] : 0;
      const up = y ? px[(y - 1) * row + x] : 0;
      const c = x >= ch && y ? px[(y - 1) * row + x - ch] : 0;
      const p = a + up - c;
      const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - up), Math.abs(p - c)];
      const add = f === 1 ? a : f === 2 ? up : f === 3 ? (a + up) >> 1 : f === 4 ? (pa <= pb && pa <= pc ? a : pb <= pc ? up : c) : 0;
      px[y * row + x] = raw[y * (row + 1) + 1 + x] + add;
    }
  }
  const at = (x, y) => [...px.subarray(y * row + x * ch, y * row + x * ch + 3)];
  const coral = (x, y) => at(x, y).every((v, i) => Math.abs(v - [217, 119, 87][i]) < 12);
  let n = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (coral(x, y)) n++;
  return { w, h, at, coral, corals: n };
}
const target = (root, id) => JSON.parse(fs.readFileSync(path.join(contextDir(root, id), "target.json"), "utf8"));
const pic = (root, id, name) => png(path.join(contextDir(root, id), name));

test("the part a picture shows comes from the place, not from the size of the node", () => {
  const page = { x: 0, y: 0, w: 1440, h: 21382 };
  const at = { x: 700, y: 15000, w: 0, h: 0 };
  assert.deepEqual(closeView(at, page), { x: 380, y: 14780, w: 640, h: 440 });
  assert.deepEqual(wideView(at, page), { x: 0, y: 14200, w: 1440, h: 1600 });
  // Near an edge the window moves in, it is not cut.
  assert.deepEqual(closeView({ x: 1430, y: 21370, w: 0, h: 0 }, page), { x: 800, y: 20942, w: 640, h: 440 });
  // A node that fits is shown whole; a small one larger; a long drawing keeps under 1600 px.
  const phone = { x: 0, y: 0, w: 402, h: 874 };
  assert.deepEqual(wideView({ x: 200, y: 400, w: 0, h: 0 }, phone), phone);
  assert.ok(viewZoom({ x: 0, y: 0, w: 300, h: 300 }) > 1.5);
  const v = closeView({ x: 100, y: 1000, w: 900, h: 9000 }, page);
  assert.ok(v.h * viewZoom(v) <= 1600 && v.w * viewZoom(v) <= 1600);
});

test("a pin on a very long page: a small sharp crop with the dot on the exact point", { skip: !hasChrome }, async () => {
  const root = project();
  const node = (await apply(root, { op: "add", src: "https://example.test/", title: "Long", w: 800, h: 20000 })).node;
  assert.ok(await renderMarks(root, "c_pin", node, [], null, [], { pin: { x: 0.25, y: 0.6 } }));
  const t = target(root, "c_pin");
  const crop = pic(root, "c_pin", "crop.png");
  const mark = pic(root, "c_pin", "mark.png");
  assert.ok(Math.max(crop.w, crop.h, mark.w, mark.h) <= 1600, `crop ${crop.w}×${crop.h}, mark ${mark.w}×${mark.h}`);
  assert.ok(crop.coral(t.point.x, t.point.y), "coral on the point");
  assert.ok(!crop.coral(t.point.x + 14, t.point.y), "a dot, not a disc");
  assert.ok(crop.corals < 1200, "a thin ring");
  // The point is where the pin is: 200, 12000 px of the page.
  assert.deepEqual([t.shows.crop.x + t.point.x, t.shows.crop.y + t.point.y], [200, 12000]);
});

test("the element under the pin: a thin frame round it, and the crop holds all of it; a whole section is no frame", { skip: !hasChrome }, async () => {
  const root = project();
  const node = (await apply(root, { op: "add", src: "https://example.test/", title: "Page", w: 1440, h: 900 })).node;
  const el = { x: 300, y: 200, w: 760, h: 120 };
  await renderMarks(root, "c_el", node, [], null, [], { pin: { x: 0.25, y: 0.25 }, el });
  const t = target(root, "c_el");
  assert.ok(t.frame);
  assert.ok(t.shows.crop.x <= 300 && t.shows.crop.x + t.shows.crop.w >= 1060, "the whole element");
  const crop = pic(root, "c_el", "crop.png");
  const y = t.point.y;
  const left = Array.from({ length: 12 }, (_, i) => 300 - t.shows.crop.x - 8 + i);
  assert.ok(left.some((x) => crop.coral(x, y)), "its left edge has the frame");
  await renderMarks(root, "c_big", node, [], null, [], { pin: { x: 0.25, y: 0.25 }, el: { x: 0, y: 0, w: 1440, h: 900 } });
  assert.equal(target(root, "c_big").frame, undefined);
});

test("a drawing beside its node is in the picture, over the node it lies on, with the dot of the pin", { skip: !hasChrome }, async () => {
  const root = project();
  const node = (await apply(root, { op: "add", src: "https://example.test/", title: "Page", w: 1000, h: 800, x: 1000, y: 0 })).node;
  const shot = (await apply(root, { op: "add", src: "https://example.test/2", title: "Photo", w: 300, h: 300, x: 500, y: 200 })).node;
  // A line at x 550–750 of the board: all of it is left of the node.
  const marks = [{ points: Array.from({ length: 21 }, (_, i) => [-0.45 + i * 0.01, 0.45, 0.6]) }];
  const pin = { x: 0.1, y: 0.5 };
  const near = { nodes: readBoard(root).nodes, baseOf: () => null };
  await renderMarks(root, "c_left", node, marks, null, [], { pin, near });
  const t = target(root, "c_left");
  const crop = pic(root, "c_left", "crop.png");
  assert.ok(crop.coral(t.point.x, t.point.y), "the dot");
  const on = (x, y) => [Math.round((x - t.shows.crop.x) * (crop.w / t.shows.crop.w)), Math.round((y - t.shows.crop.y) * (crop.h / t.shows.crop.h))];
  assert.ok(crop.coral(...on(-350, 360)), "the line, at its place on the board");
  assert.deepEqual(crop.at(...on(-350, 480)), [255, 255, 255], "over the photo's card");
  assert.deepEqual(crop.at(...on(-80, 360)), [250, 250, 250], "the empty canvas between the two");
  assert.equal(t.pastTheNode[0].ids[0], shot.id);
  // With nothing known round it, the node as before (a task's picture of one node).
  await renderMarks(root, "c_old", node, marks, null);
  assert.deepEqual(target(root, "c_old").shows.mark, { x: 0, y: 0, w: 1000, h: 800 });

  const line = marksLine(root, "c_left", marks, undefined, undefined, node, { in: "page", x: 100, y: 400, el: { sel: "#a > p", fx: 0, fy: 0, text: "Hello" } });
  assert.match(line, /marks: 1 stroke, left of the node → .*crop\.png \(the dot is the pin; wider: .*mark\.png\) · pin: x 100 y 400 px of the whole page, on #a > p "Hello"/);
});

test("the pen's line has the width of the picture: 4–8 px, on a page of 20,000 px too", { skip: !hasChrome }, async () => {
  const root = project();
  const node = (await apply(root, { op: "add", src: "https://example.test/", title: "Long", w: 1440, h: 20000 })).node;
  await renderMarks(root, "c_line", node, [{ points: Array.from({ length: 31 }, (_, i) => [0.3 + i * 0.01, 0.5, 0.6]) }], null);
  const t = target(root, "c_line");
  const crop = pic(root, "c_line", "crop.png");
  const x = Math.round((0.45 * 1440 - t.shows.crop.x) * (crop.w / t.shows.crop.w));
  let thick = 0;
  for (let y = 0; y < crop.h; y++) if (crop.coral(x, y)) thick++;
  assert.ok(thick >= 2 && thick <= 9, `${thick} px`);
});

test("a pin on a note: the words under it, and no empty picture", async () => {
  const root = project();
  const note = (await apply(root, { op: "add", kind: "text", style: "note", text: "# Plan\n\n- Buy the domain", x: 0, y: 0 })).node;
  const c = await addComment(root, note.id, "done?", "you", { send: true, pin: { x: 0.3, y: 0.4, el: { sel: "li under «Plan»", fx: 0.1, fy: 0.5, tag: "li", text: "Buy the domain" } } });
  assert.equal(c.pin.el.text, "Buy the domain");
  fs.mkdirSync(contextDir(root, c.id), { recursive: true });
  fs.writeFileSync(path.join(contextDir(root, c.id), "target.json"), JSON.stringify({ files: { mark: null, crop: null } }));
  assert.equal(pinLine(root, c.id, c.pin), ' · pin: x 30% y 40% of the node · element: li under «Plan» "Buy the domain"');
});

test("from the server: the dot is on the pin's own element, on a long page, and the line says so", { skip: !hasChrome, timeout: 90000 }, async () => {
  const root = project();
  fs.mkdirSync(path.join(root, "art"));
  fs.writeFileSync(path.join(root, "art/long.html"), `<!doctype html><style>body{margin:0;height:12000px;font:20px sans-serif}#buy{position:absolute;left:300px;top:9000px;width:200px;height:60px;background:#123456;color:#fff;border:0}</style><button id="buy">Buy it</button>`);
  const node = (await apply(root, { op: "add", src: "art/long.html", title: "Long", w: 900, h: 12000 })).node;
  // The px are 40 off (a line wrapped in another place in the user's window): the element decides.
  const c = await addComment(root, node.id, "coral", "you", { send: true, pin: { x: 450, y: 9085, el: { sel: "#buy", fx: 0.75, fy: 0.5, tag: "button", text: "Buy it" } } });
  const env = { ...process.env, BOARD_HOME: tmp("board-pics-home-") };
  const p = spawn(process.execPath, [CLI, "serve", "--foreground", "--port", "0"], { cwd: root, env, stdio: "ignore" });
  try {
    let base;
    for (let i = 0; i < 300 && !base; i++) {
      await new Promise((x) => setTimeout(x, 100));
      try {
        base = JSON.parse(fs.readFileSync(path.join(root, ".board/server.json"), "utf8")).url;
      } catch {}
    }
    assert.ok(base, "the server started");
    const r = await fetch(`${base}/api/comments`, { method: "POST", headers: { "content-type": "application/json", origin: base, "x-board": "1" }, body: JSON.stringify({ op: "move", ids: [c.id], nodeId: node.id, pin: c.pin }) });
    assert.equal(r.status, 200, await r.clone().text());
    const dir = contextDir(root, c.id);
    for (let i = 0; i < 300 && !fs.existsSync(path.join(dir, "drawn")); i++) await new Promise((x) => setTimeout(x, 200));
    const t = target(root, c.id);
    const crop = pic(root, c.id, "crop.png");
    assert.ok(t.frame, "the button has its frame");
    assert.deepEqual([t.shows.crop.x + t.point.x, t.shows.crop.y + t.point.y], [450, 9030], "on the button, not at the px");
    assert.ok(crop.coral(t.point.x, t.point.y));
    assert.deepEqual(crop.at(t.point.x + 30, t.point.y - 20), [0x12, 0x34, 0x56], "the button itself: a sharp part of the long page");
    const out = spawnSync(process.execPath, [CLI, "comments"], { cwd: root, encoding: "utf8", env }).stdout;
    assert.match(out, /crop\.png \(the dot is the exact point, the thin frame is the element under it; wider: \S+mark\.png\) · element: #buy "Buy it"/);
  } finally {
    p.kill();
  }
});
