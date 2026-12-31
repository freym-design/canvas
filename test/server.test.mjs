// The one server: host routing, the hub, registration, comment
// batches, pen marks and sketches. Every test uses a temporary BOARD_HOME and port 0.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import zlib from "node:zlib";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { initBoard, apply, readBoard } from "../dist/store.js";
import { hasChrome } from "../dist/snapshot.js";
import { snapKey } from "../dist/snaps.js";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/cli.js");

function project(name) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "board-srv-")));
  const root = path.join(base, name);
  fs.mkdirSync(path.join(root, "art"), { recursive: true });
  initBoard(root);
  fs.writeFileSync(path.join(root, "art", "a.html"), "<h1>a</h1>");
  return root;
}
const home = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "board-home-")));

function run(root, args, env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { cwd: root, env: { ...process.env, ...env } });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("close", (code) => resolve({ code, out, err, json: () => JSON.parse(out) }));
  });
}

/** `freym serve --foreground --port 0` in a child; resolves with its server.json once it is up. */
async function startServer(root, env, cli = CLI) {
  const srv = spawn(process.execPath, [cli, "serve", "--foreground", "--port", "0"], { cwd: root, env: { ...process.env, ...env } });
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
  for (let t = 0; t < ms; t += 100) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  return null;
};

