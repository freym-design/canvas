// A settings node as a page, for the board server's pictures. The same rows as the canvas (ui/SettingsRows.tsx)
// by SSR, at the node's width, with its values: built into ui-dist/ssr/settings-panel.mjs (vite.ssr.config.ts), and the
// server (src/settingspanel.ts) serves the page on the files origin for headless Chrome. No script in the page.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SettingsRows } from "./SettingsRows";
import type { Decl, Value } from "../src/settings";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * The page: the card of a settings node `w` CSS px wide (its height is its rows'), on the canvas grey. `decl`'s
 * defaults are the node's own (a settings clone's preset already in them), `values` its unsaved ones. `css`: the
 * canvas's own stylesheet (its fonts inlined by the caller).
 */
export function settingsPanelHtml(o: { decl: Decl; values: Record<string, Value>; w: number; css: string; title?: string }): string {
  const w = Math.max(120, Math.min(2000, Math.round(o.w)));
  const rows = renderToStaticMarkup(createElement(SettingsRows, { decl: o.decl, values: o.values, width: w, active: null, onActive() {}, onSet() {}, onReset() {} }));
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(o.title ?? "Settings")}</title>
<style>${o.css.replace(/<\/style/gi, "<\\/style")}</style>
<style>html, body { margin: 0; height: auto; overflow: hidden; background: var(--canvas); position: static; } .bd-settings { width: ${w}px; height: auto; }</style>
</head><body><div class="bd-settings" style="--w: ${w}"><div class="bd-s-card">${rows}</div></div></body></html>
`;
}
