// Board file v2: pages, text nodes, placeholders (platform plan step 1); sections removed .
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { apply, initBoard, readBoard } from "../dist/store.js";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/cli.js");

function project() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "board-v2-")));
  initBoard(root);
  fs.mkdirSync(path.join(root, "art"));
  fs.writeFileSync(path.join(root, "art", "a.html"), "<h1>a</h1>");
  return root;
}

function run(root, args) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { cwd: root });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => resolve({ code, out, err, json: () => JSON.parse(out) }));
  });
}

test("a v1 file reads as page main; a read never writes; the first op keeps a backup once", async () => {
  const root = project();
  const file = path.join(root, ".board", "board.json");
  fs.writeFileSync(path.join(root, ".board", ".gitignore"), "server.json\n*.lock\n*.tmp\n"); // as an old board has it
  const v1 = JSON.stringify({ version: 1, nodes: [{ id: "n_aaaaaa", src: "art/a.html", title: "a", x: 0, y: 0, w: 1280, h: 800, createdAt: "2026-11-01T00:00:00.000Z" }] }, null, 2) + "\n";
  fs.writeFileSync(file, v1);
  const b = readBoard(root);
  assert.deepEqual(b.pages, [{ id: "main", title: "Main" }]);
  assert.equal(b.nodes[0].page, "main");
  assert.equal(fs.readFileSync(file, "utf8"), v1, "a read leaves the file as it is");
  assert.equal((await run(root, ["list", "--json"])).code, 0);
  assert.equal(fs.readFileSync(file, "utf8"), v1, "a CLI read leaves the file as it is");

  await apply(root, { op: "set", id: "n_aaaaaa", x: 10 });
  const disk = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(disk.version, 2);
  assert.equal(disk.nodes[0].page, "main");
  const bak = path.join(root, ".board", "board.v1.bak.json");
  assert.equal(fs.readFileSync(bak, "utf8"), v1, "the backup holds the v1 bytes");
  assert.match(fs.readFileSync(path.join(root, ".board", ".gitignore"), "utf8"), /board\.v1\.bak\.json/, "the backup is git-ignored");
  await apply(root, { op: "set", id: "n_aaaaaa", x: 20 });
  assert.equal(fs.readFileSync(bak, "utf8"), v1, "a later op never overwrites the backup");
});

test("pages: slug ids, a random id for a non-Latin title, rename, order, safe remove", async () => {
  const root = project();
  const a = (await apply(root, { op: "page-add", title: "Hero research" })).page;
  const b = (await apply(root, { op: "page-add", title: "Hero research" })).page;
  const c = (await apply(root, { op: "page-add", title: "Логотип" })).page;
  assert.equal(a.id, "hero-research");
  assert.equal(b.id, "hero-research-2");
  assert.match(c.id, /^p-[0-9a-f]{6}$/);
  assert.equal(c.title, "Логотип");
  await apply(root, { op: "page-set", id: c.id, title: "Logo", index: 0 });
  assert.deepEqual(readBoard(root).pages.map((p) => p.title), ["Logo", "Main", "Hero research", "Hero research"]);

  await apply(root, { op: "add", src: "art/a.html", page: a.id });
  await assert.rejects(apply(root, { op: "page-rm", id: a.id }), { code: 1 }, "a page with nodes is not removed");
  await assert.rejects(apply(root, { op: "add", src: "art/a.html", page: "nope" }), { code: 2 });
  await apply(root, { op: "page-rm", id: b.id });
  assert.equal(readBoard(root).pages.length, 3);

  const solo = project();
  await assert.rejects(apply(solo, { op: "page-rm", id: "main" }), { code: 1 }, "the last page stays");
});