test("one server: a hub, a canvas and a files origin per project; foreign hosts are refused", async () => {
  const env = { BOARD_HOME: home() };
  const a = project("Alpha Site");
  const b = project("beta");
  const { srv, info } = await startServer(a, env);
  try {
    assert.match(info.url, /^http:\/\/alpha-site\.localhost:\d+$/);
    assert.equal(info.artifactBase, info.url.replace("alpha-site.", "alpha-site.files."));
    const port = info.port;
    // the second project joins through the CLI (token from BOARD_HOME/daemon.json)
    const joined = await run(b, ["serve", "--json"], env);
    assert.equal(joined.code, 0, joined.err);
    assert.match(joined.json().url, new RegExp(`^http://beta\\.localhost:${port}$`));

    const hub = await fetch(`http://localhost:${port}/`).then((r) => r.text());
    assert.match(hub, /Alpha Site/);
    assert.match(hub, /beta/);
    const projects = (await fetch(`http://localhost:${port}/api/projects`).then((r) => r.json())).projects;
    assert.deepEqual(projects.map((p) => p.slug).sort(), ["alpha-site", "beta"]);

    const board = await fetch(`${info.url}/api/board`).then((r) => r.json());
    assert.equal(board.project, "Alpha Site");
    assert.equal(board.artifactBase, info.artifactBase);
    assert.equal(await fetch(`${info.artifactBase}/art/a.html`).then((r) => r.text()), "<h1>a</h1>");
    assert.equal((await fetch(`http://beta.localhost:${port}/api/board`).then((r) => r.json())).project, "beta");

    // a canvas origin never serves files, a files origin never serves the API
    assert.equal((await fetch(`${info.artifactBase}/api/board`)).status, 404);
    // unknown and foreign hosts
    assert.equal((await fetch(`http://nobody.localhost:${port}/`)).status, 404);
    const foreign = await new Promise((resolve) => {
      import("node:http").then(({ request }) => {
        const r = request({ host: "127.0.0.1", port, path: "/api/board", headers: { Host: `evil.example:${port}` } }, (res) => resolve(res.statusCode));
        r.end();
      });
    });
    assert.equal(foreign, 403);
    // a web page cannot register a folder: no token
    const reg = await fetch(`http://localhost:${port}/api/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ root: os.homedir() }) });
    assert.equal(reg.status, 403);
    // writes need the project's own origin
    const t = (await apply(a, { op: "add", kind: "text", text: "Hero" })).node;
    const op = (origin) =>
      fetch(`${info.url}/api/ops`, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify({ op: "set", id: t.id, size: "xl" }) });
    assert.equal((await op(`http://beta.localhost:${port}`)).status, 403, "another project's page cannot write here");
    assert.equal((await op(info.url)).status, 200);
    assert.equal(readBoard(a).nodes.find((n) => n.id === t.id).size, "xl");
  } finally {
    srv.kill();
  }
});

test("background work: a rejection nobody caught is logged and the server goes on; an uncaught exception still ends it", async () => {
  const boardHome = home();
  const root = project("steady");
  const trigger = path.join(boardHome, "trigger");
  const preload = path.join(boardHome, "preload.mjs");
  // Runs inside the server's process: a file named «trigger» says what goes wrong there.
  fs.writeFileSync(
    preload,
    `import fs from "node:fs";
setInterval(() => {
  let what = "";
  try { what = fs.readFileSync(${JSON.stringify(trigger)}, "utf8"); fs.rmSync(${JSON.stringify(trigger)}); } catch { return; }
  if (what === "reject") Promise.reject(new TypeError("terminated"));
  if (what === "throw") throw new Error("a broken state");
}, 40).unref();
`,
  );
  const { srv, info } = await startServer(root, { BOARD_HOME: boardHome, NODE_OPTIONS: `--import=${preload}` });
  let log = "";
  let exit;
  srv.stderr.on("data", (d) => (log += d));
  srv.on("exit", (code) => (exit = { code }));
  try {
    for (let i = 0; i < 2; i++) {
      fs.writeFileSync(trigger, "reject");
      assert.ok(await until(() => log.split("error in background work").length > i + 1, 5000), "the error is in the server's log");
    }
    assert.equal(exit, undefined);
    assert.equal((await fetch(`${info.url}/api/board`)).status, 200, "the canvas still answers");
    fs.writeFileSync(trigger, "throw");
    assert.ok(await until(() => exit, 5000));
    assert.equal(exit.code, 1);
  } finally {
    srv.kill();
  }
});

test("a board write with no file event of its own still reaches the canvas", async () => {
  // chokidar drops a change that comes less than 50 ms after an event, and the server reads 30 ms after it: a write in
  // between had no event, and each open canvas stayed old. The window is narrow (2 of 140 tries), so here
  // the server's chokidar drops every event of board.json that comes less than 5 s after the last one, and the first.
  const root = project("noevent");
  const id = (await apply(root, { op: "add", kind: "text", text: "T", page: "main", x: 0, y: 0 })).node.id;
  const H = home();
  const deaf = path.join(H, "deaf.mjs");
  fs.writeFileSync(
    deaf,
    `import { FSWatcher } from ${JSON.stringify(import.meta.resolve("chokidar"))};
const emit = FSWatcher.prototype.emit;
let last = Date.now();
FSWatcher.prototype.emit = function (name, event, file, ...more) {
  if (name === "all" && String(file).endsWith("/board.json")) {
    if (Date.now() - last < 5000) return false;
    last = Date.now();
  }
  return emit.call(this, name, event, file, ...more);
};
`,
  );
  const { srv, info } = await startServer(root, { BOARD_HOME: H, HOME: H, NODE_OPTIONS: `--import=${pathToFileURL(deaf)}` });
  const stop = new AbortController();
  let shown;
  try {
    const events = await fetch(`${info.url}/events`, { signal: stop.signal });
    (async () => {
      let buf = "";
      for await (const c of events.body) {
        buf += Buffer.from(c).toString("utf8");
        for (let k; (k = buf.indexOf("\n\n")) >= 0; buf = buf.slice(k + 2)) {
          const m = buf.slice(0, k);
          if (/^event: board$/m.test(m)) shown = JSON.parse(m.match(/^data: (.*)$/m)[1]).nodes.find((n) => n.id === id)?.x;
        }
      }
    })().catch(() => {});
    await new Promise((r) => setTimeout(r, 500));
    await apply(root, { op: "set", id, x: 5 });
    assert.ok(await until(() => shown === 5, 12_000), "the first write of all, at the 10 s look");
    await new Promise((r) => setTimeout(r, 5000));
    await apply(root, { op: "set", id, x: 10 });
    const end = Date.now() + 5000;
    while (shown !== 10 && Date.now() < end) await new Promise((r) => setTimeout(r, 1));
    assert.equal(shown, 10, "a write with its event");
    await apply(root, { op: "set", id, x: 20 });
    // 120 ms after the event, or, on a busy Mac, at the 10 s look
    assert.ok(await until(() => shown === 20, 12_000), `the second write: the canvas still shows ${shown}`);
  } finally {
    stop.abort();
    srv.kill();
  }
});

test("a picture or CSS file that comes after its page reaches the canvas, with no change of the page", async () => {
  // An agent writes the page first. The server looked for the page's files once, so what came later was never seen.
  const root = project("late");
  fs.writeFileSync(path.join(root, "art", "late.html"), `<link rel="stylesheet" href="css/late.css"><img src="late.png"><img src="late2.png"><a href="v1.2/">x</a>`);
  await apply(root, { op: "add", src: "art/late.html" });
  const H = home();
  const { srv, info } = await startServer(root, { BOARD_HOME: H, HOME: H });
  const stop = new AbortController();
  let files = 0;
  try {
    const events = await fetch(`${info.url}/events`, { signal: stop.signal });
    (async () => {
      let buf = "";
      for await (const c of events.body) {
        buf += Buffer.from(c).toString("utf8");
        for (let k; (k = buf.indexOf("\n\n")) >= 0; buf = buf.slice(k + 2)) if (/^event: file$/m.test(buf.slice(0, k)) && buf.slice(0, k).includes("art/late.html")) files++;
      }
    })().catch(() => {});
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(files, 0);
    const write = async (f, text) => {
      const n = files;
      fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      fs.writeFileSync(path.join(root, f), text);
      assert.ok(await until(() => files > n, 5000), `${f}: the page is loaded again`);
      await new Promise((r) => setTimeout(r, 700));
    };
    await write("art/late.png", "p");
    await write("art/late2.png", "p"); // a second one in the same folder: at once too, not at the 10 s look
    await write("art/css/late.css", `@import "tokens.css";`);
    await write("art/css/tokens.css", ":root{}"); // named by the CSS only
    await write("art/css/tokens.css", ":root{--a:1}");
    // a folder with a dot in its name is not a late file: what is in it is not watched (it was, with node_modules)
    const n = files;
    fs.mkdirSync(path.join(root, "art", "v1.2"));
    await new Promise((r) => setTimeout(r, 1500));
    fs.writeFileSync(path.join(root, "art", "v1.2", "x.html"), "x");
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(files, n);
  } finally {
    stop.abort();
    srv.kill();
  }
});

test("a file the server may not read, or that goes while it is sent, ends that answer only", async (t) => {
  if (process.getuid?.() === 0) return t.skip("root reads every file");
  const boardHome = home();
  const root = project("locked");
  const big = "x".repeat(4000);
  const locked = ["pic.png", "page.html", "clip.mp4"].map((f) => path.join(root, "art", f));
  for (const f of locked) fs.writeFileSync(f, big);
  const { srv, info } = await startServer(root, { BOARD_HOME: boardHome });
  let exit;
  srv.on("exit", (code) => (exit = { code }));
  try {
    for (const f of locked) fs.chmodSync(f, 0o000);
    const ask = (rel, headers) =>
      fetch(`${info.artifactBase}/${rel}`, { headers, signal: AbortSignal.timeout(4000) }).then(
        async (r) => ({ status: r.status, body: await r.text().then((x) => x, () => null) }),
        (e) => ({ error: e.name }),
      );
    // Whole, gzip and Range: each is its own stream in sendFile.
    for (const [rel, headers] of [["art/pic.png", { "Accept-Encoding": "identity" }], ["art/page.html", { "Accept-Encoding": "gzip" }], ["art/clip.mp4", { Range: "bytes=0-99" }]]) {
      const r = await ask(rel, headers);
      assert.notEqual(r.error, "TimeoutError", `${rel}: the answer ends`);
      assert.ok(!r.body?.includes("xxxx") && r.status !== 206 && r.status !== 200, `${rel}: never a good answer (${JSON.stringify(r).slice(0, 80)})`);
      await new Promise((s) => setTimeout(s, 100));
      assert.equal(exit, undefined, `${rel}: the server goes on`);
    }
    assert.match((await ask("art/a.html")).body, /<h1>a<\/h1>/);
  } finally {
    for (const f of locked) fs.chmodSync(f, 0o600);
    srv.kill();
  }
});

test("comments: a canvas comment is a draft; Send makes one batch; the watch prints it as one block", async () => {
  const env = { BOARD_HOME: home() };
  const root = project("gamma");
  const n1 = (await apply(root, { op: "add", src: "art/a.html", title: "Hero" })).node;
  const n2 = (await apply(root, { op: "add", src: "art/a.html", title: "Footer" })).node;
  const { srv, info } = await startServer(root, env);
  const watch = spawn(process.execPath, [CLI, "comments", "--watch"], { cwd: root, env: { ...process.env, ...env } });
  let watched = "";
  watch.stdout.on("data", (d) => (watched += d));
  try {
    const post = (body) =>
      fetch(`${info.url}/api/comments`, { method: "POST", headers: { "Content-Type": "application/json", Origin: info.url }, body: JSON.stringify(body) }).then((r) => r.json());
    const c1 = (await post({ op: "add", nodeId: n1.id, text: "shorter title" })).comment;
    const c2 = (await post({ op: "add", nodeId: n2.id, text: "less padding" })).comment;
    const c3 = (await post({ op: "add", nodeId: n1.id, text: "bigger photo" })).comment;
    assert.equal(c1.draft, true);
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(watched, "", "drafts do not reach the agent");
    assert.match((await run(root, ["comments"], env)).out, /no open comments/);
    assert.equal((await run(root, ["comments", "--drafts", "--json"], env)).json().comments.length, 3);
    // a draft can be taken back
    assert.equal((await post({ op: "rm", id: c2.id })).ok, true);
    const sent = await post({ op: "send" });
    assert.match(sent.batch, /^b_[0-9a-f]{6}$/);
    assert.equal(sent.comments.length, 2);
    const block = await until(() => (watched.includes(c3.id) ? watched : null), 4000);
    assert.ok(block, "the watch prints the batch");
    const lines = block.trim().split("\n");
    assert.match(lines[0], new RegExp(`^batch ${sent.batch} · 2 comments: ${c1.id}, ${c3.id} \\(answer each with freym reply\\)$`));
    assert.ok(lines[1].startsWith(c1.id) && lines[2].startsWith(c3.id), "grouped by node, in order");
    // a sent comment cannot be taken back
    assert.equal((await post({ op: "rm", id: c1.id })).ok, false);
    // old comments (no draft field) count as sent
    const file = path.join(root, ".board", "comments.json");
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    data.comments.push({ id: "c_0ld000", nodeId: n2.id, text: "old style", by: "you", at: new Date().toISOString(), status: "open", replies: [] });
    fs.writeFileSync(file, JSON.stringify(data));
    assert.ok(await until(() => watched.includes("c_0ld000"), 3000), "an old comment prints as one line");
  } finally {
    watch.kill();
    srv.kill();
  }
});

test("comments: Enter sends at once (a batch of one); a comment with marks prints only after its marks are drawn", async () => {
  const env = { BOARD_HOME: home() };
  const root = project("epsilon");
  const n1 = (await apply(root, { op: "add", src: "art/a.html", title: "Hero", w: 400, h: 300 })).node;
  const { srv, info } = await startServer(root, env);
  const watch = spawn(process.execPath, [CLI, "comments", "--watch"], { cwd: root, env: { ...process.env, ...env } });
  let watched = "";
  watch.stdout.on("data", (d) => (watched += d));
  try {
    const post = (body) =>
      fetch(`${info.url}/api/comments`, { method: "POST", headers: { "Content-Type": "application/json", Origin: info.url }, body: JSON.stringify(body) }).then((r) => r.json());
    const queued = (await post({ op: "add", nodeId: n1.id, text: "queued one" })).comment;
    assert.equal(queued.draft, true, "without send it waits in the queue, as before");
    const now = (await post({ op: "add", nodeId: n1.id, text: "make the title shorter", send: true })).comment;
    assert.equal(now.draft, undefined);
    assert.match(now.batch, /^b_[0-9a-f]{6}$/);
    assert.ok(now.sentAt);
    assert.ok(await until(() => watched.includes(now.id)), "the watch prints it at once");
    assert.ok(!watched.includes(queued.id), "the queued one still waits");
    // with marks: the line comes after the server drew them, so the crop is there to read
    const stroke = { points: [[0.2, 0.2, 0.5], [0.5, 0.4, 0.5]] };
    const marked = (await post({ op: "add", nodeId: n1.id, text: "this part", send: true, marks: [stroke] })).comment;
    const drawn = path.join(root, ".board", "context", marked.id, "drawn");
    assert.ok(await until(() => watched.includes(marked.id), 20000), "printed");
    assert.ok(fs.existsSync(drawn), "not before the marks were drawn");
    assert.ok(fs.existsSync(path.join(root, ".board", "context", marked.id, "crop.png")) || !fs.existsSync("/Applications/Google Chrome.app"), "the crop is there");
  } finally {
    watch.kill();
    srv.kill();
  }
});

test("comments: a marked comment no server draws prints after the wait (BOARD_MARKS_WAIT_MS)", async () => {
  const { addComment } = await import("../dist/comments.js");
  const env = { BOARD_HOME: home(), BOARD_MARKS_WAIT_MS: "1500" };
  const root = project("zeta");
  const n1 = (await apply(root, { op: "add", src: "art/a.html", title: "Hero" })).node;
  const watch = spawn(process.execPath, [CLI, "comments", "--watch"], { cwd: root, env: { ...process.env, ...env } });
  let watched = "";
  watch.stdout.on("data", (d) => (watched += d));
  try {
    await new Promise((r) => setTimeout(r, 400));
    const c = await addComment(root, n1.id, "here", "you", { send: true, marks: [{ points: [[0.1, 0.1, 0.5], [0.3, 0.3, 0.5]] }] });
    await new Promise((r) => setTimeout(r, 700));
    assert.ok(!watched.includes(c.id), "held while the marks may still be drawn");
    assert.ok(await until(() => watched.includes(c.id), 4000), "then printed anyway");
  } finally {
    watch.kill();
  }
});

test("pictures: a small one for a far zoom-out and a sharp one (\"#hd\"); an old small picture gets its sharp one", { skip: (!hasChrome && "no Chrome") || (process.platform !== "darwin" && "sips and the system HEIC are macOS only") }, async () => {
  const { hdScale } = await import("../dist/snaps.js");
  assert.equal(hdScale(480, 640), 2, "a small card: twice its size");
  assert.equal(hdScale(1280, 800), 0.875, "a wide page: 1120 px, the most a picture is shown at");
  assert.ok(Math.abs(hdScale(1280, 8000) - 0.625) < 1e-9, "a very long page: at most 4 MP");
  const width = (f) => Number(/pixelWidth: (\d+)/.exec(execFileSync("sips", ["-g", "pixelWidth", f], { encoding: "utf8" }))[1]);
  const env = { BOARD_HOME: home() };
  const root = project("theta");
  const card = (await apply(root, { op: "add", src: "art/a.html", title: "Card", w: 480, h: 640 })).node;
  const old = (await apply(root, { op: "add", src: "art/a.html", title: "Old", w: 400, h: 300 })).node;
  // a picture from before the sharp ones: only the small file
  const snaps = path.join(root, ".board", "snaps");
  fs.mkdirSync(snaps, { recursive: true });
  const oldKey = snapKey(root, old);
  execFileSync("sips", ["-s", "format", "jpeg", "-z", "150", "200", "/System/Library/CoreServices/DefaultDesktop.heic", "--out", path.join(snaps, `${oldKey}.jpg`)], { stdio: "ignore" });
  const { srv, info } = await startServer(root, env);
  try {
    const map = () => fetch(`${info.url}/api/board`).then((r) => r.json()).then((j) => j.snaps ?? {});
    const m = await until(async () => {
      const s = await map();
      return s[card.id]?.endsWith("#hd") && s[old.id]?.endsWith("#hd") ? s : null;
    }, 30000);
    assert.ok(m, "both nodes get a sharp picture");
    const key = /\/snap\/([0-9a-f]+)\.jpg#hd$/.exec(m[card.id])[1];
    assert.equal(width(path.join(snaps, `${key}.jpg`)), 240, "small: half the node");
    assert.equal(width(path.join(snaps, `${key}.hd.jpg`)), 960, "sharp: twice the node");
    assert.equal((await fetch(`${info.url}/snap/${key}.hd.jpg`)).status, 200);
    assert.equal(width(path.join(snaps, `${oldKey}.jpg`)), 200, "the old small picture stays as it was");
    assert.equal(width(path.join(snaps, `${oldKey}.hd.jpg`)), 800);
  } finally {
    srv.kill();
  }
});

test("pictures: a page narrower than Chrome's narrowest window is laid out at its own size; its older picture stays until the new one is made", { skip: (!hasChrome && "no Chrome") || (process.platform !== "darwin" && "sips and the system HEIC are macOS only") }, async () => {
  const { framePage, frameUrl, frameSrcOk } = await import("../dist/snapshot.js");
  const fu = new URL(frameUrl("http://x.files.localhost:9", "/art/narrow%20page.html", 300.4, 200, { sx: "0", sy: "40" }));
  assert.equal(fu.pathname, "/__board/hint.html");
  assert.deepEqual(Object.fromEntries(fu.searchParams), { src: "/art/narrow%20page.html", w: "300", h: "200", sx: "0", sy: "40" });
  assert.ok(frameSrcOk(fu.searchParams.get("src")) && !frameSrcOk("/a b.html") && !frameSrcOk("//evil.com/") && !frameSrcOk("javascript:x"));
  assert.ok(framePage("file:///tmp/a</script>.html", 390, 844).includes('f.src="file:///tmp/a\\u003c/script>.html"'), "the address stays inside the script");
  /** The colour of the first pixel of a JPEG (sips makes a BMP: 24-bit BGR). */
  const firstPixel = (jpg) => {
    const bmp = jpg.replace(/\.jpg$/, ".check.bmp");
    execFileSync("sips", ["-s", "format", "bmp", jpg, "--out", bmp], { stdio: "ignore" });
    const b = fs.readFileSync(bmp);
    fs.rmSync(bmp);
    const at = b.readUInt32LE(10);
    return [b[at + 2], b[at + 1], b[at]];
  };
  const env = { BOARD_HOME: home() };
  const root = project("kappa");
  // Red only when the page is laid out at 300 × 200 (CSS) and its script saw 300 × 200 at load;
  // a 500 px layout is blue, a wrong size at load is green.
  fs.writeFileSync(
    path.join(root, "art", "narrow page.html"),
    `<!doctype html><style>html,body{margin:0;height:100%;background:#00f}@media (max-width:300px){body{background:#f00}}</style>
<script>addEventListener("DOMContentLoaded",()=>{if(innerWidth!==300||innerHeight!==200)document.body.style.background="#0f0"})</script>`,
  );
  const node = (await apply(root, { op: "add", src: "art/narrow page.html", title: "Narrow", w: 300, h: 200 })).node;
  const wide = { ...node, w: 600 };
  assert.equal(snapKey(root, wide), snapKey(root, wide, false), "a wide page keeps its picture");
  const before = snapKey(root, node, false);
  assert.notEqual(snapKey(root, node), before, "a narrow page is made once again");
  const snaps = path.join(root, ".board", "snaps");
  fs.mkdirSync(snaps, { recursive: true });
  for (const f of [`${before}.jpg`, `${before}.hd.jpg`])
    execFileSync("sips", ["-s", "format", "jpeg", "-z", "100", "150", "/System/Library/CoreServices/DefaultDesktop.heic", "--out", path.join(snaps, f)], { stdio: "ignore" });
  const { srv, info } = await startServer(root, env);
  try {
    const map = () => fetch(`${info.url}/api/board`).then((r) => r.json()).then((j) => j.snaps ?? {});
    assert.equal((await map())[node.id], `/snap/${before}.jpg#hd`, "the older picture until the new one is made, not a live page");
    const key = snapKey(root, node);
    assert.ok(await until(async () => (await map())[node.id] === `/snap/${key}.jpg#hd`, 30000), "then the new one");
    assert.deepEqual(firstPixel(path.join(snaps, `${key}.hd.jpg`)).map((c) => (c > 128 ? 1 : 0)), [1, 0, 0], "laid out at 300 × 200");
  } finally {
    srv.kill();
  }
});

/** A PNG made by hand: w x h, RGBA, every pixel (r, g, b, a). */
function rgbaPng(w, h, [r, g, b, a]) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const x of buf) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: w }, () => [r, g, b, a]).flat())]);
  const raw = Buffer.concat(Array.from({ length: h }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

test("pictures: an image node gets a small and a sharp picture from its file (sips); a gif, an svg and a web image keep their own", async (t) => {
  if (process.platform !== "darwin") return t.skip("sips is macOS only");
  const { hdScale } = await import("../dist/snaps.js");
  const size = (f) => {
    const out = execFileSync("sips", ["-g", "pixelWidth", "-g", "pixelHeight", f], { encoding: "utf8" });
    return [Number(/pixelWidth: (\d+)/.exec(out)[1]), Number(/pixelHeight: (\d+)/.exec(out)[1])];
  };
  /** The colour of the first pixel of a JPEG (sips makes a BMP: 24-bit BGR, rows bottom-up). */
  const firstPixel = (jpg) => {
    const bmp = jpg.replace(/\.jpg$/, ".check.bmp");
    execFileSync("sips", ["-s", "format", "bmp", jpg, "--out", bmp], { stdio: "ignore" });
    const b = fs.readFileSync(bmp);
    fs.rmSync(bmp);
    const at = b.readUInt32LE(10);
    return [b[at + 2], b[at + 1], b[at]];
  };
  const env = { BOARD_HOME: home() };
  const root = project("iota");
  const art = (f) => path.join(root, "art", f);
  // 2400 x 1800, like the @2x renders on a design page
  execFileSync("sips", ["-s", "format", "png", "-z", "1800", "2400", "/System/Library/CoreServices/DefaultDesktop.heic", "--out", art("big.png")], { stdio: "ignore" });
  fs.writeFileSync(art("clear.png"), rgbaPng(200, 100, [255, 0, 0, 0])); // all transparent (red under it)
  fs.writeFileSync(art("dot.gif"), Buffer.from("R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==", "base64"));
  fs.writeFileSync(art("p.svg"), `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"><rect width="40" height="30"/></svg>`);
  const big = (await apply(root, { op: "add", src: "art/big.png", title: "Big", w: 1200, h: 900 })).node;
  const clear = (await apply(root, { op: "add", src: "art/clear.png", title: "Clear", w: 400, h: 200 })).node;
  const gif = (await apply(root, { op: "add", src: "art/dot.gif", title: "Gif", w: 200, h: 200 })).node;
  const svg = (await apply(root, { op: "add", src: "art/p.svg", title: "Svg", w: 400, h: 300 })).node;
  assert.equal(snapKey(root, gif), null, "a gif may move: its own picture");
  assert.equal(snapKey(root, svg), null, "an svg is sharp at any size");
  assert.equal(snapKey(root, { id: "n_web", src: "https://example.com/a.png", w: 400, h: 300, page: "main" }), null, "an image from the web");
  assert.match(snapKey(root, big), /^[0-9a-f]{20}$/);
  const { srv, info } = await startServer(root, env);
  try {
    const map = () => fetch(`${info.url}/api/board`).then((r) => r.json()).then((j) => j.snaps ?? {});
    const m = await until(async () => {
      const s = await map();
      return s[big.id]?.endsWith("#hd") && s[clear.id]?.endsWith("#hd") ? s : null;
    }, 20000);
    assert.ok(m, "both image nodes get both pictures");
    assert.equal(m[gif.id], undefined);
    assert.equal(m[svg.id], undefined);
    const snaps = path.join(root, ".board", "snaps");
    const files = (id, from = m) => {
      const key = /\/snap\/([0-9a-f]+)\.jpg#hd$/.exec(from[id])[1];
      return [path.join(snaps, `${key}.jpg`), path.join(snaps, `${key}.hd.jpg`), key];
    };
    const [small, hd, key] = files(big.id);
    assert.deepEqual(size(small), [600, 450], "small: half the node");
    assert.equal(size(hd)[0], Math.round(1200 * hdScale(1200, 900)), "sharp: 1120 px, the most a picture is shown at");
    assert.ok(fs.statSync(hd).size < fs.statSync(art("big.png")).size / 4, "far smaller than the original");
    assert.ok(fs.statSync(small).size < fs.statSync(hd).size);
    assert.equal((await fetch(`${info.url}/snap/${key}.jpg`)).status, 200);
    // never larger than the file: a 200 x 100 image in a 400 x 200 node is copied at its own size
    const [cs, chd] = files(clear.id);
    assert.deepEqual(size(cs), [200, 100]);
    assert.deepEqual(size(chd), [200, 100]);
    const [r, g, b] = firstPixel(cs);
    assert.ok(r > 245 && g > 245 && b > 245, `transparent comes out white, the node's background (got ${r},${g},${b})`);
    // a new file makes new pictures; the old ones stay until then. Written in place, as node files
    // are (sips --out replaces a file by rename, and a watcher under load can miss that)
    const next = path.join(root, "next.png");
    execFileSync("sips", ["-s", "format", "png", "-z", "900", "1200", "/System/Library/CoreServices/DefaultDesktop.heic", "--out", next], { stdio: "ignore" });
    fs.writeFileSync(art("big.png"), fs.readFileSync(next));
    const fresh = await until(async () => {
      const s = await map();
      return s[big.id] && s[big.id] !== m[big.id] && s[big.id].endsWith("#hd") ? s : null;
    }, 20000);
    assert.ok(fresh, "an edit of the file makes a new picture");
    assert.deepEqual(size(files(big.id, fresh)[0]), [600, 450]);
  } finally {
    srv.kill();
  }
});

test("a video's picture is a typical early frame, not a white first frame", async (t) => {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
  } catch {
    return t.skip("no ffmpeg");
  }
  const { videoShot } = await import("../dist/snapshot.js");
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "board-vid-")));
  try {
    const mp4 = path.join(dir, "rec.mp4");
    // 0.3 s of white (a recording before the page paints), then the page
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=white:s=320x240:d=0.3:r=30", "-f", "lavfi", "-i", "testsrc=s=320x240:d=2:r=30", "-filter_complex", "[0:v][1:v]concat=n=2:v=1[v]", "-map", "[v]", "-pix_fmt", "yuv420p", mp4]);
    // ffmpeg prints the frame's average brightness (Y, 0-255) on stderr
    const yavg = (jpg) => {
      const r = spawnSync("ffmpeg", ["-hide_banner", "-i", jpg, "-vf", "signalstats,metadata=print:key=lavfi.signalstats.YAVG", "-f", "null", "-"], { encoding: "utf8" });
      return Number(/YAVG=([\d.]+)/.exec(r.stderr)?.[1] ?? NaN);
    };
    const out = path.join(dir, "pic.jpg");
    assert.equal(await videoShot(mp4, 320, out, 1), true);
    const y = yavg(out);
    assert.ok(Number.isFinite(y) && y < 200, `a picture of the page, not white (Y average ${y})`);
    // a mark drawn at a time still gets exactly that frame
    const at = path.join(dir, "at.jpg");
    assert.equal(await videoShot(mp4, 320, at, 1, 1.5), true);
    assert.ok(fs.statSync(at).size > 1000);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pen: a sketch is drawn from numbers into .board/sketches; marks make a crop picture", async () => {
  const env = { BOARD_HOME: home() };
  const root = project("delta");
  fs.writeFileSync(path.join(root, "art", "p.svg"), `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300"><rect width="400" height="300" fill="#ddd"/></svg>`);
  const img = (await apply(root, { op: "add", src: "art/p.svg", title: "Pic", w: 400, h: 300 })).node;
  const { srv, info } = await startServer(root, env);
  try {
    const ops = (body) =>
      fetch(`${info.url}/api/ops`, { method: "POST", headers: { "Content-Type": "application/json", Origin: info.url }, body: JSON.stringify(body) });
    const stroke = { points: [[10, 10, 0.5], [60, 40, 0.6], [120, 20, 0.5]] };
    const r = await ops({ op: "add", kind: "sketch", strokes: [stroke], x: 500, y: 0, svg: "<script>alert(1)</script>" }).then((x) => x.json());
    assert.equal(r.ok, true, r.error);
    assert.equal(r.node.kind, "sketch");
    const svgFile = path.join(root, ".board", "sketches", `${r.node.id}.svg`);
    const svg = fs.readFileSync(svgFile, "utf8");
    assert.match(svg, /^<svg xmlns="http:\/\/www.w3.org\/2000\/svg"/);
    assert.ok(!svg.includes("script"), "only numbers become SVG");
    assert.equal((await fetch(`${info.url}/sketch/${r.node.id}.svg`)).status, 200);
    assert.equal((await ops({ op: "add", kind: "sketch", strokes: [{ points: [["x", 1]] }], x: 0, y: 0 })).status, 400);
    assert.equal((await ops({ op: "add", kind: "sketch", strokes: [], x: 0, y: 0 })).status, 400);

    const post = (body) =>
      fetch(`${info.url}/api/comments`, { method: "POST", headers: { "Content-Type": "application/json", Origin: info.url }, body: JSON.stringify(body) }).then((x) => x.json());
    const c = (await post({ op: "add", nodeId: img.id, text: "this corner", marks: [{ points: [[0.6, 0.1], [0.9, 0.3]] }] })).comment;
    assert.deepEqual(c.marks[0].points[0], [0.6, 0.1, 0.5]);
    await post({ op: "send" });
    const line = (await run(root, ["comments"], env)).out;
    assert.match(line, /marks: 1 stroke, x 60–90% y 10–30% → \.board\/context\/c_[0-9a-f]+\/crop\.png/);
    if (hasChrome) {
      const crop = path.join(root, ".board", "context", c.id, "crop.png");
      const tj = path.join(root, ".board", "context", c.id, "target.json");
      assert.ok(await until(() => fs.existsSync(tj) && fs.existsSync(crop) && fs.statSync(crop).size > 500, 30000), "crop.png is drawn");
      const target = JSON.parse(fs.readFileSync(path.join(root, ".board", "context", c.id, "target.json"), "utf8"));
      assert.deepEqual(target.box, { x: [60, 90], y: [10, 30], unit: "% of the node" });
      assert.equal(target.base, "base.svg", "drawn over the image itself");
    }
    // removing a sketch removes its picture
    await ops({ op: "rm", id: r.node.id });
    assert.ok(!fs.existsSync(svgFile));
    // ⌘Z: a removed node comes back from the trash with the same id, in the same
    // place in the list, a sketch with its picture, a file node with its comments
    const back = await ops({ op: "restore", id: r.node.id }).then((x) => x.json());
    assert.equal(back.ok, true, back.error);
    assert.deepEqual(back.node, r.node, "the same node, as it was");
    assert.equal(fs.readFileSync(svgFile, "utf8"), svg, "the picture is back");
    assert.equal((await ops({ op: "restore", id: r.node.id })).status, 404, "out of the trash once it is back");
    const idx = readBoard(root).nodes.findIndex((n) => n.id === img.id);
    await ops({ op: "rm", id: img.id });
    assert.ok(!readBoard(root).nodes.some((n) => n.id === img.id));
    assert.equal((await ops({ op: "restore", id: img.id })).status, 200);
    assert.equal(readBoard(root).nodes.findIndex((n) => n.id === img.id), idx, "back in its place");
    assert.equal(readBoard(root).nodes.find((n) => n.id === img.id).src, "art/p.svg");
    const kept = JSON.parse(fs.readFileSync(path.join(root, ".board", "comments.json"), "utf8"));
    assert.equal((kept.comments ?? kept).find((x) => x.id === c.id)?.nodeId, img.id, "its comment points at it again");
    assert.equal((await ops({ op: "restore", id: "n_ffffff" })).status, 404, "never removed");
    assert.equal((await ops({ op: "restore", id: "../../etc/passwd" })).status, 404, "an id is never a path");
    assert.match(fs.readFileSync(path.join(root, ".board", ".gitignore"), "utf8"), /^trash\/$/m, "the trash is never committed");
  } finally {
    srv.kill();
  }
});

