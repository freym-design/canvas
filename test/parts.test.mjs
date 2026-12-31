// The shared parts (ui/parts.tsx) are the one way to a button, an icon button, a chip, a tab, a field and a switch in freym's own interface:
// no file of the canvas writes their class on an element by hand, so a change of a part changes each screen.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const ui = new URL("../ui/", import.meta.url);
const CLASSES = ["bd-ag-btn", "bd-kit-btn", "bd-action-btn", "bd-share-pill", "bd-icon", "bd-ag-chip", "bd-ag-tab", "bd-kit-search", "bd-share-url", "bd-switch"];
const OTHER = [
  "AgentSetup.tsx bd-ag-tab", // «Back to chat» stands in the strip of the tabs and looks like one, but it is no tab of a tablist
  "PhoneSettings.tsx bd-switch", // the whole row is the switch, this is only its picture
];

test("the canvas writes no part's class by hand", () => {
  const found = [];
  for (const f of fs.readdirSync(ui).filter((f) => f.endsWith(".tsx") && f !== "parts.tsx")) {
    const s = fs.readFileSync(new URL(f, ui), "utf8");
    for (const m of s.matchAll(/className=(?:"([\w-]+)|\{`([\w-]+))/g)) {
      const c = m[1] ?? m[2];
      if (CLASSES.includes(c) && !OTHER.includes(`${f} ${c}`)) found.push(`ui/${f}:${s.slice(0, m.index).split("\n").length} ${c}`);
    }
  }
  assert.deepEqual(found.filter((x) => !LATER.some((f) => x.startsWith(`ui/${f}:`))), []);
});

test("each part takes a ref as an element does: React 18 drops the ref of a plain function", () => {
  const s = fs.readFileSync(new URL("parts.tsx", ui), "utf8");
  const parts = [...s.matchAll(/^export (?:const|function) (\w+)(.*)$/gm)];
  assert.deepEqual(parts.map((m) => m[1]), ["Button", "IconButton", "Chip", "Tab", "Field", "Switch"]);
  for (const [, name, rest] of parts) assert.ok(rest.startsWith(` = part("${name}", `), `ui/parts.tsx: make ${name} with part()`);
});

// A file that is not moved yet: none.
const LATER = [];
