import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Window } from "happy-dom";
import { build } from "vite";
import { act, createElement } from "react";
import { sketchSvg } from "../dist/strokes.js";

const project = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const browser = new Window({ url: "http://localhost/" });
const originalGlobals = new Map();
let temporary;
let sanitizeSvgRoot;
let SharpSvg;
let createRoot;

function expose(name, value) {
  originalGlobals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
}

before(async () => {
  expose("window", browser);
  for (const name of ["document", "navigator", "location", "localStorage", "Node", "Element", "HTMLElement", "SVGElement", "Event", "DOMParser"]) expose(name, browser[name]);
  expose("IS_REACT_ACT_ENVIRONMENT", true);
  browser.matchMedia = (query) => Object.assign(new browser.EventTarget(), { media: query, matches: false, addListener() {}, removeListener() {} });
  ({ createRoot } = await import("react-dom/client"));
  temporary = await mkdtemp(join(project, "node_modules/.sharp-svg-test-"));
  const result = await build({
    configFile: false,
    root: project,
    logLevel: "silent",
    build: { ssr: true, write: false, minify: false, rollupOptions: { input: { sharpZoom: join(project, "ui/sharpZoom.tsx") }, output: { entryFileNames: "[name].mjs", chunkFileNames: "[name]-[hash].mjs" } } },
  });
  for (const output of result.output) if (output.type === "chunk") await writeFile(join(temporary, output.fileName), output.code);
  ({ sanitizeSvgRoot, SharpSvg } = await import(pathToFileURL(join(temporary, "sharpZoom.mjs")).href));
});

after(async () => {
  await browser.happyDOM.close();
  if (temporary) await rm(temporary, { recursive: true, force: true });
  for (const [name, descriptor] of originalGlobals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete globalThis[name];
  }
});

const NS = 'xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"';
const svg = (inside, attrs = "") => `<svg ${NS} viewBox="0 0 300 200"${attrs}>${inside}</svg>`;
const rect = '<rect width="300" height="200"/>';

test("happy-dom reads the names as a browser does (else the tests below prove nothing)", () => {
  const doc = new browser.DOMParser().parseFromString(svg('<x:foreignObject xmlns:x="http://www.w3.org/2000/svg"><h:iframe xmlns:h="http://www.w3.org/1999/xhtml"/></x:foreignObject>'), "image/svg+xml");
  const [fo, frame] = doc.querySelectorAll("*").length === 3 ? [...doc.querySelectorAll("*")].slice(1) : [];
  assert.deepEqual([fo?.localName, fo?.namespaceURI], ["foreignObject", "http://www.w3.org/2000/svg"]);
  assert.deepEqual([frame?.localName, frame?.namespaceURI], ["iframe", "http://www.w3.org/1999/xhtml"]);
});

test("the audit's three files: no script comes in", () => {
  const frame = '<h:iframe xmlns:h="http://www.w3.org/1999/xhtml" srcdoc="&lt;script&gt;parent.fetch(\'/api/comments\')&lt;/script&gt;"/>';
  assert.ok(sanitizeSvgRoot(svg(`${rect}<x:foreignObject xmlns:x="http://www.w3.org/2000/svg" width="300" height="200">${frame}</x:foreignObject>`)) === null, "a prefixed foreignObject");
  assert.ok(sanitizeSvgRoot(svg(rect + frame)) === null, "an HTML frame with no foreignObject");
  const link = sanitizeSvgRoot(svg(`<a href="java&#9;script:alert(1)" xlink:href="javascript:alert(1)">${rect}</a>`));
  assert.equal(link.querySelectorAll("rect").length, 1, "what a link draws stays");
  assert.equal(link.querySelector("a").attributes.length, 0, "the link goes");
  const run = sanitizeSvgRoot(svg(`<x:script xmlns:x="http://www.w3.org/2000/svg">alert(1)</x:script>${rect.replace("/>", ' onclick="alert(1)"/>')}`, ' onload="alert(1)"'));
  assert.equal(run.children.length, 1);
  assert.equal(run.hasAttribute("onload") || run.children[0].hasAttribute("onclick"), false);
});

