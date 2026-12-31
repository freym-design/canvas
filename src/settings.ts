
export type ParamType = "range" | "toggle" | "select" | "color";
export type Value = number | string | boolean;
export type Param = {
  group?: string;
  label: string;
  type: ParamType;
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  options?: (string | number)[];
  default: Value;
  var?: string;
  attr?: string;
};
export type Decl = { title?: string; params: Record<string, Param> };

/** The words a page may use for a type: the spec's and freym.app's ParamSchema (the mock's). */
const TYPES: Record<string, ParamType> = {
  range: "range",
  slider: "range",
  toggle: "toggle",
  boolean: "toggle",
  switch: "toggle",
  select: "select",
  choice: "select",
  color: "color",
  colour: "color",
};
export const MAX_PARAMS = 24;
const KEY = /^[A-Za-z][\w-]{0,40}$/;
const VAR = /^--[A-Za-z0-9_-]{1,60}$/;
const ATTR = /^[a-z][a-z0-9-]{0,40}$/;
const HEX = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

/** The JSON text of the page's settings block, and where it is in the page. Null: the page has none. */
export function findBlock(html: string): { start: number; end: number; json: string } | null {
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    const type = /\btype\s*=\s*(["']?)([^"'\s>]+)\1/i.exec(m[1])?.[2];
    if (type?.toLowerCase() !== "application/freym-settings") continue;
    const start = m.index + m[0].indexOf(">") + 1;
    return { start, end: start + m[2].length, json: m[2] };
  }
  return null;
}

/** Decimals of a step (0.005 → 3): a value is rounded to them, so 0.1 + 0.2 never shows as 0.30000000000000004. */
const decimals = (n: number) => {
  const s = String(n);
  if (s.includes("e-")) return Number(s.split("e-")[1]);
  return s.includes(".") ? s.split(".")[1].length : 0;
};
const round = (v: number, d: number) => Number(v.toFixed(Math.min(10, d)));

/** A range value on its step and inside its ends (the step counts from min). */
export function snap(p: Param, v: number): number {
  const min = p.min ?? 0;
  const max = p.max ?? 100;
  const step = p.step && p.step > 0 ? p.step : 1;
  const d = Math.max(decimals(step), decimals(min));
  const n = Math.round((v - min) / step) * step + min;
  return round(Math.min(max, Math.max(min, n)), d);
}

/** A value this param can take (snapped, a colour in lower case), or null. Never trust the canvas. */
export function checkValue(p: Param, v: unknown): Value | null {
  switch (p.type) {
    case "range": {
      const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
      return Number.isFinite(n) ? snap(p, n) : null;
    }
    case "toggle":
      return typeof v === "boolean" ? v : v === "true" ? true : v === "false" ? false : null;
    case "select":
      return (p.options ?? []).find((o) => o === v || String(o) === String(v)) ?? null;
    case "color":
      return typeof v === "string" && HEX.test(v) ? longHex(v) : null;
  }
}
const longHex = (v: string) => (v.length === 4 ? "#" + [...v.slice(1)].map((c) => c + c).join("") : v).toLowerCase();

/** The block's JSON → a declaration with known types, and what is wrong with it (one line each). */
export function parseDecl(json: string): { decl: Decl | null; errors: string[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch (e) {
    return { decl: null, errors: [`the settings block is not valid JSON: ${(e as Error).message}`] };
  }
  const params = (raw as { params?: unknown })?.params;
  if (!params || typeof params !== "object" || Array.isArray(params)) return { decl: null, errors: ['the settings block needs "params": { name: { … } }'] };
  const errors: string[] = [];
  const out: Record<string, Param> = {};
  const vars = new Set<string>();
  const attrs = new Set<string>();
  const entries = Object.entries(params as Record<string, unknown>);
  if (!entries.length) errors.push("params is empty");
  if (entries.length > MAX_PARAMS) errors.push(`${entries.length} params: at most ${MAX_PARAMS}`);
  for (const [k, r] of entries.slice(0, MAX_PARAMS)) {
    const at = `param "${k}"`;
    if (!KEY.test(k)) {
      errors.push(`${at}: a name is a letter, then letters, digits, _ or - (up to 41)`);
      continue;
    }
    const q = r as Record<string, unknown>;
    if (!q || typeof q !== "object") {
      errors.push(`${at}: not an object`);
      continue;
    }
    const type = TYPES[String(q.type)];
    if (!type) {
      errors.push(`${at}: type must be range, toggle, select or color`);
      continue;
    }
    const label = typeof q.label === "string" && q.label.trim() ? q.label.trim().slice(0, 40) : k;
    const p: Param = { label, type, default: 0 };
    if (typeof q.group === "string" && q.group.trim()) p.group = q.group.trim().slice(0, 40);
    if (typeof q.unit === "string" && q.unit) p.unit = q.unit.slice(0, 8);
    const v = typeof q.var === "string" ? q.var : undefined;
    const a = typeof q.attr === "string" ? q.attr : undefined;
    if (!v && !a) errors.push(`${at}: give it a "var" (a CSS variable) or an "attr" (data-… on <html>)`);
    if (v && a) errors.push(`${at}: "var" or "attr", not both`);
    if (v !== undefined) {
      if (!VAR.test(v)) errors.push(`${at}: var must be a CSS variable name such as "--title-size"`);
      else if (vars.has(v)) errors.push(`${at}: ${v} has another param already (one writer per variable)`);
      else (p.var = v), vars.add(v);
    }
    if (a !== undefined) {
      const name = a.replace(/^data-/, "");
      if (!ATTR.test(name)) errors.push(`${at}: attr must be a-z, 0-9 and - (it becomes data-${name} on <html>)`);
      else if (attrs.has(name)) errors.push(`${at}: data-${name} has another param already`);
      else (p.attr = name), attrs.add(name);
    }
    if (type === "range") {
      const nums = ["min", "max", "step"].map((f) => q[f]);
      if (!nums.every((n) => typeof n === "number" && Number.isFinite(n))) {
        errors.push(`${at}: a range needs numbers min, max and step`);
        continue;
      }
      [p.min, p.max, p.step] = nums as number[];
      if (p.min! >= p.max!) errors.push(`${at}: min must be under max`);
      if (p.step! <= 0 || p.step! > p.max! - p.min!) errors.push(`${at}: step must be above 0 and at most max − min`);
    }
    if (type === "select") {
      const o = q.options;
      if (!Array.isArray(o) || o.length < 2 || o.length > 6 || !o.every((x) => (typeof x === "string" && x.length <= 24) || (typeof x === "number" && Number.isFinite(x)))) {
        errors.push(`${at}: a select needs 2–6 options (words up to 24 characters, or numbers)`);
        continue;
      }
      p.options = o as (string | number)[];
    }
    const d = checkValue(p, q.default);
    if (d === null || (type === "range" && d !== q.default)) {
      errors.push(`${at}: default ${JSON.stringify(q.default)} is not a value it can take${type === "range" ? ` (in ${p.min}…${p.max} on step ${p.step})` : ""}`);
      if (d === null) continue;
    }
    p.default = d;
    out[k] = p;
  }
  const title = typeof (raw as { title?: unknown }).title === "string" ? String((raw as { title: string }).title).slice(0, 60) : undefined;
  return { decl: Object.keys(out).length ? { ...(title ? { title } : {}), params: out } : null, errors };
}

/** The page's declaration, or null (no block, or a block it cannot read: `freym settings check` says why). */
export function readDecl(html: string): Decl | null {
  const b = findBlock(html);
  return b ? parseDecl(b.json).decl : null;
}

/** Only the values the params take, each checked; a name the page does not declare is dropped. */
export function cleanValues(decl: Decl, values: unknown): Record<string, Value> {
  const out: Record<string, Value> = {};
  if (!values || typeof values !== "object") return out;
  for (const [k, v] of Object.entries(values as Record<string, unknown>)) {
    const p = decl.params[k];
    if (!p) continue;
    const c = checkValue(p, v);
    if (c !== null) out[k] = c;
  }
  return out;
}

/**
 * One panel for the pages of one settings node: each control once, in the pages' order. A name that
 * several pages declare is one control, as the first of them says it is.
 */
export function joinDecls(decls: Decl[]): Decl | null {
  if (decls.length < 2) return decls[0] ?? null;
  const params: Decl["params"] = {};
  for (const d of decls) for (const [k, p] of Object.entries(d.params)) params[k] ??= p;
  return { ...decls[0], params };
}

/** A page's declaration with its node's own values (a settings clone's `preset`) as the defaults. */
export const withOwn = (decl: Decl, own?: Record<string, Value>): Decl =>
  own ? { ...decl, params: Object.fromEntries(Object.entries(decl.params).map(([k, p]) => [k, k in own ? { ...p, default: own[k] } : p])) } : decl;

/** What one page takes from its settings node's values: the names it declares, in its own bounds, not its defaults. */
export function valuesFor(decl: Decl, values: Record<string, Value>): Record<string, Value> {
  const own = cleanValues(decl, values);
  return Object.fromEntries(changedKeys(decl, own).map((k) => [k, own[k]]));
}

/** The names whose value is not the page's default. */
export const changedKeys = (decl: Decl, values: Record<string, Value>) => Object.keys(decl.params).filter((k) => k in values && values[k] !== decl.params[k].default);

/** How a value reads in a row and a caption: −8°, 46px, on, #ffd9a8. */
export function fmtValue(p: Param, v: Value): string {
  if (p.type === "range") return (typeof v === "number" && v < 0 ? "−" + Math.abs(v) : String(v)) + (p.unit ?? "");
  if (p.type === "toggle") return v ? "on" : "off";
  return String(v);
}

/** The first line of the comment «Make default» sends to the agent. */
export const DEFAULTS_HEAD = "New defaults from the settings node";

/** «Make default» → a comment for the agent: each changed value, old → new, then what to do. */
export function defaultsNote(decl: Decl, values: Record<string, Value>, page: string | string[]): string {
  const lines = changedKeys(decl, values).map((k) => {
    const p = decl.params[k];
    const name = p.group ? `${p.group} · ${p.label}` : p.label;
    const where = p.var ? ` (${p.var})` : p.attr ? ` (data-${p.attr})` : "";
    return `- ${name}${where}: ${fmtValue(p, p.default)} → ${fmtValue(p, values[k])}`;
  });
  return [
    `${DEFAULTS_HEAD} (already written into ${[page].flat().map((p) => `"${p}"`).join(", ")}):`,
    ...lines,
    "Put these values into the project's code where this design is used, and keep them as the defaults for future designs.",
  ].join("\n");
}

/** A clone's caption: the values that differ from the page's defaults (at most 4, then «+N»). */
export function captionFor(decl: Decl, values: Record<string, Value>, from: string): string {
  const diff = changedKeys(decl, values);
  if (!diff.length) return `same as ${from}`;
  const parts = diff.slice(0, 4).map((k) => `${decl.params[k].label} ${fmtValue(decl.params[k], values[k])}`);
  return parts.join(" · ") + (diff.length > 4 ? ` · +${diff.length - 4}` : "");
}

/** A settings node's height for the board's layout (the canvas measures the real one). */
export function settingsHeight(decl: Decl | null): number {
  if (!decl) return 120;
  const keys = Object.keys(decl.params);
  const groups = new Set(keys.map((k) => decl.params[k].group ?? "")).size;
  // A choice that does not fit beside its name takes the next line, in equal columns (ui/SettingsNode.tsx
  // choiceInline): a guess at 288 px (254 px for a row's words with symmetric 12 px card padding; option words
  // 6.7 px a letter, names 6.4). The name and its options share one ground: 260 px for the columns, 24 px a line.
  let extra = 0;
  for (const k of keys) {
    const p = decl.params[k];
    if (p.type !== "select" || !p.options) continue;
    const seg = 4 + p.options.reduce<number>((w, o) => w + Math.max(30, String(o).length * 6.7 + 16) + 2, -2);
    if (p.label.length * 6.4 + 12 + seg <= 254) continue;
    const col = Math.max(...p.options.map((o) => String(o).length)) * 6.7 + 20;
    const rows = Math.ceil(p.options.length / Math.max(1, Math.floor(260 / col)));
    extra += rows * 24;
  }
  return Math.max(120, 18 + groups * 36 + keys.length * 34 + extra);
}

/** What the CSS of a variable or an attribute is: the text a frame writes. */
export function cssValue(p: Param, v: Value): string {
  if (p.type === "toggle") return p.var ? (v ? "1" : "0") : v ? "true" : "false";
  return String(v);
}

// ---- «Make default»: the values become the page's own ----

/** The block's JSON again, one param per line (as an agent writes it), with these defaults. */
function blockJson(json: string, values: Record<string, Value>): string {
  const raw = JSON.parse(json) as Record<string, unknown> & { params: Record<string, Record<string, unknown>> };
  for (const [k, v] of Object.entries(values)) if (raw.params[k]) raw.params[k].default = v;
  const top = Object.entries(raw).filter(([k]) => k !== "params");
  const one = (o: unknown) =>
    o && typeof o === "object" && !Array.isArray(o)
      ? `{ ${Object.entries(o).map(([a, b]) => `${JSON.stringify(a)}: ${JSON.stringify(b)}`).join(", ")} }`
      : JSON.stringify(o);
  const lines = Object.entries(raw.params).map(([k, p]) => `    ${JSON.stringify(k)}: ${one(p)}`);
  return `\n{\n${top.map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)},\n`).join("")}  "params": {\n${lines.join(",\n")}\n  }\n}\n`;
}

/**
 * The page with `values` as its defaults: the block's `default`s, each variable in the page's
 * `:root` rule (added to the first one, or a new <style> after the block when there is none) and
 * each attribute on <html>. Values are checked against the page's own block first. Null: no block.
 */
export function saveDefaults(html: string, values: Record<string, unknown>): { text: string; changed: string[] } | null {
  const b = findBlock(html);
  const decl = b ? parseDecl(b.json).decl : null;
  if (!b || !decl) return null;
  const vals = cleanValues(decl, values);
  const changed = changedKeys(decl, vals);
  if (!changed.length) return { text: html, changed };
  const json = blockJson(b.json, vals);
  let text = html.slice(0, b.start) + json + html.slice(b.end);
  const missing: string[] = [];
  for (const k of changed) {
    const p = decl.params[k];
    const css = cssValue(p, vals[k]);
    if (p.var) {
      const next = setRootVar(text, p.var, css);
      if (next === null) missing.push(`${p.var}: ${css};`);
      else text = next;
    } else if (p.attr) text = setHtmlAttr(text, `data-${p.attr}`, css);
  }
  if (missing.length) {
    // After the page's last linked stylesheet: a :root rule in that file would win over an earlier one.
    const linked = stylesheetLinks(text).at(-1)?.end ?? 0;
    const first = addToRoot(text, missing.join(" "), linked);
    if (first !== null) text = first;
    else {
      // A new rule right after the block's </script> (a :root rule set above it would come first).
      const block = findBlock(text)!;
      const close = /<\/script\s*>/i.exec(text.slice(block.end))!;
      const at = Math.max(linked, block.end + close.index + close[0].length);
      text = text.slice(0, at) + `\n<style>:root { ${missing.join(" ")} }</style>` + text.slice(at);
    }
  }
  return { text, changed };
}

/** The <style> elements' CSS: where each starts and ends in the page. */
function styles(html: string): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  const re = /<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    const start = m.index + m[0].indexOf(">") + 1;
    out.push({ start, end: start + m[1].length });
  }
  return out;
}

/**
 * The page's <link rel="stylesheet"> tags and where each ends. Not one in a comment, a script, a
 * <noscript> or a <template> (it loads nothing here), and not Google Fonts (it serves @font-face rules only).
 */
function stylesheetLinks(html: string): { href: string; end: number }[] {
  const live = html.replace(/<!--[\s\S]*?-->|<(script|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, (m) => " ".repeat(m.length));
  const out: { href: string; end: number }[] = [];
  for (const m of live.matchAll(/<link\b[^>]*>/gi)) {
    const attr = (name: string) => {
      const a = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(m[0]);
      return a?.[1] ?? a?.[2] ?? a?.[3] ?? "";
    };
    const href = attr("href").trim();
    if (href && /(^|\s)stylesheet(\s|$)/i.test(attr("rel")) && !FONTS_ONLY.test(href)) out.push({ href, end: m.index + m[0].length });
  }
  return out;
}
const FONTS_ONLY = /^(https?:)?\/\/fonts\.googleapis\.com\//i;
/** The host of an address on another site ("https://…" or "//…"); null for a file of the page's own. */
const otherSite = (href: string) => /^(?:https?:)?\/\/([^/?#]+)/i.exec(href)?.[1] ?? null;

/** `--x: old` → `--x: css` in a `:root { … }` rule of a <style>. Null: no :root rule declares it. */
function setRootVar(html: string, name: string, css: string): string | null {
  const esc = name.replace(/[-]/g, "\\-");
  for (const s of styles(html)) {
    const sheet = html.slice(s.start, s.end);
    const root = /:root\s*\{([^}]*)\}/g;
    for (let m = root.exec(sheet); m; m = root.exec(sheet)) {
      const body = m[1];
      const d = new RegExp(`(^|[;{\\s])(${esc}\\s*:\\s*)([^;}]*?)(\\s*)(?=;|$)`).exec(body);
      if (!d) continue;
      const at = s.start + m.index + m[0].indexOf("{") + 1 + d.index + d[1].length + d[2].length;
      return html.slice(0, at) + css + html.slice(at + d[3].length);
    }
  }
  return null;
}

/** Declarations put at the start of the first `:root { … }` rule after `from`. Null: the page has none there. */
function addToRoot(html: string, decls: string, from = 0): string | null {
  for (const s of styles(html)) {
    if (s.start < from) continue;
    const m = /:root\s*\{/.exec(html.slice(s.start, s.end));
    if (!m) continue;
    const at = s.start + m.index + m[0].length;
    return html.slice(0, at) + ` ${decls}` + html.slice(at);
  }
  return null;
}

/** name="value" on the page's <html> start tag (replaced when it is there). A page with no <html> tag gets one. */
function setHtmlAttr(html: string, name: string, value: string): string {
  const m = /<html\b([^>]*)>/i.exec(html);
  const attr = `${name}="${value.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"`;
  if (!m) {
    const doc = /<!doctype[^>]*>/i.exec(html);
    const at = doc ? doc.index + doc[0].length : 0;
    return html.slice(0, at) + `<html ${attr}>` + html.slice(at);
  }
  const re = new RegExp(`(\\s)${name}\\s*=\\s*("[^"]*"|'[^']*'|[^\\s>]*)`, "i");
  const attrs = m[1];
  const next = re.test(attrs) ? attrs.replace(re, `$1${attr}`) : `${attrs} ${attr}`;
  return html.slice(0, m.index) + `<html${next}>` + html.slice(m.index + m[0].length);
}

