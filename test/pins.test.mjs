// Comment pins: a comment at a point of a node, of an HTML page (page px + the element
// under it) or of the empty canvas. What the server keeps, what the agent reads, what moves with it.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { initBoard, apply, importBoard } from "../dist/store.js";
import { addComment, sendDrafts, readComments, hasContext, moveComments } from "../dist/comments.js";
import { hasChrome, launch, openTab } from "../dist/cdp.js";

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/cli.js");
const home = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "board-home-")));

function project() {
  const root = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "board-pins-"))), "pins");
  fs.mkdirSync(path.join(root, "art"), { recursive: true });
  initBoard(root);
  fs.writeFileSync(path.join(root, "art", "long.html"), "<h1 id=top>a</h1><section style='height:3000px'><h2>Pricing</h2></section>");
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

test("pins: what x, y mean comes from the target (page px, 0–1 of a node, board px); bad pins are refused", async () => {
  const root = project();
  const page = (await apply(root, { op: "add", src: "art/long.html", title: "Long", w: 800, h: 600 })).node;
  const pic = (await apply(root, { op: "add", src: "art/pic.png", title: "Pic", w: 400, h: 300 })).node;

  // A page: page px, the element kept; the scroll goes with it for the server's picture.
  const a = await addComment(root, page.id, "make it coral", "you", {
    send: true,
    pin: { in: "node", x: 117.4, y: 1256.2, el: { sel: "section > h2", fx: 0.25, fy: 1.7, tag: "h2", text: "Pricing\n now" } },
    markScroll: { x: 0, y: 1170 },
  });
  assert.deepEqual(a.pin, { in: "page", x: 117, y: 1256, el: { sel: "section > h2", fx: 0.25, fy: 1, tag: "h2", text: "Pricing now" } });
  assert.deepEqual(a.markScroll, { x: 0, y: 1170 });
  assert.equal(hasContext(a), true, "the server draws a picture for a pin on a node");

  // A picture: 0–1 of its box, clamped; an element is only for a page.
  const b = await addComment(root, pic.id, "crop here", "you", { pin: { x: 0.123456, y: 4, el: { sel: "img", fx: 0, fy: 0 } } });
  assert.deepEqual(b.pin, { in: "node", x: 0.1235, y: 1 });

  // The empty canvas: a page and a pin, board px.
  const c = await addComment(root, null, "a pricing card here", "you", { page: "main", pin: { x: 1056.6, y: -40.2 } });
  assert.equal(c.nodeId, undefined);
  assert.equal(c.page, "main");
  assert.deepEqual(c.pin, { in: "canvas", x: 1057, y: -40 });
  assert.equal(hasContext(c), false, "no picture for the canvas");

  await assert.rejects(addComment(root, null, "x", "you", { page: "main" }), /needs a pin/);
  await assert.rejects(addComment(root, null, "x", "you", { page: "nope", pin: { x: 1, y: 1 } }), /no page/);
  // A drawing on the canvas keeps board px; on a node it is node space and may go a little past the edge.
  const d = await addComment(root, null, "x", "you", { page: "main", pin: { x: 1, y: 1 }, marks: [{ points: [[1200.04, -300, 0.5], [1400, 20, 0.5]] }] });
  assert.deepEqual(d.marks[0].points, [[1200, -300, 0.5], [1400, 20, 0.5]]);
  assert.equal(hasContext(d), true, "the server draws a canvas drawing too");
  // Node space past the edge is kept (circles on other nodes, test/drawing.test.mjs); only absurd values are cut.
  const e = await addComment(root, pic.id, "x", "you", { marks: [{ points: [[-0.5, 0.2, 0.5], [3, 1.4, 0.5], [500, -900, 0.5]] }] });
  assert.deepEqual(e.marks[0].points, [[-0.5, 0.2, 0.5], [3, 1.4, 0.5], [100, -100, 0.5]]);
  await assert.rejects(addComment(root, "n_nope", "x", "you", { pin: { x: 1, y: 1 } }), /no node/);
  // A pin that is not numbers is no pin (the comment still goes, on the whole node).
  assert.equal((await addComment(root, pic.id, "x", "you", { pin: { x: "1", y: 2 } })).pin, undefined);
});

