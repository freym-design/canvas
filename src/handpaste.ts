/**
 * A block copied from one page into another with the canvas Edit tool, or deleted from its page.
 *
 * The block's own source goes in, as the last child of the block that the frame picked (src/frameplace.ts), with a place
 * of its own. Its relative addresses point to the same files from the new page's folder. The rules of the first page's
 * CSS do not come with it. Every write keeps an undo step (src/handedit.ts).
 */
import fs from "node:fs";
import path from "node:path";
import { sha, writeInPlace } from "./nodefile.js";
import { sourceTags, sourceEls, afterTagName, type SourceTag, type SourceEl } from "./stamp.js";
import { EditError, mergeStyle, escapeAttr, oneAtATime, target, pushStep, type EditResult, type StyleSet } from "./handedit.js";

/** Elements that are not a block of the page to copy. */
const NOT_BLOCKS = new Set(["html", "head", "body", "script", "style", "meta", "link", "title", "base", "noscript", "template"]);
/** Attributes that hold one address. */
const URL_ATTRS = new Set(["src", "href", "poster", "data", "action", "formaction", "background"]);
/** Blocks a copy may go into (the frame picks one; anything else could be moved by the parser). */
export const INTO = new Set(["body", "main", "section", "article", "aside", "header", "footer", "nav", "div", "figure", "li", "td", "th", "dd", "form", "fieldset", "details", "blockquote", "dialog", "search"]);

type Edit = { start: number; end: number; text: string };