// ---- `freym settings check <file>` ----

/** Non-settings inline `<script>` bodies (for Canvas 2D / WebGL / JS-driven settings pages). */
function scripts(html: string): string {
  const out: string[] = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    const type = /\btype\s*=\s*(["']?)([^"'\s>]+)\1/i.exec(m[1])?.[2]?.toLowerCase();
    if (type === "application/freym-settings" || type === "application/json" || type === "importmap") continue;
    if (m[2]) out.push(m[2]);
  }
  return out.join("\n");
}

const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const camelAttr = (attr: string) => attr.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase());

/**
 * Detect range sliders built directly inside an HTML page that has no `<script type="application/freym-settings">`
 * block: used by `freym add` / `freym set --src` to remind agents to wire a Settings node instead.
 */
export function detectInHtmlControls(html: string): { ranges: number } | null {
  if (findBlock(html)) return null;
  const markup = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, "");
  const ranges = (markup.match(/<input\b[^>]*\btype\s*=\s*(?:"range"|'range'|range\b)/gi) ?? []).length;
  return ranges > 0 ? { ranges } : null;
}

/**
 * What is wrong with a page's settings block (errors) and what is odd (warnings). `linked` = the CSS of the page's
 * linked files (the caller reads them: this file has no fs). CSS on another site cannot be read here: then a
 * variable that no CSS reads is a warning, not an error. JS-driven pages (Canvas 2D, WebGL, SVG) may
 * read params via `freym:settings` / `window.__freymSettings`, CSS variables (`getPropertyValue`), or `data-*` attrs.
 */
