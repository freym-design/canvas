import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

// A small limit, read when src/pagestate.ts loads: the dynamic imports come after it.
process.env.FREYM_STATE_DOM_LIMIT = "20000";
const { initBoard, apply, readBoard } = await import("../dist/store.js");
const { addComment, moveComments, readComments } = await import("../dist/comments.js");
const { stateSrc } = await import("../dist/pagestate.js");
const { hasChrome, launch, openTab } = await import("../dist/cdp.js");

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/cli.js");
const home = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "board-home-")));

const SETTINGS = `<script type="application/freym-settings">{"params":{"nav":{"label":"Nav","type":"select","options":["A","B"],"default":"A","attr":"nav"},"gap":{"label":"Bottom gap","type":"range","min":0,"max":60,"step":1,"unit":"px","default":12,"var":"--gap"}}}</script>`;

function project() {
  const root = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "board-state-"))), "proto");
  fs.mkdirSync(path.join(root, "art"), { recursive: true });
  fs.mkdirSync(path.join(root, "other"), { recursive: true });
  initBoard(root);
  fs.writeFileSync(path.join(root, "art", "index.html"), `<!doctype html><title>Home</title>${SETTINGS}<nav><a href="feed.html">Feed</a></nav>`);
  fs.writeFileSync(path.join(root, "art", "feed.html"), `<!doctype html><title>Feed</title><button id="tab-friends">Friends</button>`);
  fs.writeFileSync(path.join(root, "other", "x.html"), "<p>x</p>");
  fs.writeFileSync(path.join(root, "art", "pic.png"), Buffer.from("89504e470d0a1a0a", "hex"));
  return root;
}

function run(root, args, env = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { cwd: root, env: { ...process.env, ...env } });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", (code) => resolve({ code, out }));
  });
}

const pin = { x: 40, y: 30, el: { sel: "#tab-friends", fx: 0.5, fy: 0.5 } };