test("pages: archive and restore, the last active page stays, remove with its nodes", async () => {
  const root = project();
  const a = (await apply(root, { op: "page-add", title: "Round 1" })).page;
  const b = (await apply(root, { op: "page-add", title: "Round 2" })).page;
  await apply(root, { op: "add", src: "art/a.html", page: a.id });
  await apply(root, { op: "add", kind: "text", text: "Hero", page: a.id });
  await apply(root, { op: "add", src: "art/a.html", page: b.id });

  assert.equal((await apply(root, { op: "page-set", id: "main", archived: true })).page.archived, true);
  assert.equal(readBoard(root).pages[0].archived, true, "kept on disk");
  // a new node with no page goes to the first page that is not archived
  assert.equal((await apply(root, { op: "add", kind: "text", text: "Loose" })).node.page, a.id);
  await apply(root, { op: "page-set", id: a.id, archived: true });
  await assert.rejects(apply(root, { op: "page-set", id: b.id, archived: true }), { code: 1 }, "the last active page is not archived");
  await assert.rejects(apply(root, { op: "page-rm", id: b.id, nodes: true }), { code: 1 }, "nor removed");
  await assert.rejects(apply(root, { op: "page-set", id: b.id, archived: "yes" }), { code: 1 });
  await apply(root, { op: "page-set", id: "main", archived: false });
  assert.ok(!("archived" in readBoard(root).pages[0]), "restore removes the key");

  // the order holds archived pages too: an index is a place in the whole list
  await apply(root, { op: "page-set", id: b.id, index: 0 });
  assert.deepEqual(readBoard(root).pages.map((p) => p.id), [b.id, "main", a.id]);

  await assert.rejects(apply(root, { op: "page-rm", id: a.id }), { code: 1 }, "nodes: true is needed for a page with nodes");
  const before = readBoard(root).nodes.length;
  await apply(root, { op: "page-rm", id: a.id, nodes: true });
  const after = readBoard(root);
  assert.deepEqual(after.pages.map((p) => p.id), [b.id, "main"]);
  assert.equal(after.nodes.length, before - 3, "its 3 nodes went with it");
  assert.ok(after.nodes.every((n) => n.page !== a.id));
  assert.ok(fs.existsSync(path.join(root, "art", "a.html")), "the files stay");
});

test("old sections: a read drops them and writes nothing; the next op writes a clean file", async () => {
  const root = project();
  const file = path.join(root, ".board", "board.json");
  const old = JSON.stringify({
    version: 2,
    pages: [{ id: "main", title: "Main" }],
    sections: [{ id: "s_aaaaaa", page: "main", title: "Hero", x: 0, y: 0, w: 1600, h: 1000, createdAt: "2026-11-23T00:00:00.000Z" }],
    nodes: [{ id: "n_aaaaaa", page: "main", section: "s_aaaaaa", src: "art/a.html", title: "a", x: 60, y: 140, w: 1280, h: 800, createdAt: "2026-11-23T00:00:00.000Z" }],
  }, null, 2) + "\n";
  fs.writeFileSync(file, old);
  const b = readBoard(root);
  assert.equal(b.sections, undefined);
  assert.equal(b.nodes[0].section, undefined);
  assert.deepEqual([b.nodes[0].x, b.nodes[0].y], [60, 140], "the node stays where it was");
  assert.equal(fs.readFileSync(file, "utf8"), old, "a read leaves the file as it is");

  await apply(root, { op: "set", id: "n_aaaaaa", x: 100 });
  const disk = fs.readFileSync(file, "utf8");
  assert.ok(!disk.includes("section"), "the next write has no sections");
  assert.equal(JSON.parse(disk).nodes[0].x, 100);
  await assert.rejects(apply(root, { op: "section-add", title: "x" }), { code: 1 }, "the section ops are gone");
});

test("free flow: a title starts a new row under everything, the next node goes under it, then a row", async () => {
  const root = project();
  const a = (await apply(root, { op: "add", src: "art/a.html" })).node;
  const b = (await apply(root, { op: "add", src: "art/a.html" })).node;
  assert.deepEqual([a.x, a.y, b.x, b.y], [0, 0, 1360, 0], "nodes go in a row");
  const t = (await apply(root, { op: "add", kind: "text", text: "Hero research" })).node;
  assert.deepEqual([t.x, t.y], [0, 800 + 160], "a title starts a new row under everything");
  const c = (await apply(root, { op: "add", src: "art/a.html" })).node;
  assert.deepEqual([c.x, c.y], [0, t.y + t.h + 160], "the node after a title goes under it, clear of the node label");
  const d = (await apply(root, { op: "add", src: "art/a.html" })).node;
  assert.deepEqual([d.x, d.y], [1360, c.y], "the next one goes next to it");
  const n = (await apply(root, { op: "add", kind: "text", text: "a note", style: "note" })).node;
  assert.equal(n.y, c.y, "a note goes in the row like a node");
});

