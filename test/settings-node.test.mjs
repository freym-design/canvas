// The settings node's rows, mounted (ui/SettingsNode.tsx): Happy DOM gives events, not layout, so a
// slider drag is not tested here (the browser check does it); the rows, their values, the switch,
// the choice icons and ↺ are. The TSX is compiled with the project's Vite, as comment-panel.test.mjs does.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Window } from "happy-dom";
import { build } from "vite";
import { act, createElement } from "react";

const project = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const browser = new Window({ url: "http://localhost/" });
const originalGlobals = new Map();
let temporary;
let SettingsRows;
let PinnedSettingsPanel;
let BoardCtx;
let chunks;
let changedOf;
let choiceInline;
let settingsPanelHtml;
let createRoot;

function expose(name, value) {
  originalGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
}

before(async () => {
  expose("window", browser);
  for (const name of ["document", "navigator", "location", "localStorage", "Node", "Element", "HTMLElement", "Event", "MutationObserver", "CSS"]) expose(name, browser[name]);
  for (const name of ["getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) expose(name, browser[name].bind(browser));
  expose("IS_REACT_ACT_ENVIRONMENT", true);
  expose("fetch", () => {
    throw new Error("the rows make no network requests");
  });
  browser.matchMedia = (query) => Object.assign(new browser.EventTarget(), { media: query, matches: false, addListener() {}, removeListener() {} });
  ({ createRoot } = await import("react-dom/client"));
  temporary = await mkdtemp(join(project, "node_modules/.settings-node-test-"));
  const result = await build({
    configFile: false,
    root: project,
    logLevel: "silent",
    build: {
      ssr: true,
      write: false,
      minify: false,
      rollupOptions: {
        input: { SettingsNode: join(project, "ui/SettingsNode.tsx"), ctx: join(project, "ui/ctx.ts"), api: join(project, "ui/api.ts"), settingsPanel: join(project, "ui/settingsPanel.tsx") },
        output: { entryFileNames: "[name].mjs", chunkFileNames: "[name]-[hash].mjs" },
        onwarn(warning, warn) {
          if (!["MODULE_LEVEL_DIRECTIVE", "SOURCEMAP_ERROR"].includes(warning.code)) warn(warning);
        },
      },
    },
  });
  chunks = result.output.filter((output) => output.type === "chunk");
  for (const output of chunks) await writeFile(join(temporary, output.fileName), output.code);
  ({ BoardCtx } = await import(pathToFileURL(join(temporary, "ctx.mjs")).href));
  ({ SettingsRows, PinnedSettingsPanel, changedOf, choiceInline } = await import(pathToFileURL(join(temporary, "SettingsNode.mjs")).href));
  ({ settingsPanelHtml } = await import(pathToFileURL(join(temporary, "settingsPanel.mjs")).href));
});

after(async () => {
  await browser.happyDOM.close();
  if (temporary) await rm(temporary, { recursive: true, force: true });
  for (const [name, descriptor] of originalGlobals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete globalThis[name];
  }
});

const DECL = {
  params: {
    size: { group: "Type", label: "Size", type: "range", min: 28, max: 72, step: 1, default: 46, unit: "px", var: "--size" },
    track: { group: "Type", label: "Letter spacing", type: "range", min: -0.05, max: 0.05, step: 0.005, default: -0.02, unit: "em", var: "--track" },
    badge: { group: "Parts", label: "Badge", type: "toggle", default: true, attr: "badge" },
    align: { group: "Parts", label: "Align", type: "select", options: ["left", "center", "right"], default: "left", attr: "align" },
    tint: { label: "Tint", type: "color", default: "#eeeae3", var: "--tint" },
  },
};

async function mount(values = {}) {
  const host = browser.document.createElement("div");
  browser.document.body.append(host);
  const root = createRoot(host);
  const calls = [];
  let state = { ...values };
  const render = () =>
    root.render(
      createElement(SettingsRows, {
        decl: DECL,
        values: state,
        active: null,
        onActive() {},
        onSet: (k, v) => {
          calls.push(["set", k, v]);
          state = { ...state, [k]: v };
          render();
        },
        onReset: (k) => {
          calls.push(["reset", k]);
          const { [k]: _gone, ...rest } = state;
          state = rest;
          render();
        },
      }),
    );
  await act(async () => render());
  return { host, calls, root, values: () => state };
}

test("rows: groups as the page declares them, values as the canvas shows them", async () => {
  const { host, root } = await mount({ track: -0.035 });
  assert.deepEqual([...host.querySelectorAll(".bd-s-gname")].map((e) => e.textContent), ["Type", "Parts"], "a param with no group has no heading");
  assert.deepEqual([...host.querySelectorAll(".bd-s-row")].map((r) => r.dataset.k), ["size", "track", "badge", "align", "tint"]);
  assert.equal(host.querySelector('[data-k="size"] .bd-s-val').textContent, "46px");
  assert.equal(host.querySelector('[data-k="track"] .bd-s-val').textContent, "−0.035em");
  assert.ok(host.querySelector('[data-k="track"]').classList.contains("changed"));
  assert.ok(!host.querySelector('[data-k="size"]').classList.contains("changed"));
  assert.equal(host.querySelector('[data-k="tint"] .bd-s-colour span').textContent, "#eeeae3");
  await act(async () => root.unmount());
});

test("switch, choice icons and ↺", async () => {
  const { host, calls, values, root } = await mount();
  const sw = host.querySelector('[data-k="badge"] button[role="switch"]');
  assert.equal(sw.querySelector(".bd-s-switch").textContent, "on");
  await act(async () => sw.click());
  assert.deepEqual(calls.at(-1), ["set", "badge", false]);
  assert.equal(host.querySelector('[data-k="badge"] .bd-s-switch').textContent, "off");
  // align shows our icons, the word goes to the title
  const choices = [...host.querySelectorAll('[data-k="align"] .bd-s-seg button')];
  assert.deepEqual(choices.map((b) => [b.title, Boolean(b.querySelector("svg")), b.textContent]), [["left", true, ""], ["center", true, ""], ["right", true, ""]]);
  await act(async () => choices[1].click());
  assert.equal(values().align, "center");
  assert.ok(host.querySelector('[data-k="align"] button[title="center"]').classList.contains("on"));
  await act(async () => host.querySelector('[data-k="align"] .bd-s-reset').click());
  assert.deepEqual(calls.at(-1), ["reset", "align"]);
  assert.ok(host.querySelector('[data-k="align"] button[title="left"]').classList.contains("on"));
  assert.deepEqual(changedOf(DECL, { badge: false, align: "left", size: 46, nope: 1 }), { badge: false }, "only what differs from the page's default");
  await act(async () => root.unmount());
});

test("no collisions by construction: a long choice goes under its name in columns, names have their own box, no thumb line", async () => {
  const sel = (label, options) => ({ label, type: "select", options, default: options[0] });
  // short options beside a short name stay on its line; the page's long ones do not fit at 288 px (228 for a row)
  assert.equal(choiceInline(sel("C: buttons", ["solid", "glass"]), 228), true);
  assert.equal(choiceInline(sel("Nav", ["v7 tab bar", "A floating", "B pill on top", "C black bar"]), 228), false);
  assert.equal(choiceInline(sel("Which actions", ["mixed", "coffee", "work", "walk", "drinks"]), 228), false);
  assert.equal(choiceInline(sel("Which actions", ["mixed", "coffee", "work", "walk", "drinks"]), 420), true, "a wider node keeps them on the line");
  assert.equal(choiceInline(sel("Align", ["left", "center", "right", "justify"]), 228), true, "icons count as their pill, not their word");
  const { host, root } = await mount({ size: 72, track: 0 });
  for (const k of ["badge", "align", "tint"]) assert.ok(host.querySelector(`[data-k="${k}"] .bd-s-label`), `${k}: the name in its own box`);
  // the thumb line stays (the user's look B), and hides where it would cross the value: at its max it sits on «72px»
  assert.ok(host.querySelector('[data-k="size"] .bd-s-thumb').classList.contains("hidden"), "the thumb steps aside from the value");
  assert.ok(!host.querySelector('[data-k="track"] .bd-s-thumb').classList.contains("hidden"), "between the name and the value it shows");
  assert.match(host.querySelector('[data-k="size"] .bd-s-thumb').style.left, /calc\(8px \+ 1 \* \(100% - 16px\)\)/, "it stops 8 px from the end");
  assert.ok(!host.querySelector('[data-k="align"] .bd-s-choice').classList.contains("stacked"));
  await act(async () => root.unmount());
});


test("the panel as a page for the server's pictures: the same rows, the node's values, no script", () => {
  const html = settingsPanelHtml({ decl: DECL, values: { track: -0.035, badge: false }, w: 320, css: ".bd-s-card { color: red }", title: "Hero <settings>" });
  assert.deepEqual([...html.matchAll(/class="bd-s-row[^"]*" data-k="(\w+)"/g)].map((m) => m[1]), ["size", "track", "badge", "align", "tint"]);
  assert.match(html, /<span class="bd-s-val">−0\.035em<\/span>/, "its own values");
  assert.match(html, /<span class="bd-s-switch">off<\/span>/);
  assert.match(html, /--w: 320/);
  assert.match(html, /\.bd-settings \{ width: 320px/);
  assert.match(html, /<title>Hero &lt;settings&gt;<\/title>/);
  assert.ok(!/<script/i.test(html), "no script in the page");
  assert.ok(html.includes(".bd-s-card { color: red }"), "the canvas's own stylesheet");
});

// The whole panel with the canvas's context (the pinned one: it needs no React Flow).
async function panel(t, { Panel = PinnedSettingsPanel, Ctx = BoardCtx, info = async () => ({ decl: DECL, sha: "s" }), preset, pages, save } = {}) {
  const host = browser.document.createElement("div");
  browser.document.body.append(host);
  const root = createRoot(host);
  const calls = [];
  const ctx = {
    ...Ctx._currentValue,
    settingsTargets: () => pages ?? [{ id: "n_page", title: "Page", src: "a.html", ...(preset ? { preset } : {}) }],
    settingsInfo: info,
    setValues: (id, values) => calls.push(["values", id, values]),
    setPreset: (id, values) => calls.push(["preset", id, values]),
    settingsSave: async (id, sha, values) => (calls.push(["save", id, sha, values]), save ? save(id) : { sha: `${sha}+` }),
    settingsSaved: async (id, saved, note, partly) => (calls.push(["saved", id, saved, note, ...(partly ? ["partly"] : [])]), { sent: true }),
    settingsClone: async (list, values) => void calls.push(["clone", list, values]),
  };
  let open = true;
  const show = (values = {}, node = "n_set") =>
    act(async () => root.render(createElement(Ctx.Provider, { value: { ...ctx } }, createElement(Panel, { node: { id: node, kind: "settings", page: "p", x: 0, y: 0, w: 300, h: 200, values } }))));
  const close = async () => {
    if (open) await act(async () => root.unmount());
    open = false;
  };
  t.after(async () => {
    await close();
    host.remove();
  });
  await show();
  return { host, calls, show, close, press: (sel) => act(async () => host.querySelector(sel).click()) };
}
const later = (ms) => new Promise((r) => setTimeout(r, ms));

test("a value that still waits for its write is written when the panel goes (Pin, a pan, another page), once", async (t) => {
  const a = await panel(t);
  await a.press('[data-k="align"] button[title="center"]');
  assert.deepEqual(a.calls, [], "the write waits for the end of a drag");
  await a.close();
  assert.deepEqual(a.calls, [["values", "n_set", { align: "center" }]]);
  await later(450);
  assert.equal(a.calls.length, 1, "not again");
  const b = await panel(t);
  await b.press('[data-k="align"] button[title="center"]');
  await b.show({ align: "center" }, "n_other"); // the pinned panel goes to another settings node
  assert.deepEqual(b.calls, [["values", "n_set", { align: "center" }]]);
  const c = await panel(t);
  await c.press('[data-k="align"] button[title="center"]');
  await later(450);
  await c.close();
  assert.equal(c.calls.length, 1, "written on time: nothing left at the end");
});

test("«Make default» takes the waiting value with it: no late write brings it back", async (t) => {
  const a = await panel(t, { preset: { align: "right" } });
  await a.press('[data-k="align"] button[title="center"]');
  const main = [...a.host.querySelectorAll("button")].find((b) => b.textContent === "Make default");
  await act(async () => main.click());
  await a.close();
  await later(450);
  assert.deepEqual(a.calls, [["preset", "n_page", { align: "center" }], ["values", "n_set", {}]]);
});

test("back to the page's value right after a write went out: that is written too", async (t) => {
  const a = await panel(t);
  await a.press('[data-k="align"] button[title="center"]');
  await later(450);
  await a.press('[data-k="align"] button[title="left"]');
  await a.show({ align: "center" }); // the board's answer comes only now
  await later(450);
  assert.deepEqual(a.calls.map((c) => c[2]), [{ align: "center" }, {}]);
});


// One settings node for several pages: c.html starts at another alignment and has no badge.
const several = [
  { id: "n_a", title: "A", src: "a.html" },
  { id: "n_a390", title: "A · 390", src: "a.html" }, // the same file at another width
  { id: "n_c", title: "C", src: "c.html" },
  { id: "n_d", title: "D · copy", src: "a.html", preset: { align: "right" } }, // a settings clone
];
const { badge: _none, ...rest } = DECL.params;
const infoOf = async (id) => (id === "n_c" ? { sha: "c", decl: { params: { ...rest, align: { ...DECL.params.align, default: "center" } } } } : { sha: "a", decl: DECL });
const button = (a, name) => act(async () => [...a.host.querySelectorAll("button")].find((b) => b.textContent === name).click());

test("several pages: each control once; a value that only the first page has already is still a change", async (t) => {
  const a = await panel(t, { pages: several, info: infoOf });
  assert.equal(a.host.querySelectorAll('[data-k="align"]').length, 1);
  assert.equal(a.host.querySelectorAll("[data-k]").length, 5);
  assert.equal(a.host.querySelector(".bd-s-float-meta").textContent, "4 pages");
  await a.press('[data-k="align"] button[title="right"]');
  await a.press('[data-k="align"] button[title="left"]'); // the first page's own value; C starts at «center»
  await later(450);
  assert.deepEqual(a.calls, [["values", "n_set", { align: "left" }]]);
});

test("several pages: «Make default» writes each file once, a clone's own values, then one comment for all", async (t) => {
  const a = await panel(t, { pages: several, info: infoOf });
  await a.press('[data-k="align"] button[title="right"]');
  await button(a, "Make default");
  await later(450);
  assert.deepEqual(a.calls.map((c) => c.slice(0, 4)).slice(0, 2), [["save", "n_a", "a", { align: "right" }], ["save", "n_c", "c", { align: "right" }]]);
  assert.equal(a.calls.length, 3, "D has that value already; no late write");
  assert.deepEqual(a.calls[2].slice(0, 3), ["saved", "n_set", ["n_a", "n_c"]]);
  assert.match(a.calls[2][3], /already written into "A", "C"\):\n- .*left → right/);
  await a.press('[data-k="align"] button[title="center"]');
  await button(a, "Make default");
  assert.deepEqual(a.calls.slice(3, 6).map((c) => c.slice(0, 3)), [["save", "n_a", "a+"], ["save", "n_c", "c+"], ["preset", "n_d", { align: "center" }]], "the new sha, not the old one");
});

test("several pages: a file that does not take the values leaves them on the node; the ones before it have their undo step", async (t) => {
  const a = await panel(t, { pages: several, info: infoOf, save: (id) => id !== "n_c" && { sha: "a2" } });
  await a.press('[data-k="align"] button[title="right"]');
  await button(a, "Make default");
  await later(450);
  assert.deepEqual(a.calls.map((c) => c[0]), ["save", "save", "saved", "values"]);
  assert.deepEqual([a.calls[2][2], a.calls[2][4]], [["n_a"], "partly"]);
  assert.match(a.calls[2][3], /already written into "A"\):/);
  assert.deepEqual(a.calls[3], ["values", "n_set", { align: "right" }], "not cleared");
  assert.ok(a.host.querySelector('[data-k="align"] button[title="right"]').classList.contains("on"));
});

test("several pages: «Clone» makes one of each with what is on the panel", async (t) => {
  const a = await panel(t, { pages: several.slice(0, 3), info: infoOf });
  await a.press('[data-k="align"] button[title="right"]');
  await button(a, "Clone");
  const clone = a.calls.find((c) => c[0] === "clone");
  assert.deepEqual(clone.slice(1), [[{ node: "n_a", sha: "a" }, { node: "n_a390", sha: "a" }, { node: "n_c", sha: "c" }], { align: "right" }]);
});