test("a file with a part it does not know keeps its <img>", () => {
  const css = (s) => svg(`<style>${s}</style>${rect}`);
  for (const [why, file] of Object.entries({
    "an animation can write a link": svg(`<a><animate attributeName="href" to="javascript:alert(1)"/>${rect}</a>`),
    "a picture from outside": svg('<image href="http://localhost/a.png" width="9" height="9"/>'),
    "a picture that is an SVG": svg('<image href="data:image/svg+xml,x" width="9" height="9"/>'),
    "a part of another file": svg('<use href="other.svg#a"/>'),
    "an unknown attribute": svg('<rect width="3" height="2" srcdoc="x"/>'),
    "a paint from outside": svg('<rect width="3" height="2" fill="url(http://localhost/a.svg#b)"/>'),
    "an escaped url()": svg('<rect width="3" height="2" style="fill:u\\72l(http://localhost/a)"/>'),
    "a picture set": svg('<rect width="3" height="2" style="mask-image:image-set(\'http://localhost/a.png\' 1x)"/>'),
    "@import": css('@import "http://localhost/a.css"; .a{fill:red}'),
    "@font-face (a shadow root takes none)": css('@font-face{font-family:F;src:url("data:font/woff2;base64,AA")}'),
    "@media (it would ask the window)": css("@media (max-width:100px){rect{fill:red}}"),
    ":host (the canvas's own box)": css(":host{position:fixed}"),
    ":root (nothing in a shadow root)": css(":root{--a:red}"),
    "a nested rule": css("g{rect{fill:red}}"),
    "no size": `<svg ${NS}>${rect}</svg>`,
    "not an SVG": '<html xmlns="http://www.w3.org/1999/xhtml"><body/></html>',
  }))
    assert.ok(sanitizeSvgRoot(file) === null, why);
  // A comment that starts in a string: what was read as a comment is out of the sheet too, so the browser reads what was checked.
  assert.doesNotMatch(sanitizeSvgRoot(css('a{x:"/*"} :host{position:fixed} b{x:"*/"}')).querySelector("style").textContent, /host/);
});

test("a size that is not in pixels, or a file that asks to be stretched, keeps its <img>", () => {
  const bare = (attrs) => sanitizeSvgRoot(`<svg ${NS} ${attrs}>${rect}</svg>`)?.getAttribute("viewBox") ?? null;
  assert.equal(bare('width="300" height="200px"'), "0 0 300 200");
  assert.equal(bare('width="100mm" height="70mm"'), null, "378 x 265 px: a box of 100 x 70 cut it");
  assert.equal(bare('width="100%" height="200"'), null);
  assert.equal(bare('width="100mm" height="70mm" viewBox="0 0 300 200"'), "0 0 300 200", "a viewBox says it all");
  assert.equal(bare('viewBox="0 0 300 200" preserveAspectRatio="xMidYMid meet"'), "0 0 300 200");
  for (const how of ["none", "xMinYMin meet", "xMidYMid slice"]) assert.equal(bare(`viewBox="0 0 300 200" preserveAspectRatio="${how}"`), null, how);
});

