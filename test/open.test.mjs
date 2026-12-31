// What this version of freym promises: a canvas on this computer, with no connection to the outside. The commands are a
// written list, a board works from the command to the canvas, and the canvas asks no other host for anything.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { hasChrome, launch, openTab } from "../dist/cdp.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "dist/cli.js");
const built = fs.existsSync(path.join(ROOT, "ui-dist/index.html"));
const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const root = tmp("open-project-");
// Each freym process (the commands and the server) writes down the address of every connection that it opens.
const guard = path.join(tmp("open-guard-"), "guard.mjs");
const calls = guard.replace("guard.mjs", "calls.txt");
fs.writeFileSync(
  guard,
  `import fs from "node:fs";
import net from "node:net";
const connect = net.Socket.prototype.connect;
if ((process.argv[1] ?? "").startsWith(${JSON.stringify(path.join(ROOT, "dist"))}))
  net.Socket.prototype.connect = function (...a) {
    const o = Array.isArray(a[0]) ? a[0][0] : typeof a[0] === "object" ? a[0] : { port: a[0], host: a[1] };
    if (!o.path) fs.appendFileSync(${JSON.stringify(calls)}, (o.host ?? "localhost") + "\\n");
    return connect.apply(this, a);
  };
`,
);
const env = { ...process.env, BOARD_HOME: tmp("open-home-"), HOME: tmp("open-user-"), NODE_OPTIONS: `--import=${pathToFileURL(guard)}` };
const freym = (...args) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: root, env, encoding: "utf8", timeout: 60_000 });
  return { code: r.status, out: r.stdout + r.stderr };
};
const id = (r) => /\bn_[0-9a-f]{6}\b/.exec(r.out)?.[0];
let srv;
let url;
let page;

const PAGE = `<!doctype html><html><head><title>Hero</title>
<script type="application/freym-settings">{ "params": { "size": { "label": "Size", "type": "range", "min": 20, "max": 120, "step": 1, "default": 48, "var": "--size" } } }</script>
<style>:root { --size: 48; } h1 { font: 500 calc(var(--size) * 1px) sans-serif; }</style></head><body><h1>Hello</h1></body></html>`;

before(async () => {
  fs.writeFileSync(path.join(root, "hero.html"), PAGE);
  assert.equal(freym("init").code, 0);
  srv = spawn(process.execPath, [CLI, "serve", "--foreground", "--port", "0"], { cwd: root, env, stdio: "ignore" });
  const file = path.join(root, ".board/server.json");
  for (let i = 0; i < 300 && !url; i++) {
    await sleep(50);
    try {
      url = JSON.parse(fs.readFileSync(file, "utf8")).url;
    } catch {
      /* not up yet */
    }
  }
  assert.ok(url, "the server is up");
});
after(() => srv?.kill());

/** An address of a *.localhost name, without a lookup of the name. */
const get = (u, p) =>
  new Promise((resolve, reject) => {
    const at = new URL(p, u);
    http.get({ host: "127.0.0.1", port: at.port, path: at.pathname + at.search, headers: { host: at.host } }, (r) => {
      let body = "";
      r.on("data", (d) => (body += d));
      r.on("end", () => resolve({ status: r.statusCode, body }));
    }).on("error", reject);
  });

test("from the command to the board: a page with its settings, a title, a note, a link", async () => {
  page = freym("add", "hero.html", "--title", "Hero", "--settings");
  assert.equal(page.code, 0, page.out);
  assert.equal(freym("settings", "check", "hero.html").code, 0);
  assert.equal(freym("text", "Options").code, 0);
  fs.writeFileSync(path.join(root, "note.md"), "# Why\n\nOne reason.\n");
  assert.equal(freym("text", "--file", "note.md").code, 0);
  assert.match(freym("link", id(page)).out, /localhost/);
  const board = JSON.parse(fs.readFileSync(path.join(root, ".board/board.json"), "utf8"));
  assert.deepEqual(board.nodes.map((n) => n.kind ?? "html").sort(), ["html", "settings", "text", "text"]);
});

test("a command that this version does not have says so", () => {
  const r = freym("no-such-command");
  assert.notEqual(r.code, 0);
  assert.match(freym("help").out, /freym init/);
  assert.match(freym("agent-help").out, /freym watch/);
});

test("the canvas shows the board and asks no other host for anything", { skip: (!hasChrome && "no Chrome") || (!built && "no ui-dist (npm run build)") }, async () => {
  const cdp = await launch();
  const asked = [];
  const broken = [];
  const off = cdp.on((e) => {
    if (e.method === "Network.requestWillBeSent") asked.push(e.params.request.url);
    if (e.method === "Network.responseReceived" && e.params.response.status >= 400) broken.push(`${e.params.response.status} ${e.params.response.url}`);
    if (e.method === "Runtime.exceptionThrown") broken.push(e.params.exceptionDetails.exception?.description ?? "an error in the page");
  });
  try {
    const tab = await openTab(cdp, 1280, 800);
    await cdp.send("Network.enable", {}, tab.sessionId);
    await cdp.send("Runtime.enable", {}, tab.sessionId);
    await cdp.send("Page.navigate", { url }, tab.sessionId);
    const nodes = async () => (await cdp.send("Runtime.evaluate", { expression: `document.querySelectorAll(".react-flow__node").length`, returnByValue: true }, tab.sessionId)).result.value;
    for (let i = 0; i < 300 && (await nodes()) < 4; i++) await sleep(50);
    assert.equal(await nodes(), 4);
    await sleep(2500);
    const out = asked.filter((u) => !/^(data|blob|about|chrome)/.test(u) && !/(^|\.)localhost$|^127\.0\.0\.1$/.test(new URL(u).hostname));
    assert.deepEqual(out, [], "no request leaves this computer");
    assert.deepEqual(broken, [], "no failed request, no error");
    assert.ok(asked.length > 3);
  } finally {
    if (typeof off === "function") off();
    await cdp.close();
  }
});

test("the server answers its own names only", async () => {
  assert.equal((await get(url, "/")).status, 200);
  const other = await new Promise((resolve, reject) => http.get({ host: "127.0.0.1", port: new URL(url).port, path: "/", headers: { host: "example.com" } }, (r) => (r.resume(), resolve(r.statusCode))).on("error", reject));
  assert.ok(other >= 400, `another name gets ${other}`);
});

test("freym itself connects to nothing outside this computer", async () => {
  assert.equal((await get(url, "/api/agents/providers")).status, 200); // the look for the agents on this computer
  assert.equal(freym("status").code, 0);
  assert.equal(freym("serve").code, 0); // finds the server that runs, over a local connection
  const hosts = fs.readFileSync(calls, "utf8").split("\n").filter(Boolean);
  assert.ok(hosts.length > 0, "the look at the connections works");
  assert.deepEqual(hosts.filter((h) => !/^(?:localhost|127\.0\.0\.1|::1)$|\.localhost$/.test(h)), []);
});