test("state: another file, a hash, settings, clicks and the DOM are kept; the line names them", async () => {
  const root = project();
  const page = (await apply(root, { op: "add", src: "art/index.html", title: "Proto", w: 390, h: 844 })).node;
  const { node: s } = await apply(root, { op: "add", kind: "settings", target: page.id });
  await apply(root, { op: "set", id: s.id, values: { nav: "B", gap: 27 } });

  // A followed link with a hash, two clicks (the second on the new page), the DOM after a tab switch.
  const dom = `<!DOCTYPE html>\n<html nav="B"><head><title>Feed</title></head><body><button id="tab-friends" class="on">Friends</button><input value="Ann"></body></html>`;
  const c = await addComment(root, page.id, "make this tab coral", "you", {
    send: true,
    pin,
    state: {
      [page.id]: {
        href: "/art/feed.html#friends",
        base: "/art/feed.html#friends",
        clicks: [
          { sel: "nav > a", text: "Feed", href: "/art/index.html" },
          { sel: "#tab-friends", text: "Friends", href: "/art/feed.html#friends" },
          { kind: "change", sel: "input", text: "Name", value: "Ann", href: "/art/feed.html#friends" },
        ],
        dom,
      },
    },
  });
  const st = c.state[page.id];
  assert.equal(st.at, "feed.html#friends", "the address, relative to the node's file");
  assert.deepEqual(st.settings, { nav: "B", gap: 27 }, "the wired settings node's unsaved values, from the board");
  assert.equal(st.settingsNode, s.id);
  assert.deepEqual(st.clicks, [
    { sel: "nav > a", text: "Feed" },
    { sel: "#tab-friends", text: "Friends", on: "feed.html" },
    { kind: "change", sel: "input", text: "Name", value: "Ann", on: "feed.html" },
  ]);
  assert.equal(st.dom, "state.html");
  const file = path.join(root, ".board", "context", c.id, "state.html");
  const saved = fs.readFileSync(file, "utf8");
  assert.ok(saved.startsWith("<!DOCTYPE html>"), "the doctype stays");
  assert.ok(saved.includes('<head><base href="/art/feed.html">'), "the server's base: the page's real folder");

  // The pictures load the DOM the user saw; without it (the folder went), the address with the settings.
  assert.deepEqual(stateSrc(root, c.id, page, st), { src: `/__board/state/${c.id}/state.html`, more: {} });
  assert.deepEqual(stateSrc(root, c.id, page, { ...st, dom: undefined }), { src: "/art/feed.html", more: { hash: "#friends", set: '{"nav":"B","gap":27}' } });

  // The page that takes the picture reads the hash as it is.
  const { FRAME_PAGE } = await import("../dist/snapshot.js");
  const check = new Function("q", `${FRAME_PAGE.split("\n").find((l) => l.startsWith("const hash = "))} return hash;`);
  const kept = (h) => check(new URLSearchParams({ hash: h }));
  assert.deepEqual(["#friends", "#settings/s?x=1", "#a b", "#<b>", "x"].map(kept), ["#friends", "#settings/s?x=1", "", "", ""]);

  const env = { BOARD_HOME: home() };
  const r = await run(root, ["comments"], env);
  assert.equal(r.code, 0, r.out);
  const line = r.out.split("\n").find((l) => l.startsWith(c.id));
  assert.match(line, /· state: on art\/feed\.html#friends \(the node's file is art\/index\.html\): open that address/);
  assert.match(line, /settings not saved into the page \(settings node n_[0-9a-z]+\): Nav = B, Bottom gap = 27px/);
  assert.match(line, /after 3 clicks since the page loaded: «Feed» nav > a; «Friends» #tab-friends on art\/feed\.html; set «Name» to «Ann» input on art\/feed\.html/);
  assert.match(line, new RegExp(`the page as the user saw it: \\.board/context/${c.id}/state\\.html`));

  const j = JSON.parse((await run(root, ["comments", "--json"], env)).out).comments.find((x) => x.comment.id === c.id);
  assert.equal(j.state[page.id].place, "art/feed.html#friends");
  assert.equal(j.state[page.id].domFile, `.board/context/${c.id}/state.html`);

  // The folder goes a day after the comment closed: the line says the pictures come from the address.
  fs.rmSync(path.join(root, ".board", "context", c.id), { recursive: true });
  const r2 = await run(root, ["comments"], env);
  assert.match(r2.out, /the page as the user saw it is gone \(closed a day\): the pictures are drawn from the address/);
});

test("state: a hash on the node's own file; nothing new = no state; settings alone come from the board", async () => {
  const root = project();
  const page = (await apply(root, { op: "add", src: "art/index.html", title: "Proto", w: 390, h: 844 })).node;
  const a = await addComment(root, page.id, "x", "you", { pin, state: { [page.id]: { href: "/art/index.html#tab=2" } } });
  assert.deepEqual(a.state, { [page.id]: { at: "#tab=2" } });
  const b = await addComment(root, page.id, "x", "you", { pin, state: { [page.id]: { href: "/art/index.html" } } });
  assert.equal(b.state, undefined, "the node's own file, no clicks: no state");
  // An older canvas sends nothing: the settings still come from the board.
  const { node: s } = await apply(root, { op: "add", kind: "settings", target: page.id });
  await apply(root, { op: "set", id: s.id, values: { gap: 40, nope: 1 } });
  const c = await addComment(root, page.id, "x", "you", { pin });
  assert.deepEqual(c.state[page.id].settings, { gap: 40 }, "only the names the page declares");
  // A picture node never has a state.
  const pic = (await apply(root, { op: "add", src: "art/pic.png", title: "Pic", w: 100, h: 100 })).node;
  const d = await addComment(root, pic.id, "x", "you", { pin: { x: 0.5, y: 0.5 }, state: { [pic.id]: { href: "/art/feed.html" } } });
  assert.equal(d.state, undefined);
});

test("state: a path outside the project, a hidden one, another origin or no file is refused; the comment stays", async () => {
  const root = project();
  fs.writeFileSync(path.join(path.dirname(root), "secret.html"), "<p>s</p>");
  const page = (await apply(root, { op: "add", src: "art/index.html", title: "Proto", w: 390, h: 844 })).node;
  for (const href of ["//evil.com/x.html", "http://evil.com/a.html", "/../secret.html", "/%2e%2e/secret.html", "/.board/comments.json", "/art/missing.html", "art/feed.html", "/art/feed.html\n", 42]) {
    const c = await addComment(root, page.id, "x", "you", { pin, state: { [page.id]: { href, base: href, clicks: [{ sel: "a", href }] } } });
    assert.equal(c.state?.[page.id]?.at, undefined, `refused: ${JSON.stringify(href)}`);
    assert.deepEqual(c.state[page.id].clicks, [{ sel: "a" }], `a click keeps no page outside: ${JSON.stringify(href)}`);
  }
  // Another folder of the project is fine.
  const ok = await addComment(root, page.id, "x", "you", { pin, state: { [page.id]: { href: "/other/x.html?step=2" } } });
  assert.equal(ok.state[page.id].at, "../other/x.html?step=2");
  // The DOM's base outside the project: the server puts the node's own file.
  const d = await addComment(root, page.id, "x", "you", { pin, state: { [page.id]: { href: "/../secret.html", base: "//evil.com/", dom: "<html><head></head><body>hi</body></html>" } } });
  assert.ok(fs.readFileSync(path.join(root, ".board", "context", d.id, "state.html"), "utf8").includes('<base href="/art/index.html">'));
  // Not a state at all: the comment still goes.
  for (const state of ["x", [1], null, { [page.id]: "x" }]) assert.ok((await addComment(root, page.id, "x", "you", { pin, state })).id);
});

test("state: 30 clicks at most; a DOM past the limit is not kept and the line says so", async () => {
  const root = project();
  const page = (await apply(root, { op: "add", src: "art/index.html", title: "Proto", w: 390, h: 844 })).node;
  const clicks = Array.from({ length: 35 }, (_, i) => ({ sel: `#b${i}`, text: `B${i}` }));
  const big = "<html><body>" + "x".repeat(25_000) + "</body></html>";
  const c = await addComment(root, page.id, "x", "you", { send: true, pin, state: { [page.id]: { clicks, more: 2, dom: big } } });
  const st = c.state[page.id];
  assert.equal(st.clicks.length, 30);
  assert.equal(st.clicks[0].sel, "#b5", "the last 30");
  assert.equal(st.more, 7, "the 5 cut here and the 2 the canvas cut");
  assert.equal(st.dom, undefined);
  assert.equal(st.domSkipped, big.length);
  assert.equal(fs.existsSync(path.join(root, ".board", "context", c.id, "state.html")), false);
  // The frame said it was too large (it sent its size only).
  const d = await addComment(root, page.id, "x", "you", { pin, state: { [page.id]: { href: "/art/feed.html", bytes: 4_200_000 } } });
  assert.equal(d.state[page.id].domSkipped, 4_200_000);
  const r = await run(root, ["comments"], { BOARD_HOME: home() });
  assert.match(r.out, new RegExp(`${c.id} .*after 37 clicks since the page loaded: … 29 before, then «B27» #b27;`));
  assert.match(r.out, /the page as the user saw it was too large to keep \(4\.2 MB > 0 MB\): the pictures are drawn from the address/);
});

test("state: a task keeps the state of each of its pages; a pin moved to another node drops its state", async () => {
  const root = project();
  const a = (await apply(root, { op: "add", src: "art/index.html", title: "Home", w: 390, h: 844 })).node;
  const b = (await apply(root, { op: "add", src: "art/feed.html", title: "Feed", w: 390, h: 844 })).node;
  const t = await addComment(root, null, "same gap on both", "you", {
    task: { nodes: [a.id] },
    page: "main",
    send: true,
    state: { [a.id]: { href: "/art/index.html#x", dom: "<html><head></head><body>a</body></html>" }, [b.id]: { href: "/art/feed.html", clicks: [{ sel: "#tab-friends", text: "Friends" }] }, n_nope: { href: "/art/feed.html" } },
  });
  assert.deepEqual(Object.keys(t.state).sort(), [a.id, b.id].sort(), "its node and a page the canvas sent (a node it touched); no unknown node");
  assert.equal(t.state[a.id].dom, `state-${a.id}.html`);
  assert.ok(fs.existsSync(path.join(root, ".board", "context", t.id, `state-${a.id}.html`)));
  const r = await run(root, ["comments"], { BOARD_HOME: home() });
  const line = r.out.split("\n").find((l) => l.startsWith(t.id));
  assert.match(line, new RegExp(`· state of "Home" ${a.id}: on art/index\\.html#x .*· state of "Feed" ${b.id}: after 1 click since the page loaded: «Friends» #tab-friends`));

  const c = await addComment(root, a.id, "x", "you", { pin, state: { [a.id]: { href: "/art/feed.html" } } });
  const [same] = await moveComments(root, [c.id], a.id, { pin: { x: 10, y: 10 } });
  assert.equal(same.state[a.id].at, "feed.html", "moved on its node: the state stays");
  const [moved] = await moveComments(root, [c.id], b.id, { pin: { x: 10, y: 10 } });
  assert.equal(moved.state, undefined, "on another node: the old page's state goes");
  assert.equal(readComments(root).comments.find((x) => x.id === c.id).state, undefined);
});

/** `freym serve --foreground --port 0` in a child; resolves with its server.json once it is up. */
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

test("state: the frame copy has the state script; the canvas posts a large state; the DOM is served raw with scripts off", async () => {
  const root = project();
  const page = (await apply(root, { op: "add", src: "art/index.html", title: "Proto", w: 390, h: 844 })).node;
  const env = { BOARD_HOME: home(), FREYM_STATE_DOM_LIMIT: "3000000", FREYM_AUTO_UPDATE: "0" };
  const { srv, info } = await startServer(root, env);
  try {
    const framed = await fetch(`${info.artifactBase}/art/index.html`, { headers: { "Sec-Fetch-Dest": "iframe" } }).then((r) => r.text());
    assert.ok(framed.includes("function frameState()"), "the frame copy has the state script");
    assert.ok(framed.includes('freym: "state-on"'));
    const tab = await fetch(`${info.artifactBase}/art/index.html`).then((r) => r.text());
    assert.ok(!tab.includes("frameState"), "a tab gets the file as it is");

    // 1.5 MB of DOM: past the phone's 1 MB, inside the Mac canvas's limit.
    const dom = `<!doctype html><html><head><title>t</title></head><body><script>document.body.innerHTML="reset"</script><p>${"y".repeat(1_500_000)}</p></body></html>`;
    const post = (origin) =>
      fetch(`${info.url}/api/comments`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: origin },
        body: JSON.stringify({ op: "add", nodeId: page.id, text: "the tab", pin, state: { [page.id]: { href: "/art/feed.html#friends", dom } } }),
      });
    const r = await post(info.url);
    assert.equal(r.status, 200);
    const c = (await r.json()).comment;
    assert.equal(c.state[page.id].dom, "state.html");
    const served = await fetch(`${info.artifactBase}/__board/state/${c.id}/state.html`);
    assert.equal(served.status, 200);
    assert.match(served.headers.get("content-security-policy") ?? "", /script-src 'none'/, "no script puts the first screen back");
    const text = await served.text();
    assert.ok(text.includes('<base href="/art/feed.html">') && !text.includes("freym-at"), "as written, not a frame copy");
    assert.equal((await fetch(`${info.artifactBase}/__board/state/c_nobody/state.html`)).status, 404);
    assert.equal((await fetch(`${info.artifactBase}/__board/state/${c.id}/../comments.json`)).status, 404);
    assert.equal((await fetch(`${info.artifactBase}/__board/state/${c.id}/target.json`)).status, 404, "only the state files");
    assert.equal((await post("http://evil.localhost")).status, 403);
  } finally {
    srv.kill();
  }
});