test("freym serve: starts the one server in the background, reuses it, and stops it", async () => {
  const env = { BOARD_HOME: home() };
  const root = project("epsilon");
  const port = String(47000 + Math.floor(Math.random() * 900));
  const first = await run(root, ["serve", "--port", port, "--json"], env);
  assert.equal(first.code, 0, first.err + first.out);
  const pid = first.json().pid;
  try {
    const again = await run(root, ["serve", "--json"], env);
    assert.equal(again.json().pid, pid, "the same server");
    const list = (await run(root, ["projects", "--json"], env)).json();
    assert.equal(list.projects[0].slug, "epsilon");
    assert.match((await run(root, ["list", "--json"], env)).json().url, /^http:\/\/epsilon\.localhost:\d+$/, "freym list and freym open link to the project");
  } finally {
    const stop = await run(root, ["serve", "--stop", "--json"], env);
    assert.equal(stop.json().stopped, true);
  }
  assert.throws(() => process.kill(pid, 0), "the server is gone");
});

test("a board.json that cannot be read: the canvas and freym serve say which file and why", async () => {
  const env = { BOARD_HOME: home() };
  const root = project("zeta");
  const { srv, info } = await startServer(root, env);
  const file = path.join(root, ".board", "board.json");
  try {
    const good = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, `<<<<<<< HEAD\n${good}`); // a git merge that stopped
    const r = await fetch(`${info.url}/api/board`);
    assert.equal(r.status, 500);
    const body = await r.json();
    assert.equal(body.ok, false);
    assert.equal(body.corrupt, true);
    assert.match(body.error, new RegExp(`^${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} is not valid JSON`));
    // What the canvas shows (02B): the short path, the line and the cause, with no piece of the file.
    const problem = async (text) => (fs.writeFileSync(file, text), (await (await fetch(`${info.url}/api/board`)).json()).problem);
    assert.equal(body.problem, ".board/board.json (line 1): Unexpected token '<'");
    const nine = Array.from({ length: 9 }, (_, i) => `  "k${i}": ${i},`).join("\n");
    assert.equal(await problem(`{\n${nine}\n}\n`), ".board/board.json (line 11): Expected double-quoted property name");
    assert.equal(await problem(`{\n${nine}\n  "last": @\n}\n`), ".board/board.json (line 11): Unexpected token '@'");
    assert.equal(await problem(""), ".board/board.json: Unexpected end of JSON input");
    assert.equal(await problem("{}"), '.board/board.json has no "nodes" array');
    // «Show file in Finder» is for this Mac's own canvas. Only the refusals: the real call opens Finder.
    for (const headers of [{ Origin: "https://evil.example" }, {}]) {
      const no = await fetch(`${info.url}/api/board/reveal`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: "{}" });
      assert.equal(no.status, 403, JSON.stringify(headers));
    }
    fs.writeFileSync(file, `<<<<<<< HEAD\n${good}`);
    const serve = await run(root, ["serve", "--json"], env);
    assert.equal(serve.code, 3);
    assert.match(serve.json().error, new RegExp(`^${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} is not valid JSON`));
    fs.writeFileSync(file, good);
    assert.equal((await fetch(`${info.url}/api/board`)).status, 200, "repaired: a reload is enough");
  } finally {
    srv.kill();
  }
  // No server yet: the same words, not «HTTP 500» from the one it would start.
  fs.writeFileSync(file, "{");
  const cold = await run(root, ["serve", "--json", "--port", "0"], { BOARD_HOME: home() });
  assert.equal(cold.code, 3);
  assert.match(cold.json().error, new RegExp(`^${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} is not valid JSON`));
});