test("what the design tools export goes in whole", () => {
  const count = (file) => sanitizeSvgRoot(file)?.querySelectorAll("*").length;
  const figma =
    '<g filter="url(#f0_d)"><rect x="3" y="2" width="24" height="15" rx="6" fill="url(#p0)"/></g><g clip-path="url(#c0)" style="mix-blend-mode:multiply"><circle cx="1" cy="1" r="6" fill="#D97757" fill-opacity="0.6"/></g>' +
    '<mask id="m0" style="mask-type:luminance" maskUnits="userSpaceOnUse" x="1" y="5" width="8" height="8"><path d="M1 5H2V1Z" fill="white"/></mask><g mask="url(#m0)"><path d="M1 4L2 1" stroke="black" stroke-width="2"/></g>' +
    '<defs><filter id="f0_d" x="1" y="8" width="27" height="18" filterUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feFlood flood-opacity="0" result="b"/><feColorMatrix in="SourceAlpha" type="matrix" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 127 0" result="hardAlpha"/><feOffset dy="4"/><feGaussianBlur stdDeviation="8"/><feComposite in2="hardAlpha" operator="out"/><feBlend mode="normal" in2="b" result="s"/></filter>' +
    '<linearGradient id="p0" x1="3" y1="2" x2="27" y2="17" gradientUnits="userSpaceOnUse"><stop stop-color="#2563EB"/><stop offset="1" stop-color="#16A34A" stop-opacity="0.4"/></linearGradient><clipPath id="c0"><rect width="12" height="12" fill="white" transform="translate(5 6)"/></clipPath></defs>';
  assert.equal(count(svg(figma, ' fill="none" width="300" height="200"')), 21, "Figma, with a shadow");

  // (`xml:space` and `inkscape:*` attributes were checked in the browsers only: happy-dom gives those names no namespace.)
  const ai = sanitizeSvgRoot(svg('<defs><style>.cls-1{fill:#e02020;}.cls-1,.cls-2{stroke:#111;}/* two */#b > rect{fill:url(#g);}</style></defs><title>Export</title><g id="b"><rect class="cls-1" data-name="one" width="1" height="2"/></g>', ' id="Layer_1" data-name="Layer 1" version="1.1" style="enable-background:new 0 0 300 200;"'));
  assert.match(ai.querySelector("style").textContent, /^\.cls-1\{fill:#e02020;\}/);
  assert.equal(ai.querySelector("rect").getAttribute("class"), "cls-1");
  assert.equal(ai.querySelector("g").id, "b", "ids stay as they are: a shadow root keeps them apart");
  assert.equal(Boolean(ai.querySelector("title") || ai.querySelector("[data-name]")), false);

  const ink = sanitizeSvgRoot(
    `<svg ${NS} xmlns:sodipodi="http://sodipodi.sourceforge.net/DTD/sodipodi-0.dtd" width="300" height="200"><sodipodi:namedview pagecolor="#fff"/><metadata/><defs><linearGradient id="a"><stop style="stop-color:#ff8800;stop-opacity:1" offset="0"/></linearGradient><radialGradient id="b" xlink:href="#a" cx="1" cy="1" r="9"/></defs><g><path style="fill:url(#b);stroke:#000000" d="m 4,4 h 2 z"/></g></svg>`,
  );
  assert.equal(ink.children.length, 2, "Inkscape: its own notes go");
  assert.equal(ink.getAttribute("viewBox"), "0 0 300 200");

  assert.equal(count(svg('<symbol id="s" viewBox="0 0 2 2"><path d="M1 1z"/></symbol><use href="#s" x="2"/><use xlink:href="#s"/><text font-family="Helvetica" fill="currentColor">Words <tspan font-weight="700">bold</tspan></text><path fill="var(--fill-0, #16a34a)" d="M1 1z"/><image width="2" height="2" href="data:image/png;base64,AA=="/>')), 8);
  assert.equal(count(sketchSvg([{ points: [[0, 0, 0.5], [9, 9, 0.5], [20, 4, 0.5]], color: "#d97757", size: 6 }], 300, 200)), 1, "a drawing made with the pen");
});

async function mount(t, props) {
  const host = browser.document.createElement("div");
  browser.document.body.append(host);
  const root = createRoot(host);
  t.after(async () => {
    await act(async () => root.unmount());
    host.remove();
  });
  const show = (more) => act(async () => root.render(createElement(SharpSvg, { title: "Logo", w: 300, h: 200, k: 1, nodeId: "n_1", ...props, ...more })));
  await show();
  return { host, show };
}
const data = (file) => `data:image/svg+xml,${encodeURIComponent(file)}`;

test("over 125 % the drawing sits in a shadow root: its <style> and ids reach nothing else; the next zoom step only sizes it", async (t) => {
  const file = svg('<style>.cls-1{fill:#e02020}</style><rect id="a" class="cls-1" width="300" height="200" fill="var(--text, #f0a)"/>');
  const { host, show } = await mount(t, { url: data(file) });
  assert.ok(host.querySelector("img"), "100 %: a picture");
  await show({ k: 2 });
  const inner = host.querySelector(".bd-sharp-inner");
  assert.equal(Boolean(host.querySelector("svg") ?? browser.document.querySelector(".cls-1")), false, "nothing of the file in the page itself");
  const drawn = inner.shadowRoot.querySelector("svg");
  assert.equal(drawn.getAttribute("width"), "600");
  assert.equal(drawn.parentElement.style.getPropertyValue("--text"), "initial", "the canvas's own tokens do not colour it");
  await show({ k: 4 });
  assert.ok(inner.shadowRoot.querySelector("svg") === drawn, "the same drawing");
  assert.equal(drawn.getAttribute("width"), "1200");
  await show({ k: 1 });
  assert.ok(host.querySelector("img"));
});

test("a file that changes to a refused one while it is large: its picture shows (a shadow root would hide it)", async (t) => {
  const { host, show } = await mount(t, { url: data(svg(rect)), k: 2 });
  assert.ok(host.querySelector(".bd-sharp-inner").shadowRoot);
  await show({ url: data(svg(`<foreignObject width="1" height="1"/>${rect}`)) });
  assert.equal(Boolean(host.querySelector("img").parentElement.shadowRoot), false);
  await show({ url: data(svg(`<g>${rect}</g>`)) });
  assert.ok(host.querySelector(".bd-sharp-inner").shadowRoot.querySelector("svg > g"));
});

test("over 125 % a refused file is its own larger picture", async (t) => {
  const { host, show } = await mount(t, { url: data(svg(`<foreignObject width="300" height="200"/>${rect}`)) });
  await show({ k: 2 });
  assert.equal(host.querySelector(".bd-sharp-inner img").style.width, "600px");
  assert.equal(Boolean(host.querySelector(".bd-sharp-inner").shadowRoot), false);
});
