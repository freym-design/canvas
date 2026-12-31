import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { initBoard, apply, readBoard } from "../dist/store.js";
import { addComment, sendDrafts, readComments, moveComments, setCommentStatus } from "../dist/comments.js";
import { hasChrome } from "../dist/snapshot.js";
import { taskTouched } from "../dist/context.js";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/cli.js");

function project(name) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "board-task-")));
  const root = path.join(base, name);
  fs.mkdirSync(path.join(root, "art"), { recursive: true });
  initBoard(root);
  fs.writeFileSync(path.join(root, "art", "a.html"), "<h1>a</h1>");
  fs.writeFileSync(path.join(root, "art", "b.html"), "<h1>b</h1>");
  return root;
}
const home = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "board-home-")));

function run(root, args, env = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { cwd: root, env: { ...process.env, ...env } });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => resolve({ code, out, err }));
  });
}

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

const until = async (fn, ms = 15000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 150));
  }
  return null;
};

async function twoNodes(root) {
  const a = (await apply(root, { op: "add", src: "art/a.html", title: "Account", x: 0, y: 0, w: 400, h: 300 })).node;
  const b = (await apply(root, { op: "add", src: "art/b.html", title: "Your Macs", x: 500, y: 0, w: 400, h: 300 })).node;
  return { a, b, page: a.page };
}

test("tasks: a draft or a send with a page and nodes, no pin; checked nodes; «Send N» takes it", async () => {
  const root = project("alpha");
  const { a, b, page } = await twoNodes(root);
  const other = (await apply(root, { op: "page-add", title: "Other" })).page;
  const far = (await apply(root, { op: "add", src: "art/a.html", title: "Far", page: other.id })).node;

  const t = await addComment(root, null, "make the rows the same height", "you", { page, task: { nodes: [a.id, b.id, a.id] } });
  assert.match(t.id, /^t_[0-9a-f]{6}$/);
  assert.equal(t.kind, "task");
  assert.equal(t.page, page);
  assert.deepEqual(t.nodes, [a.id, b.id], "in the given order, once each");
  assert.equal(t.nodeId, undefined);
  assert.equal(t.pin, undefined);
  assert.equal(t.draft, true, "a draft unless sent");

  await assert.rejects(addComment(root, null, "x", "you", { page, task: { nodes: ["n_nope"] } }), (e) => e.code === 2);
  await assert.rejects(addComment(root, null, "x", "you", { page, task: { nodes: [far.id] } }), (e) => e.code === 2 && /not on page/.test(e.message));
  await assert.rejects(addComment(root, null, "x", "you", { page: "nope", task: { nodes: [] } }), (e) => e.code === 2);
  await assert.rejects(addComment(root, null, "x", "you", { page, task: { nodes: "n_1" } }), (e) => e.code === 1);
  await assert.rejects(addComment(root, null, "  ", "you", { page, task: {} }), (e) => e.code === 1, "no words and no drawing");

  const drawn = await addComment(root, null, "", "you", { page, send: true, task: {}, marks: [{ points: [[10, 10, 0.5], [600, 200, 0.5]] }] });
  assert.equal(drawn.text, "(see the drawing)");
  assert.deepEqual(drawn.nodes, [], "no nodes = the whole page");
  assert.equal(drawn.draft, undefined);
  assert.match(drawn.batch, /^b_/);
  assert.deepEqual(drawn.marks[0].points[1].slice(0, 2), [600, 200], "board px, as given");
  assert.equal(drawn.steps.at(-1).kind, "sent");

  const viaNodes = await sendDrafts(root, { nodeIds: [b.id] });
  assert.deepEqual(viaNodes.comments.map((c) => c.id), [t.id]);
  const t2 = await addComment(root, null, "and the page", "you", { page, task: { nodes: [] } });
  const viaPage = await sendDrafts(root, { page });
  assert.deepEqual(viaPage.comments.map((c) => c.id), [t2.id], "the page's «Send N» takes the page's tasks");

  await assert.rejects(moveComments(root, [t.id], a.id, { pin: { x: 0.5, y: 0.5 } }), /has no pin/);
  assert.equal(readComments(root).comments.filter((c) => c.kind === "task").length, 3);
});