test("DOM hint: a mark on a local page names the element under it", { skip: !hasChrome }, async () => {
  const env = { BOARD_HOME: home() };
  const root = project("zeta");
  fs.writeFileSync(
    path.join(root, "art", "hero.html"),
    `<!doctype html><style>body{margin:0;font:20px sans-serif}h1{margin:0;height:200px;background:#eee}p{margin:0;height:600px}</style><h1 id="hero">Big title</h1><p class="lead intro">Lead text</p>`,
  );
  const n = (await apply(root, { op: "add", src: "art/hero.html", title: "Hero", w: 800, h: 800 })).node;
  const { srv, info } = await startServer(root, env);
  try {
    const post = (body) =>
      fetch(`${info.url}/api/comments`, { method: "POST", headers: { "Content-Type": "application/json", Origin: info.url }, body: JSON.stringify(body) }).then((x) => x.json());
    const a = (await post({ op: "add", nodeId: n.id, text: "smaller", marks: [{ points: [[0.1, 0.05], [0.4, 0.15]] }] })).comment;
    const b = (await post({ op: "add", nodeId: n.id, text: "warmer", marks: [{ points: [[0.2, 0.5], [0.5, 0.6]] }] })).comment;
    const target = (c) => path.join(root, ".board", "context", c.id, "target.json");
    const el = async (c) => (await until(() => fs.existsSync(target(c)) && JSON.parse(fs.readFileSync(target(c), "utf8")).element, 40000));
    assert.deepEqual(await el(a), { selector: "h1#hero", tag: "h1", text: "Big title" });
    assert.equal((await el(b)).selector, "p.lead.intro");
    await post({ op: "send" });
    assert.match((await run(root, ["comments"], env)).out, /element: h1#hero "Big title"/);
  } finally {
    srv.kill();
  }
});

test("a mark on a scrolled page: the hint and the picture use the scroll; a frame gets the scroll script, a tab the file", { skip: !hasChrome }, async () => {
  const env = { BOARD_HOME: home() };
  const root = project("zeta-scroll");
  const file = path.join(root, "art", "long.html");
  // scroll-behavior: smooth: the frame page must still land at once
  fs.writeFileSync(
    file,
    `<!doctype html><style>html{scroll-behavior:smooth}body{margin:0;font:20px sans-serif}section{height:1000px}</style><section id="hero">Hero</section><section id="low" class="tail">Lower part</section>`,
  );
  const n = (await apply(root, { op: "add", src: "art/long.html", title: "Long", w: 800, h: 800 })).node;
  const { srv, info } = await startServer(root, env);
  try {
    // a new tab (or any non-frame load) gets the file byte for byte; a frame gets the script at the end
    const plain = await fetch(`${info.artifactBase}/art/long.html`).then((r) => r.text());
    assert.equal(plain, fs.readFileSync(file, "utf8"));
    const framed = await fetch(`${info.artifactBase}/art/long.html`, { headers: { "Sec-Fetch-Dest": "iframe" } });
    const body = await framed.text();
    // the frame copy carries source stamps for the Edit tool (stamp.ts); without them it is the file
    assert.ok(body.includes(' data-freym-at="'), "the frame copy has source stamps");
    // the weight probe (frameweight.ts) and the pause (framepause.ts) go early: right after the doctype here (no <head>)
    const probe = /<script>\(function frameWeight\(\)[\s\S]*?\)\(\)<\/script><script>\(function framePause\(\)[\s\S]*?\)\(\)<\/script>/.exec(body);
    assert.ok(probe && probe.index === "<!doctype html>".length, "the weight probe and the pause come before the page's own scripts");
    assert.ok(body.replace(probe[0], "").replace(/ data-freym-at="\d+"/g, "").startsWith(plain) && body.includes('freym:"scroll"'), "the scroll script follows the file");
    assert.ok(body.includes('d.freym==="anchor"') && body.includes('freym:"pins"') && body.includes("e.source!==parent"), "it answers the canvas about pins, only to its parent");
    // fetch asks for gzip and unpacks it, so the header counts the packed bytes: ask for the plain bytes
    const unpacked = await fetch(`${info.artifactBase}/art/long.html`, { headers: { "Sec-Fetch-Dest": "iframe", "Accept-Encoding": "identity" } });
    assert.equal(unpacked.headers.get("content-encoding"), null);
    assert.equal(Number(unpacked.headers.get("content-length")), Buffer.byteLength(await unpacked.text()));
    const tab = await fetch(`${info.artifactBase}/art/long.html`, { headers: { "Sec-Fetch-Dest": "document" } }).then((r) => r.text());
    assert.equal(tab, plain);
    const post = (b) =>
      fetch(`${info.url}/api/comments`, { method: "POST", headers: { "Content-Type": "application/json", Origin: info.url }, body: JSON.stringify(b) }).then((x) => x.json());
    // only numbers survive; a page at the top keeps no scroll
    const top = (await post({ op: "add", nodeId: n.id, text: "x", marks: [{ points: [[0.1, 0.1]] }], markScroll: { x: -4, y: "900" } })).comment;
    assert.equal(top.markScroll, undefined);
    // drawn 1000 px down: the top of the view is the lower section
    const c = (await post({ op: "add", nodeId: n.id, text: "this", send: true, marks: [{ points: [[0.1, 0.1], [0.3, 0.2]] }], markScroll: { x: 0, y: 1000.4 } })).comment;
    assert.deepEqual(c.markScroll, { x: 0, y: 1000 });
    const tf = path.join(root, ".board", "context", c.id, "target.json");
    const t = await until(() => fs.existsSync(tf) && JSON.parse(fs.readFileSync(tf, "utf8")).page && JSON.parse(fs.readFileSync(tf, "utf8")), 40000);
    assert.equal(t.element.selector, "section#low", "not the hero that is there when the page is at the top");
    assert.deepEqual([t.scroll.x, t.scroll.y], [0, 1000]);
    assert.deepEqual(t.page.y, [1080, 1160]);
    // the picture too: the scrolled one is not the one of the page at its top
    const shot = (id) => path.join(root, ".board", "context", id, "page.png");
    await until(() => fs.existsSync(path.join(root, ".board", "context", top.id, "drawn")), 40000);
    assert.ok(fs.existsSync(shot(top.id)) && fs.existsSync(shot(c.id)));
    assert.notDeepEqual(fs.readFileSync(shot(c.id)), fs.readFileSync(shot(top.id)), "the scrolled page has its own picture");
    assert.match((await run(root, ["comments"], env)).out, /y 10–20%, on the page scrolled to y 1000 px → .*element: section#low "Lower part"/);
  } finally {
    srv.kill();
  }
});



test("a mark on a video uses the frame at the time it was drawn", { skip: !hasChrome }, async () => {
  const env = { BOARD_HOME: home() };
  const root = project("theta");
  const mp4 = path.join(root, "art", "clip.mp4");
  const made = await new Promise((resolve) => {
    const p = spawn("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=320x180:rate=10:duration=3", "-pix_fmt", "yuv420p", mp4]);
    p.on("close", (c) => resolve(c === 0));
    p.on("error", () => resolve(false));
  });
  if (!made) return;
  const v = (await apply(root, { op: "add", src: "art/clip.mp4", title: "Clip", w: 320, h: 180 })).node;
  const { srv, info } = await startServer(root, env);
  try {
    const c = (
      await fetch(`${info.url}/api/comments`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: info.url },
        body: JSON.stringify({ op: "add", nodeId: v.id, text: "here", marks: [{ points: [[0.2, 0.2], [0.6, 0.5]] }], markTime: 2.04 }),
      }).then((r) => r.json())
    ).comment;
    assert.equal(c.markTime, 2.04);
    const tj = path.join(root, ".board", "context", c.id, "target.json");
    const t = await until(() => fs.existsSync(tj) && JSON.parse(fs.readFileSync(tj, "utf8")).time, 40000);
    assert.equal(t, 2.04);
    assert.ok(fs.existsSync(path.join(root, ".board", "context", c.id, "frame.jpg")), "the frame at 2.04 s");
  } finally {
    srv.kill();
  }
});

