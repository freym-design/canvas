// Pictures pasted into the task field: the upload is no node, the task that names it
// takes it into its context folder, the agent's line names the file, and the hourly sweep never takes it from its task.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { apply, importBoard, initBoard, readBoard } from "../dist/store.js";
import { addComment, readComments, removeDraft, setCommentStatus } from "../dist/comments.js";
import { contextGone, sweepContext } from "../dist/context.js";
import { keepTaskFile, keepTaskPic, pastedDir, safeName, taskPicFile, TASK_PICS_MAX } from "../dist/taskpics.js";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/cli.js");
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const DAY = 24 * 3600_000;
const tmp = (name) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), name)));

async function project() {
  const root = path.join(tmp("board-pics-"), "alpha");
  fs.mkdirSync(path.join(root, "art"), { recursive: true });
  initBoard(root);
  fs.writeFileSync(path.join(root, "art", "a.html"), "<h1>a</h1>");
  const node = (await apply(root, { op: "add", src: "art/a.html", title: "Account", w: 400, h: 300 })).node;
  return { root, node, page: node.page };
}
const png = (() => {
  const file = path.join(tmp("board-png-"), "x.png");
  fs.writeFileSync(file, PNG);
  return file;
})();
const task = (root, page, pictures, text = "", more = {}) => addComment(root, null, text, "you", { page, send: true, task: { pictures }, ...more });
const old = (dir, ms) => {
  for (const f of [...fs.readdirSync(dir).map((x) => path.join(dir, x)), dir]) fs.utimesSync(f, (Date.now() - ms) / 1000, (Date.now() - ms) / 1000);
};

test("task pictures: they go into the task's folder; no words is enough; the agent's line and --json name the files", async () => {
  const { root, page } = await project();
  const [a, b] = [keepTaskPic(root, png), keepTaskPic(root, png)];
  assert.equal(readBoard(root).nodes.length, 1, "a picture is no node");
  const t = await task(root, page, [a]);
  assert.equal(t.text, "(see the picture)");
  assert.deepEqual(t.pictures, [a]);
  assert.deepEqual(fs.readdirSync(pastedDir(root)), [b], "only its own picture went with it");
  const u = await task(root, page, [b], "like this");
  const env = { ...process.env, BOARD_HOME: tmp("board-home-") };
  const out = spawnSync(process.execPath, [CLI, "comments"], { cwd: root, env, encoding: "utf8" }).stdout;
  assert.ok(out.includes(`(see the picture) · a picture from the user: .board/context/${t.id}/${a}`), out);
  assert.ok(out.includes(`like this · a picture from the user: .board/context/${u.id}/${b}`), out);
  const json = JSON.parse(spawnSync(process.execPath, [CLI, "comments", "--json"], { cwd: root, env, encoding: "utf8" }).stdout);
  assert.deepEqual(json.comments.find((x) => x.comment.id === u.id).pictures, [`.board/context/${u.id}/${b}`]);
  assert.ok(fs.existsSync(path.join(root, ".board", "context", u.id, b)));
});

test("task pictures: a name that is a path, a used one, a missing one and too many are refused; nothing is written", async () => {
  const { root, page } = await project();
  const used = keepTaskPic(root, png);
  await task(root, page, [used]);
  const many = Array.from({ length: TASK_PICS_MAX + 1 }, () => keepTaskPic(root, png));
  const before = readComments(root).comments.length;
  for (const bad of [["../../../art/a.html"], ["p_000000000000.png/../x"], "p_000000000000.png", [7]]) await assert.rejects(task(root, page, bad, "x"), /list of uploaded pictures/);
  await assert.rejects(task(root, page, [used], "x"), /paste it again/);
  await assert.rejects(task(root, page, ["p_000000000000.png"], "x"), /paste it again/);
  await assert.rejects(task(root, page, many, "x"), /at most 8/);
  assert.equal(readComments(root).comments.length, before);
  const html = path.join(root, "art", "a.html");
  assert.throws(() => keepTaskPic(root, html), /not a picture/);
  assert.equal(taskPicFile(root, "../..", used), null);
  assert.equal(taskPicFile(root, readComments(root).comments[0].id, "target.json"), null);
});