export function checkPage(html: string, linked = ""): { errors: string[]; warnings: string[]; decl: Decl | null } {
  const b = findBlock(html);
  if (!b) return { errors: ['no <script type="application/freym-settings"> block in the page'], warnings: [], decl: null };
  const { decl, errors } = parseDecl(b.json);
  const warnings: string[] = [];
  if (!decl) return { errors, warnings, decl };
  const css = styles(html).map((s) => html.slice(s.start, s.end)).join("\n") + "\n" + [...html.matchAll(/\bstyle\s*=\s*"([^"]*)"/gi)].map((m) => m[1]).join("\n") + "\n" + linked;
  const js = scripts(html);
  const hasJsBridge = /\bfreym:settings\b|\b__freymSettings\b/.test(js);
  const dynamicJsBridge = hasJsBridge && /\bObject\.(?:entries|keys|assign)\b|\bfor\s*\(/.test(js);
  const imports = [...css.matchAll(/@import\s+(?:url\(\s*)?["']?([^"')\s;]+)/gi)].map((m) => m[1]).filter((h) => !FONTS_ONLY.test(h));
  const away = [...stylesheetLinks(html).map((l) => l.href), ...imports].map(otherSite).find(Boolean);
  const unread = (k: string, what: string, how: string) =>
    away ? warnings.push(`param "${k}": ${what} in this project (the page's stylesheet on ${away} was not read)`) : errors.push(`param "${k}": ${what}${how}`);
  const n = Object.keys(decl.params).length;
  if (n < 3) warnings.push(`${n} param${n === 1 ? "" : "s"}: a settings node is for 3–12 (fewer: just make the change)`);
  if (n > 12) warnings.push(`${n} params: keep it to the 3–12 the user is likely to decide`);
  for (const [k, p] of Object.entries(decl.params)) {
    const keyInJs = hasJsBridge && (dynamicJsBridge || new RegExp(`\\b${escRe(k)}\\b`).test(js));
    if (p.var) {
      const inCss = new RegExp(`var\\(\\s*${escRe(p.var)}\\s*[,)]`).test(css);
      const inJs = keyInJs || new RegExp(`["'\`]${escRe(p.var)}["'\`]`).test(js);
      if (!inCss && !inJs) unread(k, `no CSS reads ${p.var}`, ` (write var(${p.var}) in CSS or read it via freym:settings / __freymSettings in JS)`);
    }
    if (p.attr) {
      const inCss = new RegExp(`\\[data-${escRe(p.attr)}\\b`).test(css);
      const camel = camelAttr(p.attr);
      const inJs =
        keyInJs ||
        new RegExp(`["'\`]data-${escRe(p.attr)}["'\`]|\\bdataset\\.${escRe(camel)}\\b|\\bdataset\\[["'\`]${escRe(camel)}["'\`]\\]`).test(js);
      if (!inCss && !inJs) unread(k, `no CSS rule reads [data-${p.attr}…]`, "");
    }
    if (p.type === "range" && p.var && new RegExp(`:\\s*var\\(\\s*${escRe(p.var)}\\s*\\)\\s*(?:;|$)`, "m").test(css) && p.unit && /^(px|em|rem|%|deg|vh|vw|ms|s)$/.test(p.unit))
      warnings.push(`param "${k}": ${p.var} holds a bare number; write calc(var(${p.var}) * 1${p.unit === "%" ? "%" : p.unit}) where it needs ${p.unit}`);
  }
  return { errors, warnings, decl };
}