/** A PNG header with the IHDR size (the server reads the size; it never decodes the pixels). */
function pngOf(w, h) {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write("IHDR", 12, "latin1");
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  b[24] = 8;
  b[25] = 2;
  return b;
}

test("images: an upload from the canvas becomes an image node in freym/uploads/ (the work folder); other origins, non-images and big files are refused", async () => {
  const env = { BOARD_HOME: home() };
  const root = project("delta");
  const { srv, info } = await startServer(root, env);
  try {
    const up = (query, body, headers = {}) =>
      fetch(`${info.url}/api/upload?${new URLSearchParams(query)}`, {
        method: "POST",
        headers: { "Content-Type": "image/png", Origin: info.url, ...headers },
        body,
      });
    const png = pngOf(400, 200);
    const r = await up({ page: "main", name: "My Shot.png", x: "100", y: "100", center: "1" }, png);
    assert.equal(r.status, 200);
    const node = (await r.json()).node;
    assert.match(node.src, /^freym\/uploads\/\d{8}-\d{6}-my-shot\.png$/);
    assert.equal(node.title, "My Shot");
    assert.deepEqual([node.x, node.y, node.w, node.h], [-100, 0, 400, 200], "centred on the drop point, natural size");
    assert.deepEqual(fs.readFileSync(path.join(root, node.src)), png);
    assert.equal(readBoard(root).nodes.find((n) => n.id === node.id).src, node.src);

    // the same name again: a new file, never over the old one; a path in the name stays a name
    const again = (await (await up({ page: "main", name: "My Shot.png" }, png)).json()).node;
    assert.notEqual(again.src, node.src);
    const sneaky = (await (await up({ page: "main", name: "../../.board/board.json" }, png)).json()).node;
    assert.match(sneaky.src, /^freym\/uploads\/\d{8}-\d{6}-board(-\d+)?\.png$/);

    // a phone photo: stored 800×600 with EXIF orientation 6, shown upright → a portrait node
    const app1 = Buffer.concat([
      Buffer.from("Exif\0\0", "latin1"),
      Buffer.from([0x4d, 0x4d, 0x00, 0x2a, 0, 0, 0, 8]), // TIFF, big-endian, IFD0 at 8
      Buffer.from([0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0, 0, 0]), // 1 entry: Orientation = 6
    ]);
    const sideways = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe1]),
      Buffer.from([0, app1.length + 2]),
      app1,
      Buffer.from([0xff, 0xc0, 0, 17, 8, 0x02, 0x58, 0x03, 0x20, 3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0]), // SOF0 600 high, 800 wide
      Buffer.from([0xff, 0xd9]),
    ]);
    const portrait = (await (await up({ page: "main", name: "IMG_1234.JPG" }, sideways, { "Content-Type": "image/jpeg" })).json()).node;
    assert.deepEqual([portrait.w, portrait.h], [600, 800], "turned upright as the browser shows it");

    const files = () => fs.readdirSync(path.join(root, "freym", "uploads")).length;
    const before = files();
    assert.equal((await up({ page: "main" }, png, { Origin: "http://evil.localhost" })).status, 403, "another origin");
    assert.equal((await up({ page: "main" }, png, { Origin: "" })).status, 403, "no origin");
    assert.equal((await up({ page: "main" }, png, { "Content-Type": "text/plain" })).status, 403, "a form type");
    assert.equal((await up({ page: "main" }, "hello, not a picture")).status, 400, "not an image");
    assert.equal((await up({ page: "main" }, '<svg xmlns="http://www.w3.org/2000/svg"><script>x</script></svg>', { "Content-Type": "image/svg+xml" })).status, 400, "no SVG");
    assert.equal((await up({ page: "nope" }, png)).status, 404, "unknown page");
    assert.equal(files(), before, "a refused upload leaves no file");

    // too big: refused from the Content-Length, before the body is read
    const u = new URL(info.url);
    const big = await new Promise((resolve, reject) => {
      const rq = http.request(
        { host: "127.0.0.1", port: u.port, path: "/api/upload?page=main", method: "POST", headers: { Host: u.host, Origin: info.url, "Content-Type": "image/png", "Content-Length": 41 * 1024 * 1024 } },
        (res) => {
          res.resume();
          resolve(res.statusCode);
          rq.destroy();
        },
      );
      rq.on("error", reject);
      rq.write(png);
    });
    assert.equal(big, 413);
    assert.equal(files(), before);
  } finally {
    srv.kill();
  }
});