test("task pictures: the sweep keeps them with their task, and takes the drawings, a removed draft's and one never sent", async () => {
  const { root, page } = await project();
  const ctx = path.join(root, ".board", "context");
  const pic = keepTaskPic(root, png);
  const t = await task(root, page, [pic], "", { marks: [{ points: [[0, 0, 0.5], [50, 50, 0.5]] }] });
  fs.writeFileSync(path.join(ctx, t.id, "crop.png"), PNG);
  const draftPic = keepTaskPic(root, png);
  const d = await addComment(root, null, "later", "you", { page, draft: true, task: { pictures: [draftPic] } });
  await removeDraft(root, d.id);
  keepTaskPic(root, png);
  await setCommentStatus(root, t.id, "done");
  for (const dir of [t.id, d.id, "pasted"]) old(path.join(ctx, dir), 2 * DAY);
  const fresh = keepTaskPic(root, png);
  assert.equal(contextGone(root, t.id), false);
  assert.deepEqual(sweepContext(root, Date.now() + 2 * DAY).sort(), [t.id, d.id].sort());
  assert.deepEqual(fs.readdirSync(path.join(ctx, t.id)), [pic], "the user's picture stays, the drawn one went");
  assert.equal(contextGone(root, t.id), true, "a reopen draws it again");
  assert.ok(!fs.existsSync(path.join(ctx, d.id)));
  assert.deepEqual(sweepContext(root, Date.now() + 2 * DAY), [], "nothing more to take");
  // One that waits for its task goes after a day; a new one stays.
  const again = keepTaskPic(root, png);
  sweepContext(root);
  assert.ok(fs.existsSync(path.join(pastedDir(root), again)) && !fs.existsSync(path.join(pastedDir(root), fresh)) === true);
});

test("task pictures: they go with a page that another board takes", async () => {
  const { root, page } = await project();
  const pic = keepTaskPic(root, png);
  const t = await task(root, page, [pic], "like this");
  const other = tmp("board-other-");
  initBoard(other);
  await importBoard(other, root, "Taken");
  const c = readComments(other).comments.find((x) => x.text === "like this");
  assert.deepEqual(c.pictures, [pic]);
  assert.ok(taskPicFile(other, c.id, pic), `${t.id} → ${c.id}`);
});

const PDF = Buffer.from("%PDF-1.7\nbrief");
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom\x00\x00\x02\x00isommp42"), Buffer.alloc(200)]);
const given = (root, bytes, name) => {
  const file = path.join(tmp("board-given-"), "upload.bin");
  fs.writeFileSync(file, bytes);
  return keepTaskFile(root, file, name);
};

test("task files: the user's name, safe for a shell, a path and one line", () => {
  for (const [raw, want] of [
    ["Отчёт Q3 (final).PDF", "Отчёт-Q3-final.pdf"],
    ["../../etc/passwd", "passwd"],
    ["a\\b\\c.txt", "c.txt"],
    ["$(rm -rf ~) `x`;\n.txt", "rm-rf-x.txt"],
    [".env", "env"],
    ["archive.tar.gz", "archive.tar.gz"],
    ["", "file"],
    [null, "file"],
    ["🎬.mov", "mov"],
    [`${"я".repeat(200)}.docx`, `${"я".repeat(60)}.docx`],
    ["й.txt".normalize("NFD"), "й.txt"],
  ]) assert.equal(safeName(raw), want, String(raw));
  assert.equal(safeName("clip", "mov"), "clip.mov");
  assert.equal(safeName("clip.MOV", "mov"), "clip.mov");
});

test("task files: any file goes with its task, beside its pictures; the agent's line, --json, the sweep, an import", async () => {
  const { root, page } = await project();
  const { file: pdf } = given(root, PDF, "Brief Q3.pdf");
  const { file: clip } = given(root, MP4, "clip.mp4");
  const { picture } = given(root, PNG, "Screenshot.png");
  assert.match(pdf, /^f_[0-9a-f]{12}-Brief-Q3\.pdf$/);
  assert.match(clip, /^f_[0-9a-f]{12}-clip\.mp4$/);
  assert.match(picture, /^p_/, "a picture is a picture, by its bytes");
  const t = await addComment(root, null, "", "you", { page, send: true, task: { pictures: [picture], files: [pdf, clip] } });
  assert.equal(t.text, "(see the files)");
  assert.deepEqual([t.pictures, t.files], [[picture], [pdf, clip]]);
  assert.deepEqual(fs.readdirSync(pastedDir(root)), []);
  assert.deepEqual(fs.readFileSync(path.join(root, ".board", "context", t.id, pdf)), PDF);
  assert.equal((await addComment(root, null, "", "you", { page, send: true, task: { files: [given(root, PDF, "a.pdf").file] } })).text, "(see the file)");
  const env = { ...process.env, BOARD_HOME: tmp("board-home-") };
  const at = `.board/context/${t.id}`;
  const out = spawnSync(process.execPath, [CLI, "comments"], { cwd: root, env, encoding: "utf8" }).stdout;
  assert.ok(out.includes(`(see the files) · a picture from the user: ${at}/${picture} · 2 files from the user: ${at}/${pdf}, ${at}/${clip}`), out);
  const json = JSON.parse(spawnSync(process.execPath, [CLI, "comments", "--json"], { cwd: root, env, encoding: "utf8" }).stdout);
  assert.deepEqual(json.comments.find((x) => x.comment.id === t.id).files, [`${at}/${pdf}`, `${at}/${clip}`]);
  // A closed task: the drawn pictures go, the user's files stay, and a reopen draws again.
  const dir = path.join(root, ".board", "context", t.id);
  fs.writeFileSync(path.join(dir, "crop.png"), PNG);
  assert.equal(contextGone(root, t.id), false);
  await setCommentStatus(root, t.id, "done");
  old(dir, 2 * DAY);
  const waits = given(root, PDF, "never sent.pdf").file;
  assert.deepEqual(sweepContext(root, Date.now() + 2 * DAY), [t.id]);
  assert.deepEqual(fs.readdirSync(dir).sort(), [pdf, clip, picture].sort());
  assert.equal(contextGone(root, t.id), true);
  assert.ok(!fs.existsSync(path.join(pastedDir(root), waits)), "one that was never sent goes after a day");
  const other = tmp("board-other-");
  initBoard(other);
  await importBoard(other, root, "Taken");
  const c = readComments(other).comments.find((x) => x.text === "(see the files)");
  assert.deepEqual(fs.readdirSync(path.join(other, ".board", "context", c.id)).sort(), [pdf, clip, picture].sort());
});