test("text nodes and placeholders", async () => {
  const root = project();
  const t = (await apply(root, { op: "add", kind: "text", text: "Hero research\nsecond line" })).node;
  assert.equal(t.kind, "text");
  assert.equal(t.src, undefined);
  assert.equal(t.title, "Hero research");
  assert.ok(t.w > 0 && t.h > 0, "a title box is estimated from its text");
  await apply(root, { op: "set", id: t.id, text: "Brand" });
  assert.equal(readBoard(root).nodes[0].text, "Brand");
  await assert.rejects(apply(root, { op: "set", id: t.id, text: "  " }), { code: 1 });
  await assert.rejects(apply(root, { op: "set", id: t.id, src: "art/a.html" }), { code: 1 });
  await assert.rejects(apply(root, { op: "add", kind: "text", text: "" }), { code: 1 });

  const p = (await apply(root, { op: "add", state: "pending", title: "Hero · 2", brief: "dark", agent: "claude" })).node;
  assert.deepEqual([p.state, p.src, p.brief, p.agent], ["pending", undefined, "dark", "claude"]);
  await assert.rejects(apply(root, { op: "add", state: "pending", src: "art/a.html" }), { code: 1 });
  await assert.rejects(apply(root, { op: "set", id: p.id, state: null }), { code: 1 }, "no src yet");
  await apply(root, { op: "set", id: p.id, state: "failed", error: "the model refused" });
  assert.deepEqual([readBoard(root).nodes[1].state, readBoard(root).nodes[1].error], ["failed", "the model refused"]);
  await apply(root, { op: "set", id: p.id, src: "art/a.html" });
  const ready = readBoard(root).nodes[1];
  assert.deepEqual([ready.state, ready.error, ready.src], [undefined, undefined, "art/a.html"]);
});

test("title sizes: s…xxl, the box follows the font, m is the default, a note has no size", async () => {
  const root = project();
  const m = (await apply(root, { op: "add", kind: "text", text: "Hero research" })).node;
  assert.equal(m.size, undefined, "no size = m");
  const xl = (await apply(root, { op: "add", kind: "text", text: "Hero research", size: "xl", x: 0, y: 5000, w: 50, h: 50 })).node;
  assert.equal(xl.size, "xl");
  assert.ok(Math.abs(xl.w / m.w - 4) < 0.1 && Math.abs(xl.h / m.h - 4) < 0.2, `xl is 4x m (${m.w}x${m.h} → ${xl.w}x${xl.h}); w/h of a title are ignored`);
  await apply(root, { op: "set", id: m.id, size: "xxl" });
  const big = readBoard(root).nodes.find((n) => n.id === m.id);
  assert.ok(big.w > 8 * m.w * 0.95, "a size change grows the box");
  await apply(root, { op: "set", id: m.id, size: "m" });
  assert.equal(readBoard(root).nodes.find((n) => n.id === m.id).size, undefined, "m is stored as no size");
  await assert.rejects(apply(root, { op: "set", id: m.id, size: "huge" }), { code: 1 });
  const note = (await apply(root, { op: "add", kind: "text", text: "a note", style: "note" })).node;
  await assert.rejects(apply(root, { op: "set", id: note.id, size: "l" }), { code: 1 });
  await assert.rejects(apply(root, { op: "add", kind: "text", text: "n", style: "note", size: "l" }), { code: 1 });
  const page = (await apply(root, { op: "add", src: "art/a.html" })).node;
  await assert.rejects(apply(root, { op: "set", id: page.id, size: "l" }), { code: 1 });
  await apply(root, { op: "set", id: xl.id, style: "note" });
  const n2 = readBoard(root).nodes.find((n) => n.id === xl.id);
  assert.deepEqual([n2.size, n2.w], [undefined, 720], "a title that becomes a note loses its size and gets a note's width");
  assert.ok(n2.h >= 80 && n2.h < 200, `its height follows its one line of text (${n2.h})`);

  // CLI: --size of a title on text and set; a frame --size still works on a page
  const t = (await run(root, ["text", "Brand", "--size", "L", "--json"])).json().node;
  assert.equal(t.size, "l");
  assert.equal((await run(root, ["set", t.id, "--size", "xxl", "--json"])).json().node.size, "xxl");
  assert.equal((await run(root, ["set", page.id, "--size", "mobile", "--json"])).json().node.w, 390);
  assert.equal((await run(root, ["set", page.id, "--size", "xl"])).code, 1, "a page has no title size");
});