test("videos: upload from canvas creates a video node with upright ffprobe size, serves HTTP Range 206, copies cleanly, and enforces magic bytes & limits", async () => {
  const { sniffImage, sniffVideo, sniffMedia } = await import("../dist/upload.js");
  // Magic-byte sniffing: MP4, MOV, M4V, WebM; AVIF/HEIC stay images; junk stays null.
  const ftyp = (major, compat = "") => {
    const len = 16 + compat.length;
    const b = Buffer.alloc(len);
    b.writeUInt32BE(len, 0);
    b.write("ftyp", 4, "latin1");
    b.write(major, 8, "latin1");
    if (compat) b.write(compat, 16, "latin1");
    return b;
  };
  assert.equal(sniffVideo(ftyp("isom", "iso2mp41")), "mp4");
  assert.equal(sniffVideo(ftyp("qt  ", "qt  ")), "mov");
  assert.equal(sniffVideo(ftyp("M4V ", "M4V isom")), "m4v");
  assert.equal(sniffVideo(Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84]), Buffer.from("webm\0\0\0\0", "latin1")])), "webm");
  assert.equal(sniffVideo(ftyp("avif", "mif1")), null, "AVIF stays an image");
  assert.equal(sniffImage(ftyp("avif", "mif1")), "avif");
  assert.equal(sniffVideo(ftyp("heic", "mif1")), null, "HEIC stays an image");
  assert.equal(sniffMedia(Buffer.from("plain text file not media")), null);
  // Sound and a camera's raw picture in the same container, with a video's brand among the others.
  for (const major of ["M4A ", "M4B ", "M4P ", "crx "]) assert.equal(sniffMedia(ftyp(major, "isommp42")), null, `${major}is no video`);

  const hasFfmpeg = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;
  if (!hasFfmpeg) return;

  const env = { BOARD_HOME: home() };
  const root = project("vidlab");
  const { srv, info } = await startServer(root, env);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "freym-vid-test-"));
  try {
    const mp4Path = path.join(tmpDir, "demo.mp4");
    const rotPath = path.join(tmpDir, "portrait.mp4");
    const mk1 = spawnSync("ffmpeg", ["-y", "-f", "lavfi", "-i", "color=c=blue:s=320x240:d=0.4", "-c:v", "libx264", "-pix_fmt", "yuv420p", mp4Path], { stdio: "ignore" });
    assert.equal(mk1.status, 0, "ffmpeg built test mp4");
    const rawRotPath = path.join(tmpDir, "portrait-raw.mp4");
    const mk2a = spawnSync(
      "ffmpeg",
      ["-y", "-f", "lavfi", "-i", "color=c=green:s=640x360:d=0.4", "-c:v", "libx264", "-pix_fmt", "yuv420p", rawRotPath],
      { stdio: "ignore" },
    );
    assert.equal(mk2a.status, 0, "ffmpeg built raw portrait test mp4");
    const mk2 = spawnSync("ffmpeg", ["-y", "-display_rotation", "90", "-i", rawRotPath, "-c", "copy", rotPath], { stdio: "ignore" });
    assert.equal(mk2.status, 0, "ffmpeg wrote displaymatrix rotation=90");

    const mp4Bytes = fs.readFileSync(mp4Path);
    const up = (query, body, headers = {}) =>
      fetch(`${info.url}/api/upload?${new URLSearchParams(query)}`, {
        method: "POST",
        headers: { "Content-Type": "video/mp4", Origin: info.url, ...headers },
        body,
      });

    const r = await up({ page: "main", name: "Demo Clip.mp4", x: "500", y: "400", center: "1" }, mp4Bytes);
    assert.equal(r.status, 200);
    const node = (await r.json()).node;
    assert.match(node.src, /^freym\/uploads\/\d{8}-\d{6}-demo-clip\.mp4$/);
    assert.equal(node.title, "Demo Clip");
    assert.deepEqual([node.w, node.h], [320, 240], "natural ffprobe size");
    assert.deepEqual([node.x, node.y], [340, 280], "centered on drop point");
    assert.deepEqual(fs.readFileSync(path.join(root, node.src)), mp4Bytes);

    // Rotated portrait phone clip (stored 640x360 with rotate=90) becomes upright 360x640.
    const rRot = await up({ page: "main", name: "Phone.mp4" }, fs.readFileSync(rotPath));
    assert.equal(rRot.status, 200);
    const rotNode = (await rRot.json()).node;
    assert.deepEqual([rotNode.w, rotNode.h], [360, 640], "rotated portrait video placed upright");

    // Artifact server supports HTTP byte Range (206 Partial Content) for scrubbing and Safari playback.
    const rangeRes = await fetch(`${info.artifactBase}/${node.src}`, { headers: { Range: "bytes=0-63" } });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get("accept-ranges"), "bytes");
    assert.equal(rangeRes.headers.get("content-range"), `bytes 0-63/${mp4Bytes.length}`);
    assert.deepEqual(Buffer.from(await rangeRes.arrayBuffer()), mp4Bytes.subarray(0, 64));

    const badRange = await fetch(`${info.artifactBase}/${node.src}`, { headers: { Range: `bytes=${mp4Bytes.length + 10}-` } });
    assert.equal(badRange.status, 416);

    // Copying a video node on the board clones its file and creates a new video node.
    const copyRes = await fetch(`${info.url}/api/ops`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: info.url },
      body: JSON.stringify({ op: "copy", page: "main", items: [{ id: node.id, x: 900, y: 400 }] }),
    }).then((x) => x.json());
    assert.equal(copyRes.ok, true);
    assert.equal(copyRes.nodes.length, 1);
    assert.notEqual(copyRes.nodes[0].src, node.src);
    assert.match(copyRes.nodes[0].src, /\.mp4$/);
    assert.deepEqual(fs.readFileSync(path.join(root, copyRes.nodes[0].src)), mp4Bytes);

    // Non-video bytes with video/mp4 header are refused; oversized video > 250 MB gets 413.
    assert.equal((await up({ page: "main", name: "fake.mp4" }, Buffer.from("not a real video"))).status, 400);
    const u = new URL(info.url);
    const tooBigVid = await new Promise((resolve, reject) => {
      const rq = http.request(
        { host: "127.0.0.1", port: u.port, path: "/api/upload?page=main&name=huge.mp4", method: "POST", headers: { Host: u.host, Origin: info.url, "Content-Type": "video/mp4", "Content-Length": 251 * 1024 * 1024 } },
        (res) => {
          res.resume();
          resolve(res.statusCode);
          rq.destroy();
        },
      );
      rq.on("error", reject);
      rq.write(mp4Bytes.subarray(0, 64));
    });
    assert.equal(tooBigVid, 413);

    // /api/paste-clipboard enforces canvas Origin.
    const badOrigin = await fetch(`${info.url}/api/paste-clipboard`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://evil.localhost" },
      body: JSON.stringify({ page: "main" }),
    });
    assert.equal(badOrigin.status, 403);
  } finally {
    srv.kill();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

/** One request with exact headers and a raw path (fetch sets its own Sec-Fetch-Site); only the head is read. */
const head = (info, pathname, { method = "GET", host = new URL(info.url).host, headers = {} } = {}) =>
  new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port: info.port, path: pathname, method, headers: { Host: host, ...headers } }, (res) => {
      resolve({ status: res.statusCode, headers: res.headers });
      res.destroy();
    });
    r.on("error", reject);
    r.end();
  });