test("task files: a path, a used one, a missing one and too many are refused; the canvas never gets one back", async () => {
  const { root, page } = await project();
  const { file: used } = given(root, "<script>alert(1)</script>", "page.html");
  const t = await addComment(root, null, "x", "you", { page, send: true, task: { files: [used] } });
  assert.equal(taskPicFile(root, t.id, used), null, "no page or SVG of a task runs on the canvas's address");
  const add = (files, pictures) => addComment(root, null, "x", "you", { page, send: true, task: { files, pictures } });
  const before = readComments(root).comments.length;
  for (const bad of [["../../../art/a.html"], ["f_000000000000-../../x"], ["f_000000000000-a/b"], ["f_000000000000-a\nb"], "f_000000000000-a", [keepTaskPic(root, png)]]) await assert.rejects(add(bad), /list of uploaded files/);
  await assert.rejects(add([used]), /add it again/);
  await assert.rejects(add(Array.from({ length: TASK_PICS_MAX }, () => given(root, PDF, "a.pdf").file), [keepTaskPic(root, png)]), /at most 8 files/);
  assert.equal(readComments(root).comments.length, before);
});

test("task pictures: the server's upload and picture routes", async () => {
  const { root, page } = await project();
  const srv = spawn(process.execPath, [CLI, "serve", "--foreground", "--port", "0"], { cwd: root, env: { ...process.env, BOARD_HOME: tmp("board-home-") } });
  try {
    let info;
    for (let i = 0; i < 300 && !info; i++) {
      await new Promise((r) => setTimeout(r, 100));
      try {
        info = JSON.parse(fs.readFileSync(path.join(root, ".board", "server.json"), "utf8"));
      } catch {
        /* not yet */
      }
    }
    const up = (body, origin = info.url, type = "image/png") => fetch(`${info.url}/api/upload?for=task`, { method: "POST", headers: { "Content-Type": type, Origin: origin }, body });
    assert.equal((await up(PNG, "http://evil.localhost:1")).status, 403);
    // No picture by its bytes, whatever it says it is: a file, which the picture route never gives back.
    const svg = await (await up("<svg onload=alert(1)>")).json();
    assert.ok(svg.ok && !svg.picture && /^f_[0-9a-f]{12}-file$/.test(svg.file), JSON.stringify(svg));
    const { ok, picture } = await (await up(PNG)).json();
    assert.ok(ok && /^p_[0-9a-f]{12}\.png$/.test(picture), picture);
    assert.equal(readBoard(root).nodes.length, 1);
    const add = await fetch(`${info.url}/api/comments`, { method: "POST", headers: { "Content-Type": "application/json", Origin: info.url }, body: JSON.stringify({ op: "add", kind: "task", page, nodes: [], text: "", pictures: [picture], files: [svg.file], send: true }) });
    const { comment } = await add.json();
    assert.deepEqual([comment.pictures, comment.files], [[picture], [svg.file]]);
    assert.equal((await fetch(`${info.url}/api/comments/picture?id=${comment.id}&name=${svg.file}`)).status, 404);
    const got = await fetch(`${info.url}/api/comments/picture?id=${comment.id}&name=${picture}`);
    assert.equal(got.status, 200);
    assert.equal(got.headers.get("content-type"), "image/png");
    assert.equal(got.headers.get("cross-origin-resource-policy"), "same-origin");
    assert.deepEqual(Buffer.from(await got.arrayBuffer()), PNG);
    for (const q of [`id=${comment.id}&name=../../board.json`, `id=../..&name=${picture}`, "id=t_000000&name=p_000000000000.png", ""]) assert.equal((await fetch(`${info.url}/api/comments/picture?${q}`)).status, 404, q);
  } finally {
    srv.kill();
  }
});
