// Watching delivers comments; only an explicit acceptance or progress marks them as work.
// A reopen starts over. A result the agent
// adds (or a placeholder that gets its file) carries readyAt; the user's own nodes never do.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { apply, initBoard, readBoard } from "../dist/store.js";
import { addComment, readComments, sendDrafts, setCommentStatus, replyComment } from "../dist/comments.js";
import { addUpload } from "../dist/upload.js";
import { recentWork } from "../dist/comment-work.js";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/cli.js");

function project() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "board-activity-")));
  initBoard(root);
  fs.mkdirSync(path.join(root, "art"));
  fs.writeFileSync(path.join(root, "art", "a.html"), "<h1>a</h1>");
  fs.writeFileSync(path.join(root, "art", "b.html"), "<h1>b</h1>");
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

const until = async (fn, ms = 4000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
};

test("watch delivery and restart never accept comments; a reopened comment waits for acceptance again", async () => {
  const root = project();
  const { node } = await apply(root, { op: "add", src: "art/a.html" });
  const draft = await addComment(root, node.id, "not sent yet", "you", { draft: true });
  const sent = await addComment(root, node.id, "make it warmer");
  const get = (id) => readComments(root).comments.find((c) => c.id === id);
  const unaccepted = (id) => {
    assert.equal(get(id).pickedAt, undefined);
    assert.equal(get(id).acceptedAt, undefined);
    assert.equal(recentWork(get(id), Date.now()), false);
  };

  const watch = spawn(process.execPath, [CLI, "comments", "--watch"], { cwd: root });
  const stopped = new Promise((resolve) => watch.once("exit", resolve));
  let out = "";
  watch.stdout.on("data", (d) => (out += d));
  try {
    await until(() => out.includes(sent.id));
    await new Promise((r) => setTimeout(r, 700)); // any former post-print claim write would have finished
    unaccepted(sent.id);
    unaccepted(draft.id);
    assert.ok(!out.includes(draft.id), "an unsent draft is not delivered");

    await sendDrafts(root);
    await until(() => out.includes(draft.id));
    await new Promise((r) => setTimeout(r, 700));
    unaccepted(draft.id);
  } finally {
    watch.kill();
    await stopped;
  }
  unaccepted(sent.id);

  const again = spawn(process.execPath, [CLI, "comments", "--watch"], { cwd: root });
  const stoppedAgain = new Promise((resolve) => again.once("exit", resolve));
  let out2 = "";
  again.stdout.on("data", (d) => (out2 += d));
  try {
    await until(() => out2.includes(sent.id));
    await new Promise((r) => setTimeout(r, 700));
    unaccepted(sent.id);

    const accepted = await run(root, ["progress", sent.id, "warming the colours"]);
    assert.equal(accepted.code, 0, accepted.err);
    assert.ok(get(sent.id).acceptedAt);
    await replyComment(root, sent.id, "warmer now");
    await new Promise((r) => setTimeout(r, 700)); // the watch sees it closed
    const reopened = await setCommentStatus(root, sent.id, "open");
    assert.equal(reopened.pickedAt, undefined);
    assert.equal(reopened.acceptedAt, undefined);
    assert.ok(reopened.reopenedAt);
    assert.equal(reopened.replies.length, 1, "the old answer stays");
    await until(() => out2.split(sent.id).length - 1 === 2);
    await new Promise((r) => setTimeout(r, 700));
    unaccepted(sent.id);
  } finally {
    again.kill();
    await stoppedAgain;
  }
});

test("freym progress <comment id>: a line on an open, sent comment; picks it; refuses others", async () => {
  const root = project();
  const { node } = await apply(root, { op: "add", src: "art/a.html" });
  const c = await addComment(root, node.id, "shorter title");
  const r = await run(root, ["progress", c.id, "rewriting", "the", "hero", "--json"]);
  assert.equal(r.code, 0, r.err);
  const got = readComments(root).comments.find((x) => x.id === c.id);
  assert.equal(got.work.text, "rewriting the hero");
  assert.equal(got.pickedAt, got.work.at, "a progress line also picks it");
  assert.equal(got.acceptedAt, got.work.at, "progress explicitly accepts the work");
  assert.equal(recentWork(got, Date.now()), true);

  const draft = await addComment(root, node.id, "draft", "you", { draft: true });
  assert.equal((await run(root, ["progress", draft.id, "x"])).code, 1, "not sent yet");
  await replyComment(root, c.id, "done");
  assert.equal((await run(root, ["progress", c.id, "x"])).code, 1, "closed");
  assert.equal((await run(root, ["progress", "c_nope00", "x"])).code, 2, "no such comment");
  assert.equal((await run(root, ["progress", c.id, "x".repeat(201)])).code, 1, "too long");
});

test("readyAt: the agent's results carry it; the user's own nodes never do", async () => {
  const root = project();
  // CLI add with a file = a result
  const added = (await run(root, ["add", "art/a.html", "--json"])).json().node;
  assert.equal(added.readyAt, added.createdAt);

  // a placeholder has none until its file comes; then it gets one
  const ph = (await run(root, ["add", "--pending", "Hero", "--json"])).json().node;
  assert.equal(ph.readyAt, undefined);
  const filled = (await run(root, ["set", ph.id, "--src", "art/b.html", "--json"])).json().node;
  assert.ok(filled.readyAt && Date.parse(filled.readyAt) >= Date.parse(ph.createdAt));

  // a result that points at another file is not new again
  const moved = (await run(root, ["set", added.id, "--src", "art/b.html", "--json"])).json().node;
  assert.equal(moved.readyAt, added.readyAt);
  // a failed placeholder that gets a file later is
  const failed = (await run(root, ["add", "--pending", "Video", "--json"])).json().node;
  await run(root, ["set", failed.id, "--failed", "the model refused"]);
  const later = (await run(root, ["set", failed.id, "--src", "art/a.html", "--json"])).json().node;
  assert.ok(later.readyAt);
  // set --src together with --pending keeps it a placeholder: not ready yet
  const ph2 = (await run(root, ["add", "--pending", "Two", "--json"])).json().node;
  const staged = (await run(root, ["set", ph2.id, "--src", "art/a.html", "--pending", "--json"])).json().node;
  assert.equal(staged.readyAt, undefined);

  // the user's own: a title, a sketch, a box, an upload
  const title = (await apply(root, { op: "add", kind: "text", text: "Hi" })).node;
  const box = (await apply(root, { op: "add", state: "pending", title: "Task" })).node;
  const sketch = (await apply(root, { op: "add", kind: "sketch", strokes: [{ points: [[0, 0, 0.5], [40, 40, 0.5]], size: 4 }] })).node;
  const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082", "hex");
  const upload = await addUpload(root, png, { name: "shot.png" });
  for (const n of [title, box, sketch, upload]) assert.equal(n.readyAt, undefined, n.kind ?? n.state ?? n.src);
  assert.equal(readBoard(root).nodes.find((n) => n.id === upload.id).readyAt, undefined);
});