test("routes: /events is GET only; an SVG on the project list runs no script", async () => {
  const env = { BOARD_HOME: home() };
  const root = project("guards");
  fs.writeFileSync(path.join(root, "art", "logo.svg"), '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>1</script></svg>');
  const svg = (await apply(root, { op: "add", src: "art/logo.svg", title: "Logo" })).node;
  const { srv, info } = await startServer(root, env);
  try {
    // a POST or a HEAD opened a stream that counted as an open canvas
    for (const method of ["POST", "HEAD"]) assert.equal((await head(info, "/events", { method })).status, 405, method);
    assert.equal((await head(info, "/events")).status, 200);
    // a project's own file on the hub's origin
    const thumb = await head(info, `/thumb/guards/${svg.id}`, { host: `localhost:${info.port}` });
    assert.deepEqual([thumb.status, thumb.headers["content-type"]], [200, "image/svg+xml"]);
    assert.equal(thumb.headers["content-security-policy"], "script-src 'none'; object-src 'none'");
  } finally {
    srv.kill();
  }
});

test("routes: the agent panel's words go to this canvas only, not to a page on the board or another site", async () => {
  const env = { BOARD_HOME: home(), HOME: home(), FREYM_CLAUDE_BIN: "/nonexistent/claude" };
  const root = project("panel-guards");
  const { srv, info } = await startServer(root, env);
  try {
    const id = "claude:11111111-2222-3333-4444-555555555555";
    for (const route of ["sessions", `stream?id=${id}`, `team?id=${id}`, `picture?id=${id}&pic=0-10-0`]) {
      for (const site of ["cross-site", "same-site", "none"]) assert.equal((await head(info, `/api/agents/${route}`, { headers: { "Sec-Fetch-Site": site } })).status, 403, `${route} from ${site}`);
      // the files origin (a page on the board) has no such route at all
      const files = await head(info, `/api/agents/${route}`, { host: new URL(info.artifactBase).host, headers: { "Sec-Fetch-Site": "same-origin" } });
      assert.equal(files.status, 404, `${route} on the files origin`);
      const own = await head(info, `/api/agents/${route}`, { headers: { "Sec-Fetch-Site": "same-origin" } });
      assert.equal(own.status, route === "sessions" ? 200 : 404, route);
      assert.equal(own.headers["access-control-allow-origin"], undefined);
    }
  } finally {
    srv.kill();
  }
});