test("pins: a queued canvas comment goes with its page's Send; the agent reads where each one is", async () => {
  const root = project();
  const env = { BOARD_HOME: home() };
  const page = (await apply(root, { op: "add", src: "art/long.html", title: "Long", w: 800, h: 600, x: 0, y: 0 })).node;
  await addComment(root, null, "add a card", "you", { draft: true, page: "main", pin: { x: 900, y: 100 } });
  await addComment(root, page.id, "coral", "you", { draft: true, pin: { x: 117, y: 1256, el: { sel: "#s3 > h2", fx: 0.1, fy: 0.5, text: "Section 3" } } });
  const sent = await sendDrafts(root, { page: "main" });
  assert.equal(sent.comments.length, 2, "both drafts of the page go, the canvas one too");

  const r = await run(root, ["comments"], env);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /on the canvas \(page "Main", at x 900 y 100, 100 px from "Long" \(node n_[0-9a-z]+\)\): add a card/);
  assert.match(r.out, /on "Long" \(art\/long\.html, node n_[0-9a-z]+\): coral · pin: x 117 y 1256 px of the whole page → \.board\/context\/c_[0-9a-f]+\/crop\.png .* · element: #s3 > h2 "Section 3"/);

  const j = await run(root, ["comments", "--json"], env);
  const canvas = JSON.parse(j.out).comments.find((x) => !x.node);
  assert.equal(canvas.canvas.page, "main", "--json: a canvas comment says its page, point and nearest node");
  assert.deepEqual([canvas.canvas.x, canvas.canvas.y, canvas.canvas.near.title, canvas.canvas.near.px], [900, 100, "Long", 100]);
});

test("pins: a dragged pin moves its comments; a drawing stays on its node, or comes along to a new place", async () => {
  const root = project();
  const page = (await apply(root, { op: "add", src: "art/long.html", title: "Long", w: 800, h: 600 })).node;
  const pic = (await apply(root, { op: "add", src: "art/pic.png", title: "Pic", w: 400, h: 300 })).node;
  const draw = [{ points: [[0.1, 0.1, 0.5], [0.2, 0.2, 0.5]] }];
  const a = await addComment(root, pic.id, "one", "you", { pin: { x: 0.5, y: 0.5 }, marks: draw });
  const b = await addComment(root, pic.id, "two", "you", { pin: { x: 0.5, y: 0.5 } });

  // On the same node: the pin moves, the drawing stays as it was.
  let moved = await moveComments(root, [a.id, b.id], pic.id, { pin: { x: 0.9, y: 0.123456 } });
  assert.deepEqual(moved.map((c) => c.pin), [{ in: "node", x: 0.9, y: 0.1235 }, { in: "node", x: 0.9, y: 0.1235 }]);
  assert.deepEqual(moved[0].marks, draw);

  // To a page: page px, the element, the new view's scroll; the drawing must come with it.
  await assert.rejects(moveComments(root, [a.id], page.id, { pin: { x: 100, y: 900 } }), /must come with it/);
  moved = await moveComments(root, [a.id, b.id], page.id, {
    pin: { x: 100.4, y: 900, el: { sel: "section > h2", fx: 0.5, fy: 0.5 } },
    marks: { [a.id]: [{ points: [[0.3, 0.4, 0.5], [2.5, 0.5, 0.5]] }] },
    markScroll: { x: 0, y: 700 },
  });
  assert.deepEqual(moved[0].pin, { in: "page", x: 100, y: 900, el: { sel: "section > h2", fx: 0.5, fy: 0.5 } });
  assert.deepEqual(moved[0].marks[0].points, [[0.3, 0.4, 0.5], [2.5, 0.5, 0.5]], "node space, past the edge kept");
  assert.deepEqual([moved[0].markScroll, moved[1].markScroll], [{ x: 0, y: 700 }, { x: 0, y: 700 }]);

  // To the empty canvas: no node, its page, board px; the drawing in board px.
  moved = await moveComments(root, [a.id, b.id], null, { page: "main", pin: { x: 2000.6, y: 10 }, marks: { [a.id]: [{ points: [[2100, 40, 0.5], [2200, 90, 0.5]] }] } });
  assert.equal(moved[0].nodeId, undefined);
  assert.equal(moved[0].page, "main");
  assert.deepEqual(moved[0].pin, { in: "canvas", x: 2001, y: 10 });
  assert.deepEqual(moved[0].marks[0].points, [[2100, 40, 0.5], [2200, 90, 0.5]]);
  assert.equal(moved[0].markScroll, undefined);
  const saved = readComments(root).comments.filter((c) => c.id === a.id || c.id === b.id);
  assert.ok(saved.every((c) => c.page === "main" && !c.nodeId));

  await assert.rejects(moveComments(root, [a.id], null, { page: "main" }), /needs a pin/);
  await assert.rejects(moveComments(root, ["c_nope"], null, { page: "main", pin: { x: 1, y: 1 } }), /no comment/);
  await assert.rejects(moveComments(root, [], null, { page: "main", pin: { x: 1, y: 1 } }), /ids must be/);
});

