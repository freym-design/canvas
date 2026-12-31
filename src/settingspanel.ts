// A settings node's own picture for a comment: the server drew a comment's crop.png and mark.png by loading the node's FILE in headless
// Chrome, and a settings node has none, so a mark or a pin on its rows came out on a blank picture. Now the files
// server serves the node as a page (/__board/settings-panel/<id>): the canvas's own rows (ui/SettingsRows.tsx) by SSR
// (ui-dist/ssr/settings-panel.mjs, `npm run build:ui`), the canvas's stylesheet with its fonts inlined, the node's
// width and its values now. The frame page (FRAME_PATH) loads it at the node's size, as it loads a page.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { readEdges, type Board } from "./store.js";
import { cleanValues, joinDecls, withOwn, type Decl, type Value } from "./settings.js";
import { declOfNode } from "./settingssave.js";

const UI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../ui-dist");
export const PANEL_PATH = "/__board/settings-panel/";
type PanelModule = { settingsPanelHtml(o: { decl: Decl; values: Record<string, Value>; w: number; css: string; title?: string }): string };

let css: { key: string; text: string } | null = null;
/** The canvas's stylesheet (ui-dist), its own fonts as data: URLs (the panel page is on the files origin). */
function canvasCss(): string | null {
  let index: string;
  try {
    index = fs.readFileSync(path.join(UI_DIR, "index.html"), "utf8");
  } catch {
    return null;
  }
  const href = /<link[^>]+rel="stylesheet"[^>]+href="\/?(assets\/[^"]+\.css)"/.exec(index)?.[1] ?? /href="\/?(assets\/[^"]+\.css)"/.exec(index)?.[1];
  if (!href) return null;
  const file = path.join(UI_DIR, href);
  let key: string;
  try {
    key = `${file}:${fs.statSync(file).mtimeMs}`;
  } catch {
    return null;
  }
  if (css?.key === key) return css.text;
  const text = fs.readFileSync(file, "utf8").replace(/url\(\s*["']?\/?(assets\/[\w.-]+\.woff2)["']?\s*\)/g, (all, rel: string) => {
    try {
      return `url(data:font/woff2;base64,${fs.readFileSync(path.join(UI_DIR, rel)).toString("base64")})`;
    } catch {
      return all;
    }
  });
  css = { key, text };
  return text;
}

/** The page of settings node `id` on `board`, or null (no such node, no wired page with a block, no build). */
export async function settingsPanelPage(root: string, board: Board, id: string): Promise<string | null> {
  const n = board.nodes.find((x) => x.id === id && x.kind === "settings");
  if (!n) return null;
  // One panel for all of its pages, and a settings clone's own values are the defaults, as on the canvas (ui/SettingsNode.tsx).
  const shown = joinDecls(
    readEdges(board)
      .filter((e) => e.source === n.id)
      .flatMap((e) => {
        const t = board.nodes.find((x) => x.id === e.target);
        const decl = declOfNode(root, t);
        return decl ? withOwn(decl, t?.preset && cleanValues(decl, t.preset)) : [];
      }),
  );
  const sheet = canvasCss();
  if (!shown || sheet === null) return null;
  let mod: PanelModule;
  try {
    mod = (await import(pathToFileURL(path.join(UI_DIR, "ssr", "settings-panel.mjs")).href)) as PanelModule;
  } catch {
    return null; // an older build of the canvas (no ui-dist/ssr): the picture stays blank, as before
  }
  return mod.settingsPanelHtml({ decl: shown, values: cleanValues(shown, n.values ?? {}), w: n.w, css: sheet, title: n.title });
}