test("a settings panel that cannot be drawn answers 500 and the server goes on", async () => {
  // A copy of dist/ next to a canvas build whose stylesheet is a folder: the read fails inside settingsPanelPage.
  const repo = path.resolve(path.dirname(CLI), "..");
  const copy = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "board-broken-ui-")));
  fs.cpSync(path.join(repo, "dist"), path.join(copy, "dist"), { recursive: true });
  fs.copyFileSync(path.join(repo, "package.json"), path.join(copy, "package.json"));
  fs.symlinkSync(path.join(repo, "node_modules"), path.join(copy, "node_modules"));
  fs.mkdirSync(path.join(copy, "ui-dist", "assets", "x.css"), { recursive: true });
  fs.writeFileSync(path.join(copy, "ui-dist", "index.html"), '<link rel="stylesheet" href="/assets/x.css">');
  const root = project("panel");
  fs.writeFileSync(
    path.join(root, "art", "s.html"),
    '<!doctype html><html><head><script type="application/freym-settings">{"title":"S","params":{"on":{"group":"G","label":"On","type":"boolean","default":true,"attr":"on"}}}</script><style>[data-on="false"] h1{display:none}</style></head><body><h1>s</h1></body></html>',
  );
  const page = (await apply(root, { op: "add", src: "art/s.html" })).node;
  const panel = (await apply(root, { op: "add", kind: "settings", target: page.id })).node;
  const { srv, info } = await startServer(root, { BOARD_HOME: home(), FREYM_AUTO_UPDATE: "0" }, path.join(copy, "dist", "cli.js"));
  try {
    const url = `${info.artifactBase}/__board/settings-panel/${panel.id}`;
    assert.equal((await fetch(url)).status, 500);
    assert.equal((await fetch(url)).status, 500, "the server is still there");
    assert.equal((await fetch(`${info.url}/api/board`)).status, 200);
  } finally {
    srv.kill();
    fs.rmSync(copy, { recursive: true, force: true });
  }
});

test("a body over the limit gets an answer: 413 for a comment and an op, so the canvas sends the comment without the page's DOM", async () => {
  const env = { BOARD_HOME: home() };
  const root = project("large");
  const a = (await apply(root, { op: "add", src: "art/a.html", title: "A" })).node;
  const { srv, info } = await startServer(root, env);
  try {
    // over the limit (8 MB on the Mac): the canvas gets an answer each time, so it sends the comment without
    // the page's DOM (ui/api.ts postComment). Before, the socket closed and the canvas saw a network error.
    const H = { "Content-Type": "application/json", Origin: info.url };
    const post = (route, body) => fetch(`${info.url}${route}`, { method: "POST", headers: H, body: JSON.stringify(body) });
    for (let i = 0; i < 6; i++) {
      const r = await post("/api/comments", { op: "add", nodeId: a.id, text: "x", state: "d".repeat(9 * 1024 * 1024) });
      assert.equal(r.status, 413);
      assert.equal((await r.json()).ok, false);
    }
    assert.equal((await post("/api/ops", { op: "add", text: "d".repeat(4 * 1024 * 1024) })).status, 413, "large pen strokes");
    // a route with a small limit still answers, with the words that it had
    const small = await post("/api/view", { page: "d".repeat(3 * 1024 * 1024) });
    assert.deepEqual([small.status, (await small.json()).ok], [400, false]);
    assert.equal((await post("/api/comments", { op: "add", nodeId: a.id, text: "x" })).status, 200, "the next comment goes through");
  } finally {
    srv.kill();
  }
});