test("the canvas can set a title size over /api/ops (allowlist); no section op", async () => {
  const root = project();
  const t = (await apply(root, { op: "add", kind: "text", text: "Hero" })).node;
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "board-home-")));
  const srv = spawn(process.execPath, [CLI, "serve", "--foreground", "--port", "0"], { cwd: root, env: { ...process.env, BOARD_HOME: home } });
  try {
    let info;
    for (let i = 0; i < 300 && !info; i++) {
      await new Promise((r) => setTimeout(r, 100));
      try {
        info = JSON.parse(fs.readFileSync(path.join(root, ".board", "server.json"), "utf8"));
      } catch {}
    }
    const base = info.url;
    const post = (op) =>
      fetch(base + "/api/ops", { method: "POST", headers: { "Content-Type": "application/json", Origin: base }, body: JSON.stringify(op) });
    const r = await post({ op: "set", id: t.id, size: "xl" });
    assert.equal(r.status, 200);
    assert.equal(readBoard(root).nodes[0].size, "xl");
    assert.equal((await post({ op: "set", id: t.id, title: "  Hero v2  " })).status, 200);
    assert.equal(readBoard(root).nodes[0].title, "Hero v2");
    assert.equal((await post({ op: "set", id: t.id, title: "   " })).status, 200);
    assert.equal(readBoard(root).nodes[0].title, "Hero v2", "blank title keeps the old one");
    assert.equal((await post({ op: "set", id: t.id, size: "giant" })).status, 400);
    assert.equal((await post({ op: "section-add", title: "x" })).status, 400, "no section op");
    // pages: archive, order and a remove with nodes pass the allowlist
    await post({ op: "page-add", title: "Two" });
    assert.equal((await post({ op: "page-set", id: "main", archived: true })).status, 200);
    assert.equal(readBoard(root).pages.find((p) => p.id === "main").archived, true);
    assert.equal((await post({ op: "page-set", id: "two", index: 0 })).status, 200);
    assert.deepEqual(readBoard(root).pages.map((p) => p.id), ["two", "main"]);
    assert.equal((await post({ op: "page-set", id: "main", archived: false })).status, 200);
    assert.equal((await post({ op: "page-rm", id: "main" })).status, 400, "a page with nodes needs nodes: true");
    const rm = await (await post({ op: "page-rm", id: "main", nodes: true })).json();
    assert.equal(rm.ok, true);
    assert.deepEqual(rm.board.pages.map((p) => p.id), ["two"], "the answer holds the new board");
    assert.equal(readBoard(root).nodes.length, 0);
  } finally {
    srv.kill();
  }
});

test("CLI: pages, text, placeholders; JSON output; usage errors", async () => {
  const root = project();
  const page = (await run(root, ["page", "add", "Brand", "--json"])).json().page;
  assert.equal(page.id, "brand");
  const ph = (await run(root, ["add", "--pending", "Mark 1", "--page", "brand", "--brief", "a check mark", "--json"])).json().node;
  assert.deepEqual([ph.state, ph.page], ["pending", "brand"]);
  const txt = (await run(root, ["text", "Logo round 1", "--style", "note", "--page", "brand", "--json"])).json().node;
  assert.deepEqual([txt.kind, txt.style, txt.page], ["text", "note", "brand"]);
  const done = (await run(root, ["set", ph.id, "--src", "art/a.html", "--json"])).json().node;
  assert.equal(done.state, undefined);
  const fail = await run(root, ["set", txt.id, "--failed", "x", "--json"]);
  assert.equal(fail.code, 1);
  assert.equal((await run(root, ["add", "--pending", "X", "art/a.html"])).code, 1, "a placeholder with a file is a usage error");
  const pages = (await run(root, ["pages", "--json"])).json().pages;
  assert.deepEqual(pages.map((p) => [p.id, p.nodes]), [["main", 0], ["brand", 2]]);
  const list = (await run(root, ["list", "--page", "brand", "--json"])).json().nodes;
  assert.equal(list.length, 2);
  const human = await run(root, ["list"]);
  assert.match(human.out, /\(note\)/);
  assert.equal((await run(root, ["section", "add", "Logo"])).code, 1, "sections are gone");
  assert.equal((await run(root, ["add", "art/a.html", "--section", "s_aaaaaa"])).code, 1, "--section is gone");
  assert.equal((await run(root, ["page", "rm", "brand"])).code, 1, "a page with nodes stays");
  assert.match((await run(root, ["page", "set", "main", "--archive"])).out, /archived page main/);
  assert.match((await run(root, ["pages"])).out, /^main\tMain\t0 nodes\tarchived$/m);
  assert.equal((await run(root, ["page", "set", "main", "--archive", "--unarchive"])).code, 1);
  assert.equal((await run(root, ["page", "set", "main", "--unarchive"])).code, 0);
  assert.equal((await run(root, ["pages", "--json"])).json().pages[0].archived, undefined);
  assert.equal((await run(root, ["page", "rm", "brand", "--nodes"])).code, 0, "--nodes removes it with its nodes");
  assert.deepEqual((await run(root, ["list", "--json"])).json().nodes, []);
  const help = (await run(root, ["agent-help"])).out;
  assert.match(help, /freym watch/);
});