test("pins: freym import keeps a canvas comment on its new page", async () => {
  const from = project();
  await addComment(from, null, "on the canvas", "you", { page: "main", pin: { x: 10, y: 20 } });
  const root = project();
  const r = await importBoard(root, from, "Other");
  assert.equal(r.comments, 1);
  const c = readComments(root).comments.find((x) => x.text === "on the canvas");
  assert.equal(c.page, r.pages[0].id);
  assert.deepEqual(c.pin, { in: "canvas", x: 10, y: 20 });
});

// The frame script itself (SCROLL_SCRIPT in src/server.ts), in Chrome: a page on the files origin frames another
// one, so Chrome asks for it with Sec-Fetch-Dest: iframe and the server puts the script in, as on the canvas.
test("pins: a pin follows a scroll inside a box; out of the box it is out of the view", { skip: !hasChrome }, async () => {
  const root = project();
  const boxPage = `<!doctype html><style>body{margin:0}#box,#row,#cut{overflow:auto;width:300px}#box{height:200px}#row{height:60px}#row div{width:900px;height:20px}
#cut{overflow:hidden;height:40px;width:100px}p{margin:0;height:20px}#menu{position:absolute;left:150px;top:400px;width:80px;height:20px}</style>
<div id="box"><div style="height:150px"></div><p id="t">target</p><div style="height:900px"></div></div>
<div id="row"><div><p id="c" style="width:40px">card</p></div></div>
<div id="cut"><div id="menu">menu</div></div><div style="height:2000px"></div>`;
  fs.writeFileSync(path.join(root, "art", "box.html"), boxPage);
  fs.writeFileSync(
    path.join(root, "art", "host.html"),
    `<!doctype html><script>window.got=[];addEventListener("message",e=>{if(e.data&&e.data.freym)got.push(e.data)})</script>
<iframe id="f" src="box.html" style="width:400px;height:500px;border:0"></iframe>`,
  );
  const srv = spawn(process.execPath, [CLI, "serve", "--foreground", "--port", "0"], { cwd: root, env: { ...process.env, BOARD_HOME: home() } });
  let cdp;
  try {
    let info;
    for (let i = 0; i < 300 && !info; i++) {
      await new Promise((r) => setTimeout(r, 100));
      try {
        info = JSON.parse(fs.readFileSync(path.join(root, ".board", "server.json"), "utf8"));
      } catch {}
    }
    cdp = await launch();
    assert.ok(cdp, "Chrome starts");
    const tab = await openTab(cdp, 800, 700);
    await tab.go(`${info.artifactBase}/art/host.html`, 10000);
    // Run `js` in the frame (w = its window, $ = by id), let two frames pass, and give the messages since then.
    const after = (js) =>
      tab.read(`(async()=>{const w=document.getElementById("f").contentWindow,$=(i)=>w.document.getElementById(i);got.length=0;${js};
for(let i=0;i<4;i++)await new Promise(r=>w.requestAnimationFrame(()=>setTimeout(r,30)));return got.filter(m=>/^(scroll|el-scroll|pins)$/.test(m.freym))})()`, 15000);
    const at = (msgs) => msgs.filter((m) => m.freym === "pins").at(-1)?.at;
    const kinds = (msgs) => [...new Set(msgs.map((m) => m.freym))].sort();

    await after(""); // the messages of the load
    assert.deepEqual(kinds(await after(`$("box").scrollTop=30`)), ["el-scroll"], "no pins on the page: nothing about pins");
    await after(`$("box").scrollTop=0`);

    const pins = [
      { k: "t", x: 5, y: 160, sel: "#t", fx: 0, fy: 0.5 },
      { k: "c", x: 20, y: 210, sel: "#c", fx: 0.5, fy: 0.5 },
      { k: "menu", x: 150, y: 410, sel: "#menu", fx: 0, fy: 0.5 },
      { k: "none", x: 7, y: 300 },
    ];
    const start = at(await after(`w.postMessage({freym:"pins",list:${JSON.stringify(pins)}},"*")`));
    assert.deepEqual(start, { t: [0, 160], c: [20, 210], menu: [150, 410], none: [7, 300] }, "a menu that its box does not cut stays in the view");

    const inner = await after(`$("box").scrollTop=50`);
    assert.deepEqual(at(inner).t, [0, 110], "the pin goes with its element");
    assert.deepEqual([at(inner).c, at(inner).menu, at(inner).none], [start.c, start.menu, start.none], "the others stay");
    assert.deepEqual(kinds(inner), ["el-scroll", "pins"], "the window did not scroll: it says nothing about itself");
    assert.equal(inner.filter((m) => m.freym === "pins").length, 1, "one measure for one scroll");

    // Out of its box: its element still has a place, over other things of the page. The canvas gets a place out of
    // the view and does what it does for a page that scrolled (pinPoint: the pin waits at the node's edge).
    assert.ok(at(await after(`$("box").scrollTop=400`)).t[1] < 0, "above");
    assert.deepEqual(at(await after(`$("box").scrollTop=0`)).t, [0, 160], "and back");
    assert.ok(at(await after(`$("box").style.height="100px";$("box").scrollTop=1`)).t[1] > 500, "below");
    const side = at(await after(`$("box").style.height="200px";$("row").scrollLeft=300`)).c;
    assert.ok(side[0] < 0 && side[1] === 210, `to the left: ${side}`);

    // A press on the pin (openPin in ui/App.tsx): each box that hides its element scrolls, then the window.
    const showPin = (k, more = "") => after(`w.postMessage({freym:"showPin",k:"${k}"${more}},"*");for(let i=0,p;i<60;i++){const n=[$("box").scrollTop,$("row").scrollLeft,w.scrollY].join();if(n===p&&i>8)break;p=n;await new Promise(r=>setTimeout(r,60))}`);
    const places = () => tab.read(`(()=>{const w=document.getElementById("f").contentWindow,$=(i)=>w.document.getElementById(i);return[$("box").scrollTop,$("row").scrollLeft,w.scrollY]})()`);
    const shown = async (k) => {
      const [x, y] = at(await after(`w.postMessage({freym:"pins",list:${JSON.stringify(pins)}},"*")`))[k];
      return x >= 0 && x <= 400 && y >= 0 && y <= 500;
    };
    await after(`$("box").scrollTop=900;$("row").scrollLeft=0`);
    assert.equal(await shown("t"), false);
    await showPin("t");
    assert.equal(await shown("t"), true);
    assert.deepEqual((await places()).slice(1), [0, 0], "only its own box moved");
    await after(`$("row").scrollLeft=300`);
    await showPin("c");
    assert.equal(await shown("c"), true, "a sideways list too");
    await after(`$("box").scrollTop=900;w.scrollTo(0,900)`);
    await showPin("t");
    assert.equal(await shown("t"), true, "the box and the window");
    const there = await places();
    await showPin("t", ",x:0,y:1500");
    assert.deepEqual(await places(), there, "already shown: nothing moves");
    await showPin("none");
    assert.deepEqual(await places(), there, "no element and no place: nothing moves");
    await showPin("none", ",x:0,y:700");
    assert.equal((await places())[2], 700, "no element: the window goes to the place where the pin was made");
    await after(`$("box").scrollTop=0;$("row").scrollLeft=300;w.scrollTo(0,0)`);

    // Boxes that start at their other end, and a body that scrolls itself: the step was 0 there, and a
    // chat that was scrolled up jumped to its end.
    const li = (n, k) => Array.from({ length: n }, (_, i) => `<div class="i"${i === k ? ' id="t"' : ""}>${i}</div>`).join("");
    const kindsOfBox = {
      "a right-to-left row": [`<div id="b" dir="rtl" style="display:flex;overflow-x:auto;width:300px;height:60px">${li(20, 12)}</div>`, `$("b").scrollLeft=-200`],
      "a chat (column-reverse)": [`<div id="b" style="display:flex;flex-direction:column-reverse;overflow-y:auto;width:300px;height:200px">${li(30, 12)}</div>`, `$("b").scrollTop=-150`],
      "a list with a smooth scroll of its own": [`<div id="b" style="overflow-y:auto;scroll-behavior:smooth;width:300px;height:200px">${li(30, 25)}</div>`, ""],
      "a list that a script draws after the load": [`<div id="r"></div><script>addEventListener("message",e=>{if(e.data.freym==="showPin")setTimeout(()=>{r.innerHTML='<div id="b" style="overflow-y:auto;width:300px;height:200px">${li(30, 25)}</div>'},400)})</script>`, ""],
      "a body that scrolls": [`<style>html,body{height:100%;overflow-x:hidden}</style><div>${li(60, 40)}</div>`, `w.document.body.scrollTop=100`],
    };
    for (const [what, [html, middle]] of Object.entries(kindsOfBox))
      for (const start of ["", middle]) {
        fs.writeFileSync(path.join(root, "art", "box.html"), `<!doctype html><style>body{margin:0}.i{flex:none;width:80px;height:40px}</style>${html}`);
        await tab.go(`${info.artifactBase}/art/host.html?${encodeURIComponent(what + start)}`, 10000);
        await after(`${start};w.postMessage({freym:"pins",list:[{k:"t",x:5,y:5,sel:"#t",fx:.5,fy:.5}]},"*")`);
        const seen = `(()=>{const w=document.getElementById("f").contentWindow,d=w.document;if(!d.getElementById("t"))return false;const e=d.getElementById("t").getBoundingClientRect(),b=d.getElementById("b")?.getBoundingClientRect()??{left:0,top:0,right:w.innerWidth,bottom:w.innerHeight};return e.left>=b.left-1&&e.right<=b.right+1&&e.top>=b.top-1&&e.bottom<=b.bottom+1})()`;
        assert.equal(await tab.read(seen), false, `${what}: out of view first`);
        await after(`w.postMessage({freym:"showPin",k:"t"},"*")`);
        let ok = false;
        for (let i = 0; i < 40 && !ok; i++) {
          await new Promise((r) => setTimeout(r, 50));
          ok = await tab.read(seen);
        }
        assert.equal(ok, true, `${what}: a press on the pin shows it${start ? ", from the middle too" : ""}`);
      }
    fs.writeFileSync(path.join(root, "art", "box.html"), boxPage);
    await tab.go(`${info.artifactBase}/art/host.html`, 10000);
    await after(`w.postMessage({freym:"pins",list:${JSON.stringify(pins)}},"*")`);

    // The window's own scroll, as before; a box that left the view keeps its pin on the side where it went.
    const win = await after(`$("box").scrollTop=0;w.scrollTo(0,50)`);
    assert.deepEqual([at(win).t, at(win).none], [[0, 110], [7, 250]]);
    assert.ok(at(await after(`w.scrollTo(0,900)`)).t[1] < 0);
    await tab.close();
  } finally {
    await cdp?.close();
    srv.kill();
  }
});
