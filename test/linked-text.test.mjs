// Links in comment words (ui/LinkedText.tsx): a `freym link` line shows as the node's title.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "vite";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const project = resolve(dirname(fileURLToPath(import.meta.url)), "..");
let temporary, mod;

before(async () => {
  temporary = await mkdtemp(join(project, "node_modules/.linked-text-test-"));
  const result = await build({
    configFile: false, root: project, logLevel: "silent",
    build: { ssr: true, write: false, minify: false, rollupOptions: { input: { LinkedText: join(project, "ui/LinkedText.tsx") }, output: { entryFileNames: "[name].mjs" } } },
  });
  for (const o of result.output) await writeFile(join(temporary, o.fileName), o.code);
  mod = await import(pathToFileURL(join(temporary, "LinkedText.mjs")).href);
});
after(() => rm(temporary, { recursive: true, force: true }));

const world = {
  nodes: [
    { id: "n_993704", page: "07-12", title: "Ряд: лента", src: "a/x.html" },
    { id: "n_0d268e", page: "07-12", title: "", src: "a/b%20c.html" },
  ],
  pages: [{ id: "07-12", title: "07.12" }],
  go() {},
};
const html = (text) => renderToStaticMarkup(createElement(mod.LinkContext.Provider, { value: world }, createElement(mod.LinkedText, { text })));

test("a node link shows the node's title; a dot after it stays text", () => {
  const out = html("Ряд: http://client-reviews.localhost:4470/#page=07-12&node=n_993704. ★ B: http://client-reviews.localhost:4470/#page=07-12&node=n_0d268e");
  assert.match(out, />Ряд: лента<\/a>\. ★ B: /);
  assert.match(out, />b c\.html<\/a>$/);
  assert.doesNotMatch(out, />http/);
});

test("a page link shows the page title; a gone node its id; another address stays a link", () => {
  assert.match(html("see http://x.localhost:4470/#page=07-12"), />07\.12<\/a>/);
  assert.match(html("http://x.localhost:4470/#page=07-12&node=n_gone"), /class="bd-c-link gone"[^>]*>n_gone</);
  assert.match(html("docs https://example.com/a/, ok"), /target="_blank"[^>]*>example\.com\/a<\/a>, ok/);
  assert.equal(html("no links <b>"), "no links &lt;b&gt;");
});