test("tasks: the watch line and --json name the nodes (or the page); hold, progress, reply, close and reopen take a t_ id", async () => {
  const root = project("beta");
  const env = { BOARD_HOME: home() };
  const { a, b, page } = await twoNodes(root);
  const title = readBoard(root).pages.find((p) => p.id === page).title;
  const t = await addComment(root, null, "make the rows\nthe same height", "you", { page, send: true, task: { nodes: [a.id, b.id] } });
  const whole = await addComment(root, null, "shorten every title", "you", { page, send: true, task: {} });

  const list = await run(root, ["comments"], env);
  assert.equal(list.code, 0, list.err);
  assert.ok(
    list.out.includes(`${t.id}  task on 2 nodes (@Account ${a.id}, @Your Macs ${b.id}) on page "${title}": make the rows ⏎ the same height · files: art/a.html, art/b.html`),
    list.out,
  );
  assert.ok(list.out.includes(`${whole.id}  task on the page "${title}": shorten every title`), list.out);

  const json = JSON.parse((await run(root, ["comments", "--json"], env)).out);
  const d = json.comments.find((x) => x.comment.id === t.id);
  assert.equal(d.node, null);
  assert.deepEqual(d.task, { page, pageTitle: title, nodes: [{ id: a.id, title: "Account", src: "art/a.html" }, { id: b.id, title: "Your Macs", src: "art/b.html" }] });

  // the watch prints it once, as a comment
  const w = spawn(process.execPath, [CLI, "watch"], { cwd: root, env: { ...process.env, ...env } });
  let out = "";
  w.stdout.on("data", (x) => (out += x));
  try {
    assert.ok(await until(() => out.includes(`${t.id}  task on 2 nodes`) && out.includes(`${whole.id}  task on the page`), 8000), out);
    const later = await addComment(root, null, "one more", "you", { page, send: true, task: { nodes: [b.id] } });
    assert.ok(await until(() => out.includes(`${later.id}  task on 1 node (@Your Macs ${b.id})`), 8000), out);
  } finally {
    w.kill();
  }

  const held = await run(root, ["hold", t.id, "--as", "hero"], env);
  assert.equal(held.code, 0, held.err);
  // A held task does not hold its nodes: a comment on its node can go to someone else.
  const onNode = await addComment(root, a.id, "the title too", "you", { send: true });
  const other = await run(root, ["hold", onNode.id, "--as", "pricing"], env);
  assert.equal(other.code, 0, other.err);
  const prog = await run(root, ["progress", t.id, "reading both pages"], env);
  assert.equal(prog.code, 0, prog.err);
  assert.match(prog.out, new RegExp(`progress ${t.id}: reading both pages`));
  const replied = await run(root, ["reply", t.id, "Both rows are 56 px now"], env);
  assert.equal(replied.code, 0, replied.err);
  const c = readComments(root).comments.find((x) => x.id === t.id);
  assert.equal(c.status, "done");
  assert.equal(c.agent, "hero");
  assert.deepEqual(
    c.steps.map((s) => s.kind),
    ["sent", "held", "progress", "replied"],
  );
  // close and reopen (the canvas's ops) by its t_ id
  assert.equal((await setCommentStatus(root, whole.id, "done")).status, "done");
  assert.equal((await setCommentStatus(root, whole.id, "open")).status, "open");
});

test("tasks: the nodes a drawing touches (board px)", () => {
  const n = (id, x, y, w, h, page = "p") => ({ id, x, y, w, h, page, title: id, createdAt: "" });
  const nodes = [n("big", 0, 0, 1000, 1000), n("a", 100, 100, 200, 200), n("b", 600, 100, 200, 200), n("far", 5000, 0, 100, 100), n("else", 100, 100, 200, 200, "q")];
  const t = taskTouched(nodes, "p", [{ points: [[150, 150, 0.5], [250, 250, 0.5]] }, { points: [[650, 120, 0.5], [700, 140, 0.5]] }]);
  assert.deepEqual(t.map((x) => x.id), ["a", "b", "big"], "smallest first; not another page, not one far away");
});

test("tasks: a drawing gets crop.png, mark.png and a crop per node it touches, then «drawn»", { skip: !hasChrome }, async () => {
  const root = project("gamma");
  const env = { BOARD_HOME: home() };
  const { a, b, page } = await twoNodes(root);
  const { srv, info } = await startServer(root, env);
  try {
    const r = await fetch(`${info.url}/api/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: info.url },
      body: JSON.stringify({
        op: "add",
        kind: "task",
        page,
        nodes: [a.id],
        text: "these two",
        send: true,
        marks: [{ points: [[150, 100, 0.5], [250, 180, 0.5], [180, 220, 0.5]] }, { points: [[650, 120, 0.5], [780, 140, 0.5]] }],
      }),
    });
    assert.equal(r.status, 200, await r.clone().text());
    const t = (await r.json()).comment;
    assert.match(t.id, /^t_/);
    const dir = path.join(root, ".board", "context", t.id);
    assert.ok(await until(() => fs.existsSync(path.join(dir, "drawn")), 60000), "drawn");
    for (const f of ["crop.png", "mark.png", `crop-${a.id}.png`, `crop-${b.id}.png`, `mark-${a.id}.png`, "target.json"]) assert.ok(fs.existsSync(path.join(dir, f)), f);
    assert.ok(!fs.existsSync(path.join(dir, a.id)), "no folder per node left");
    const target = JSON.parse(fs.readFileSync(path.join(dir, "target.json"), "utf8"));
    assert.deepEqual(target.touched.map((x) => x.id).sort(), [a.id, b.id].sort());
    assert.equal(target.files.crop, "crop.png");
    const line = (await run(root, ["comments"], env)).out;
    assert.match(line, new RegExp(`${t.id}  task on 1 node \\(@Account ${a.id}\\) .*· drawing: 2 strokes at x 150–780 y 100–220 \\(board px\\) → \\.board/context/${t.id}/crop\\.png \\(whole: .*mark\\.png\\) · on "`), line);
    assert.ok(line.includes(`crop-${b.id}.png`), line);
  } finally {
    srv.kill();
  }
});