test("state script: a field that was a password once, a card field and a one-time code never send their value", { skip: !hasChrome && "no Chrome" }, async () => {
  const { frameState } = await import("../dist/framestate.js");
  const page = `<!doctype html><title>Login</title><body><form method="get" action="/login.html">
<p><input id="mail" name="mail" autocomplete="email">
<p><input id="pw" name="pw" type="password"><button type="button" id="eye">show</button>
<p><input id="sync" type="password"> <input id="filled" type="password" value="SECRET-filled">
<p id="swap"><input class="f" type="password"></p><button type="button" id="swapper">show</button>
<p><input id="card" autocomplete="shipping cc-number"> <input id="cvc" autocomplete="cc-csc"> <textarea id="otp" autocomplete="one-time-code"></textarea>
<select id="mon" autocomplete="cc-exp-month"><option>01<option>SECRET-month</select>
<p><button id="go">Log in</button></form>
<script>
eye.onclick = () => { for (const e of [pw, filled]) e.type = "text"; };
sync.oninput = () => sync.setAttribute("value", sync.value); // as React keeps the attribute of a controlled field
swapper.onclick = () => { const old = document.querySelector("#swap input"), n = document.createElement("input"); n.className = "f"; n.value = old.value; old.replaceWith(n); }; // as Vue's v-if / v-else
</script>
<script>(${frameState.toString()})()</script></body>`;
  const top = `<!doctype html><body style="margin:0"><script>got = []; addEventListener("message", (e) => got.push(e.data));</script><iframe id="f" src="/login.html" style="border:0;width:900px;height:700px"></iframe></body>`;
  const srv = http.createServer((q, r) => (r.writeHead(200, { "content-type": "text/html; charset=utf-8" }), r.end(q.url === "/" ? top : page)));
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const cdp = await launch();
  const tab = await openTab(cdp, 900, 700);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const click = async (sel) => {
    const [x, y] = await tab.read(`(() => { const r = f.contentDocument.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
    for (const type of ["mousePressed", "mouseReleased"]) await cdp.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 }, tab.sessionId);
  };
  const type = async (text) => {
    await cdp.send("Input.insertText", { text }, tab.sessionId);
    await wait(80); // past the 50 ms of a live value
  };
  const state = async () => {
    await tab.read(`f.contentWindow.postMessage({ freym: "state", rid: "r", max: 1e6 }, "*")`);
    await wait(150);
    return (await tab.read(`got`)).filter((m) => m.freym === "state").at(-1);
  };
  try {
    assert.ok(await tab.go(`http://127.0.0.1:${srv.address().port}/`, 10_000));
    await wait(200);
    await click("#mail");
    await type("ann@example.test");
    await click("#pw");
    await type("SECRET-one");
    await click("#eye"); // shown: a plain text field from here on
    await click("#pw");
    await type("SECRET-two");
    await click("#sync");
    await type("SECRET-sync");
    await click("#swap input");
    await type("SECRET-swap");
    await click("#swapper");
    await click("#swap input");
    await type("SECRET-swapped");
    for (const id of ["card", "cvc", "otp"]) {
      await click(`#${id}`);
      await type(`SECRET-${id}`);
    }
    await tab.read(`f.contentWindow.mon.focus()`);
    await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 }, tab.sessionId);
    await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 }, tab.sessionId);
    await click("#mail");
    const s = await state();
    const got = await tab.read("got");
    assert.ok(got.some((m) => m.freym === "live-input" && m.value === "ann@example.test"), "an ordinary field goes on");
    assert.ok(got.some((m) => m.freym === "live-change" && m.sel === "#mail"));
    assert.ok(s.dom.includes('value="ann@example.test"'), "and it is in the copy of the page");
    assert.deepEqual(got.filter((m) => m.freym !== "state" && JSON.stringify(m).includes("SECRET")), [], "no message has a secret value");
    assert.ok(got.some((m) => m.freym === "click" && m.kind === "change" && m.sel === "#card" && m.value === "(hidden)"), "the comment knows that the field changed");
    const kept = s.dom.replace(/<option[\s\S]*?<\/select>/, "").replace(/<script[\s\S]*?<\/script>/g, "");
    assert.ok(!kept.includes("SECRET"), `the copy of the page has no secret value: ${kept.match(/.{60}SECRET.{20}/s)?.[0]}`);
    assert.ok(!/<option selected/.test(s.dom), "nor which card month was picked");
    // a form with no method puts its fields into the next address
    await click("#go");
    await wait(500);
    assert.match(await tab.read("f.contentWindow.location.search"), /pw=SECRET/, "the browser's own address has it");
    await click("#mail");
    const after = await state();
    const last = (await tab.read("got")).filter((m) => m.freym === "click").at(-1);
    for (const u of [after.href, after.base, last.href]) {
      assert.ok(u.includes("mail=ann%40example.test"), u);
      assert.ok(!u.includes("SECRET"), u);
    }
  } finally {
    await tab.close();
    cdp.close();
    srv.close();
  }
});