/** A relative address as seen from `rel` (the folder of the source, from the target's folder; "/" separated). */
export function rebaseUrl(u: string, rel: string): string {
  if (!rel) return u;
  const m = /^(\s*)([^?#]*)([\s\S]*?)(\s*)$/.exec(u);
  if (!m) return u;
  const p = m[2];
  if (!p || /^[a-z][a-z0-9+.-]*:/i.test(p) || p.startsWith("/") || p.startsWith("\\")) return u;
  let out = path.posix.normalize(path.posix.join(rel, p));
  if (p.endsWith("/") && !out.endsWith("/")) out += "/";
  return m[1] + out + m[3] + m[4];
}

/** `a.png 1x, b.png 2x` with each address rebased (left as it is when it holds a data: address). */
export function rebaseSrcset(v: string, rel: string): string {
  if (!rel || /data:/i.test(v)) return v;
  return v
    .split(",")
    .map((part) => {
      const m = /^(\s*)(\S+)([\s\S]*)$/.exec(part);
      return m ? m[1] + rebaseUrl(m[2], rel) + m[3] : part;
    })
    .join(",");
}

/** Every url() of a style value rebased. */
export function rebaseCss(v: string, rel: string): string {
  if (!rel) return v;
  return v.replace(/url\(\s*(['"]?)([^'")]*)\1\s*\)/gi, (all, q: string, u: string) => (/^data:/i.test(u) ? all : `url(${q}${rebaseUrl(u, rel)}${q})`));
}

/** The source folder as seen from the target folder, as an address ("" = the same folder). */
export function folderRel(fromDir: string, toDir: string): string {
  const r = path.relative(toDir, fromDir);
  if (!r) return "";
  return r
    .split(path.sep)
    .map((s) => (s === ".." ? s : encodeURIComponent(s)))
    .join("/");
}

function applyEdits(text: string, edits: Edit[], base: number): string {
  let out = text;
  for (const e of [...edits].sort((a, b) => b.start - a.start)) out = out.slice(0, e.start - base) + e.text + out.slice(e.end - base);
  return out;
}

/** The edits of one start tag: attributes replaced or removed, and a new style attribute last. */
function tagEdits(text: string, t: SourceTag, values: Map<string, string | null>, newStyle?: string): Edit[] {
  const out: Edit[] = [];
  for (const a of t.attrs) {
    if (!values.has(a.name)) continue;
    const v = values.get(a.name);
    if (v == null || (a.name === "style" && !v)) {
      let s = a.start;
      while (s > t.at && /\s/.test(text[s - 1])) s--;
      out.push({ start: s, end: a.end, text: "" });
    } else out.push({ start: a.start, end: a.end, text: `${a.name}="${escapeAttr(v)}"` });
  }
  if (newStyle && !t.attrs.some((a) => a.name === "style")) {
    let i = t.end - 1;
    if (text[i - 1] === "/" && !t.attrs.some((a) => a.end === i)) i--;
    out.push({ start: i, end: i, text: `${/\s/.test(text[i - 1]) ? "" : " "}style="${escapeAttr(newStyle)}"` });
  }
  return out;
}

export type Clip = { html: string; tags: number; root: string; style: string | null };

/**
 * The copy of the element at `at` of `text` (a file in `fromDir`) for a page in `toDir` whose text
 * is `toText`; `rootSet`: style values for the copy's root (its place).
 */
export function cutBlock(text: string, at: number, tag: string, fromDir: string, toDir: string, toText: string, rootSet?: StyleSet): Clip {
  const { els } = sourceEls(text);
  const el = els.find((e) => e.at === at);
  if (!el || el.tag.toLowerCase() !== tag.toLowerCase()) throw new EditError("that element is not at this place in the file", 409);
  if (NOT_BLOCKS.has(el.tag.toLowerCase())) throw new EditError(`a <${el.tag}> is not a block to copy`, 400);
  if (el.foreign && el.tag.toLowerCase() !== "svg") throw new EditError("a part of a drawing (SVG) cannot be copied alone: copy the whole <svg>", 400);
  if (els.some((e) => e.tag === "head" && at > e.at && at < e.end)) throw new EditError("an element of the head is not a block to copy", 400);
  const start = el.at;
  const end = el.end;
  const inside = els.filter((e) => e.at >= start && e.at < end);
  const scripts = inside.filter((e) => e.tag.toLowerCase() === "script");
  const inScript = (x: number) => scripts.some((s) => x > s.at && x < s.end);
  const tags = sourceTags(text).filter((t) => t.at >= start && t.at < end && !inScript(t.at) && t.tag.toLowerCase() !== "script");
  const rel = folderRel(fromDir, toDir);
  const ids = new Set(sourceTags(toText).flatMap((t) => t.attrs.filter((a) => a.name === "id").map((a) => a.value)));
  const edits: Edit[] = scripts.map((s) => ({ start: s.at, end: s.end, text: "" }));
  for (const t of tags) {
    const values = new Map<string, string | null>();
    for (const a of t.attrs) {
      if (a.name === "id" && ids.has(a.value)) values.set("id", null);
      else if (URL_ATTRS.has(a.name)) {
        const v = rebaseUrl(a.value, rel);
        if (v !== a.value) values.set(a.name, v);
      } else if (a.name === "srcset" || a.name === "imagesrcset") {
        const v = rebaseSrcset(a.value, rel);
        if (v !== a.value) values.set(a.name, v);
      } else if (a.name === "style") {
        let v = rebaseCss(a.value, rel);
        if (t.at === start && rootSet) v = mergeStyle(v, rootSet);
        if (v !== a.value) values.set("style", v);
      }
    }
    const add = t.at === start && rootSet && !t.attrs.some((a) => a.name === "style") ? mergeStyle("", rootSet) : undefined;
    edits.push(...tagEdits(text, t, values, add));
  }
  const html = applyEdits(text.slice(start, end), edits, start);
  // The copy must read as the same elements on its own (a table cell alone does not).
  const own = sourceTags(html);
  if (own.length !== tags.length || own.some((t, i) => t.tag !== tags[i].tag)) throw new EditError(`a <${el.tag}> cannot be copied alone (the page reads it only inside its parent): copy the block around it`, 400);
  return { html, tags: tags.length, root: el.tag, style: own[0]?.attrs.find((a) => a.name === "style")?.value ?? null };
}

/** What the frame may set on the pasted root: its place, and its size when the page would change it. */
export function checkPlace(css: unknown): StyleSet {
  if (!css || typeof css !== "object" || Array.isArray(css)) throw new EditError("css must be an object", 400);
  const out: StyleSet = {};
  for (const [k, v] of Object.entries(css as Record<string, unknown>)) {
    if (k === "position") {
      if (v !== "absolute") throw new EditError("position must be absolute", 400);
      out[k] = v;
    } else if (["left", "top", "width", "height"].includes(k)) {
      if (typeof v !== "string" || !/^-?\d{1,6}(\.\d{1,3})?px$/.test(v)) throw new EditError(`${k}: a value in px`, 400);
      out[k] = v;
    } else if (k === "z-index") {
      if (typeof v !== "string" || !/^\d{1,6}$/.test(v)) throw new EditError("z-index: a whole number", 400);
      out[k] = v;
    } else throw new EditError(`the paste does not set ${k}`, 400);
  }
  if (out.position !== "absolute" || out.left == null || out.top == null) throw new EditError("css needs position, left and top", 400);
  return out;
}

const shaOk = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const atOk = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
const tagOk = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z][\w:-]{0,40}$/.test(v);

type From = { node?: unknown; at?: unknown; tag?: unknown; sha?: unknown };
function readFrom(root: string, from: From | undefined) {
  if (!from || typeof from !== "object") throw new EditError("from must name the copied element", 400);
  const file = target(root, from.node);
  if (!atOk(from.at)) throw new EditError("from.at must be a source offset", 400);
  if (!tagOk(from.tag)) throw new EditError("from.tag must be a tag name", 400);
  if (!shaOk(from.sha)) throw new EditError("from.sha must be the page's sha", 400);
  const text = fs.readFileSync(file, "utf8");
  if (sha(text) !== from.sha) throw new EditError("the page you copied from changed since (copy again)", 409);
  return { file, text, at: from.at, tag: from.tag };
}

/** The copy as it would go into the page of node `to` (for the frame's preview while you drag). */
export async function clipBlock(root: string, req: { from?: From; to?: unknown }): Promise<{ ok: true } & Clip> {
  const src = readFrom(root, req.from);
  const toFile = target(root, req.to);
  const toText = fs.readFileSync(toFile, "utf8");
  return { ok: true, ...cutBlock(src.text, src.at, src.tag, path.dirname(src.file), path.dirname(toFile), toText) };
}

/** Where the copy goes in the target text: before the end tag of `into` (or of the body). */
function insertPoint(text: string, into: { at: number | null; tag: string }): { i: number; parent: number | null } {
  const { els, body, htmlClose } = sourceEls(text);
  if (into.at == null || into.tag.toLowerCase() === "body") {
    if (!body) throw new EditError("the page has no body", 409);
    if (into.at != null && body.at !== into.at) throw new EditError("that body is not at this place in the file", 409);
    return { i: body.close ?? htmlClose ?? text.length, parent: body.at };
  }
  const el = els.find((e) => e.at === into.at);
  if (!el || el.tag.toLowerCase() !== into.tag.toLowerCase()) throw new EditError("that block is not at this place in the file", 409);
  if (!INTO.has(el.tag.toLowerCase()) || el.foreign) throw new EditError(`a block cannot go into a <${el.tag}>`, 400);
  if (el.close == null) throw new EditError(`that <${el.tag}> has no end tag in the file: a block cannot go into it`, 409);
  return { i: el.close, parent: el.at };
}

/** The parse of `after` keeps every old element (moved by `len` past `i`) with its parent, and the new root's parent is `parent`. */
function sameShape(before: SourceEl[], after: SourceEl[], i: number, len: number, rootAt: number, tags: number, parent: number | null, parentTag: string): boolean {
  const mv = (x: number | null) => (x == null ? null : x >= i ? x + len : x);
  const fresh = after.filter((e) => e.at >= i && e.at < i + len);
  if (after.length !== before.length + tags || fresh.length !== tags || fresh[0]?.at !== rootAt) return false;
  const old = after.filter((e) => e.at < i || e.at >= i + len);
  for (let k = 0; k < before.length; k++) {
    const a = before[k];
    const b = old[k];
    if (!b || b.at !== mv(a.at) || b.tag !== a.tag || b.parent !== mv(a.parent) || b.parentTag !== a.parentTag) return false;
  }
  const r = fresh[0];
  if (parent == null ? r.parentTag !== "body" || r.parent !== null : r.parent !== parent) return false;
  if (parent != null && r.parentTag.toLowerCase() !== parentTag.toLowerCase()) return false;
  // Each new element sits inside the copy (none was pulled out by the parser).
  return fresh.every((e, k) => k === 0 || (e.parent != null && e.parent >= i && e.parent < i + len));
}

/**
 * Paste: the copy of `from` into the page of node `node` (its text has sha `sha`), the last child of
 * `into` (`at` null = the body), with `css` (its place) on its root.
 */
export async function pasteBlock(
  root: string,
  req: { node?: unknown; sha?: unknown; into?: { at?: unknown; tag?: unknown }; from?: From; css?: unknown },
): Promise<EditResult> {
  const file = target(root, req.node);
  if (!shaOk(req.sha)) throw new EditError("sha must be the page's sha", 400);
  const into = req.into;
  if (!into || typeof into !== "object" || !(into.at === null || atOk(into.at)) || !tagOk(into.tag)) throw new EditError("into must name a block of the page", 400);
  const css = checkPlace(req.css);
  const shown = req.sha;
  const intoAt = into.at as number | null;
  const intoTag = into.tag as string;
  return oneAtATime(file, () => {
    const text = fs.readFileSync(file, "utf8");
    if (sha(text) !== shown) throw new EditError("the page changed since it was shown (it reloads)", 409);
    const src = readFrom(root, req.from);
    const clip = cutBlock(src.text, src.at, src.tag, path.dirname(src.file), path.dirname(file), text, css);
    const { i: close, parent } = insertPoint(text, { at: intoAt, tag: intoTag });
    // On its own line when the end tag is (indented one step more), else right before the end tag.
    const lineStart = text.lastIndexOf("\n", close - 1) + 1;
    const indent = text.slice(lineStart, close);
    const own = /^[ \t]*$/.test(indent) && lineStart > 0;
    const i = own ? lineStart : close;
    const pre = own ? indent + "  " : "";
    const add = own ? pre + clip.html + "\n" : clip.html;
    const after = text.slice(0, i) + add + text.slice(i);
    const rootAt = i + pre.length;
    const b = sourceEls(text).els;
    const a = sourceEls(after).els;
    if (!sameShape(b, a, i, add.length, rootAt, clip.tags, parent, intoTag))
      throw new EditError("the block cannot go there: the page would read differently (try another place)", 409);
    writeInPlace(file, after);
    const afterSha = sha(after);
    pushStep(root, file, { kind: "paste", at: rootAt, before: text, after, beforeSha: shown, afterSha, time: new Date().toISOString() });
    const stamps = a.filter((e) => e.at >= i && e.at < i + add.length).map((e) => e.at);
    return { ok: true as const, sha: afterSha, at: rootAt, moves: [[i, add.length]], style: clip.style, stamps };
  });
}

/**
 * Delete: remove the block whose start tag is at `at` from the page of node `node` (its text has
 * sha `sha`). Refuses document/head/foreign-inner tags and verifies via parse5 that every remaining
 * element keeps its exact tag, parent and shifted offset. One undo step on the file.
 */
export async function deleteBlock(
  root: string,
  req: { node?: unknown; at?: unknown; tag?: unknown; sha?: unknown },
): Promise<EditResult> {
  const file = target(root, req.node);
  if (!atOk(req.at)) throw new EditError("at must be a source offset", 400);
  if (!tagOk(req.tag)) throw new EditError("tag must be a tag name", 400);
  if (!shaOk(req.sha)) throw new EditError("sha must be the page's sha", 400);
  const at = req.at;
  const tag = req.tag;
  const shown = req.sha;
  return oneAtATime(file, () => {
    const text = fs.readFileSync(file, "utf8");
    if (sha(text) !== shown) throw new EditError("the page changed since it was shown (it reloads)", 409);
    const { els } = sourceEls(text);
    const el = els.find((e) => e.at === at);
    if (!el || el.tag.toLowerCase() !== tag.toLowerCase() || afterTagName(text, at, el.tag) < 0)
      throw new EditError("that element is not at this place in the file", 409);
    if (NOT_BLOCKS.has(el.tag.toLowerCase())) throw new EditError(`a <${el.tag}> cannot be deleted`, 400);
    if (el.foreign && el.tag.toLowerCase() !== "svg")
      throw new EditError("a part of a drawing (SVG) cannot be deleted alone: delete the whole <svg>", 400);
    if (els.some((e) => e.tag === "head" && at > e.at && at < e.end)) throw new EditError("an element of the head cannot be deleted", 400);
    if (el.end <= el.at) throw new EditError("that block cannot be deleted cleanly from the file", 409);
    // Drop the whole line (indent + trailing newline) when the block is alone on it.
    const lineStart = text.lastIndexOf("\n", el.at - 1) + 1;
    const trail = /^[ \t]*(?:\r?\n|$)/.exec(text.slice(el.end));
    const own = /^[ \t]*$/.test(text.slice(lineStart, el.at)) && Boolean(trail);
    const from = own ? lineStart : el.at;
    const to = own ? el.end + trail![0].length : el.end;
    const removedLen = to - from;
    const after = text.slice(0, from) + text.slice(to);
    const kept = els.filter((e) => e.at < from || e.at >= to);
    const inside = els.filter((e) => e.at >= from && e.at < to);
    const next = sourceEls(after).els;
    const mv = (x: number | null) => (x == null ? null : x >= to ? x - removedLen : x);
    const clean =
      inside.every((e) => e.at >= el.at && e.at < el.end) &&
      next.length === kept.length &&
      kept.every((a, k) => {
        const b = next[k];
        return Boolean(b && b.at === mv(a.at) && b.tag === a.tag && b.parent === mv(a.parent) && b.parentTag === a.parentTag);
      });
    if (!clean) throw new EditError("that block cannot be deleted cleanly from the file", 409);
    writeInPlace(file, after);
    const afterSha = sha(after);
    pushStep(root, file, { kind: "delete", at, before: text, after, beforeSha: shown, afterSha, time: new Date().toISOString() });
    return { ok: true as const, sha: afterSha, at, moves: [[to, -removedLen]], style: null, kind: "delete" as const, gone: true };
  });
}