test("progress: only for a pending placeholder, a safe id, cleared when the placeholder ends", async () => {
  const { writeProgress, readProgress } = await import("../dist/store.js");
  const root = project();
  const p = (await apply(root, { op: "add", state: "pending", title: "Hero" })).node;
  const q = (await apply(root, { op: "add", state: "pending", title: "Hero 2" })).node;
  const ready = (await apply(root, { op: "add", src: "art/a.html" })).node;
  const file = (id) => path.join(root, ".board", "runs", `${id}.json`);

  assert.throws(() => writeProgress(root, "../../x", "hi"), { code: 2 }, "an id with a path is refused before any file is written");
  assert.throws(() => writeProgress(root, "n_000000", "hi"), { code: 2 });
  assert.throws(() => writeProgress(root, ready.id, "hi"), { code: 1 }, "a ready node takes no progress");
  assert.throws(() => writeProgress(root, p.id, "  "), { code: 1 });
  const w = writeProgress(root, p.id, "rendering 2 of 3", 250);
  assert.equal(w.pct, 100, "pct is kept in 0..100");
  writeProgress(root, q.id, "reading the brief");
  assert.deepEqual(Object.keys(readProgress(root)).sort(), [p.id, q.id].sort());

  // the file never goes into board.json
  assert.ok(!fs.readFileSync(path.join(root, ".board", "board.json"), "utf8").includes("rendering"));

  await apply(root, { op: "set", id: p.id, src: "art/a.html" }); // ready
  await apply(root, { op: "rm", id: q.id }); // removed
  assert.ok(!fs.existsSync(file(p.id)) && !fs.existsSync(file(q.id)), "both runs files are gone");
  assert.deepEqual(readProgress(root), {});

  const cli = await run(root, ["progress", p.id, "x"]);
  assert.equal(cli.code, 1, "the CLI refuses progress on a ready node");
});

test("near: a node made from another goes in a row under it, never on a neighbour", async () => {
  const root = project();
  const k1 = (await apply(root, { op: "add", src: "art/a.html", w: 1600, h: 900 })).node;
  const k2 = (await apply(root, { op: "add", src: "art/a.html", w: 1600, h: 900 })).node;
  assert.equal(k2.x, k1.x + k1.w + 80, "key images in a row, 80 apart");
  const v1 = (await apply(root, { op: "add", state: "pending", title: "v1", near: k1.id, w: 1600, h: 900 })).node;
  assert.deepEqual([v1.x, v1.y], [k1.x, k1.y + k1.h + 160], "the first video goes under its key image");
  const v2 = (await apply(root, { op: "add", state: "pending", title: "v2", near: k1.id, w: 1600, h: 900 })).node;
  assert.deepEqual([v2.x, v2.y], [v1.x + v1.w + 80, v1.y], "the second video goes next to the first");
  const k3 = (await apply(root, { op: "add", src: "art/a.html", w: 1600, h: 900, x: 3360, y: 0 })).node;
  const v3 = (await apply(root, { op: "add", state: "pending", title: "v3", near: k3.id, w: 1600, h: 900 })).node;
  assert.equal(v3.y, v1.y, "a video from the last key image also goes under, not to the right");
  assert.ok(v3.x >= v2.x + v2.w + 80, "and clear of the videos already there");
  const p = (await apply(root, { op: "page-add", title: "Other" })).page;
  const v4 = (await apply(root, { op: "add", state: "pending", title: "v4", near: k1.id, page: p.id })).node;
  assert.equal(v4.page, p.id, "an explicit page wins; near then only applies on the same page");
  const v5 = (await apply(root, { op: "add", state: "pending", title: "v5", near: k1.id })).node;
  assert.equal(v5.page, k1.page, "without a page, the node goes to the page of the node it was made from");
});

test("clashes: the free flow never overlaps (labels included); a hand-placed title on a row does", async () => {
  const { clashes } = await import("../dist/layout.js");
  const root = project();
  await apply(root, { op: "add", kind: "text", text: "References" });
  await apply(root, { op: "add", src: "art/a.html" });
  await apply(root, { op: "add", src: "art/a.html" });
  await apply(root, { op: "add", kind: "text", text: "Design" });
  await apply(root, { op: "add", src: "art/a.html" });
  const flow = readBoard(root).nodes;
  for (const n of flow) assert.deepEqual(clashes(flow, n), [], `${n.title || n.text} has room`);
  // a title put by hand just above a node's top edge sits on that node's label
  const ref = flow.find((n) => n.kind !== "text");
  const t = (await apply(root, { op: "add", kind: "text", text: "Crowded", x: ref.x, y: ref.y - 40 })).node;
  assert.deepEqual(clashes(readBoard(root).nodes, t).map((n) => n.id), [ref.id]);
});
