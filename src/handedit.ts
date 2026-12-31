/**
 * Edits by hand from the canvas Edit tool (E): a block moved, resized or set in the panel becomes
 * a `style` attribute on that one element of the node's file.
 *
 * The canvas names the element by its source stamp (stamp.ts: the offset of its start tag) and
 * the sha of the file text it was shown. A write changes ONLY that start tag's `style` attribute,
 * in place, and refuses when the file changed since (an agent wrote it): never a write at a wrong
 * place. Each write keeps an undo step (.board/edits/, git-ignored); ⌘Z / ⌘⇧Z walk it.
 *
 * Words typed in a block (a double click with the tool) change only that element's text nodes, at
 * their own spans in the source: entities, line ends and tags around the typed part stay as written.
 */
import fs from "node:fs";
import path from "node:path";
import { readBoard, boardPaths, ensureIgnores } from "./store.js";
import { sha, writeInPlace, nodeHtmlFile } from "./nodefile.js";
import { parseFragment } from "parse5";
import { sourceTags, afterTagName, textsAt, type SourceTag } from "./stamp.js";

/** The CSS properties the Edit tool writes (its handles and its panel). Nothing else is taken. */
export const EDIT_PROPS = new Set([
  "translate", "rotate", "width", "height", "min-width", "min-height", "max-width", "max-height",
  "opacity", "border-radius", "visibility",
  "font-family", "font-weight", "font-size", "font-style", "line-height", "letter-spacing", "text-align", "text-transform", "color",
  "background-color", "border", "border-width", "border-style", "border-color",
  "box-shadow", "filter", "backdrop-filter", "-webkit-backdrop-filter",
  "display", "flex-direction", "flex-wrap", "gap", "row-gap", "column-gap", "align-items", "justify-content", "align-self",
  "padding", "padding-inline", "padding-block", "padding-top", "padding-right", "padding-bottom", "padding-left",
]);

/** A bad request (400), a missing node or file (404), or a page that changed since it was shown (409). */
export class EditError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409) {
    super(message);
  }
}

export type StyleSet = Record<string, string | null>;
/**
 * `moves`: how the stamps after a write move, as runs [from, delta] (sorted): a stamp s takes the
 * delta of the last run whose from ≤ s (none: it stays). Null: the frame cannot be told (it reloads).
 * `text`: the element's words after the write (a text edit or its undo), for the live page.
 */
export type EditResult = {
  ok: true;
  sha: string;
  at: number;
  moves: [number, number][] | null;
  style: string | null;
  text?: string[];
  nothing?: boolean;
  /** A pasted or deleted block (handpaste.ts); `gone`: the block is out of the page. */
  kind?: "paste" | "delete";
  gone?: boolean;
  /** A paste: the stamps of the new block's elements, in source order (its root first). */
  stamps?: number[];
};

/** Where the stamps of `before` are in `after`, when a write added or removed no tag. */
export function stampMoves(before: string | SourceTag[], after: string | SourceTag[]): [number, number][] | null {
  const a = typeof before === "string" ? sourceTags(before) : before;
  const b = typeof after === "string" ? sourceTags(after) : after;
  if (a.length !== b.length) return null;
  const out: [number, number][] = [];
  let d = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i].tag !== b[i].tag) return null;
    const di = b[i].at - a[i].at;
    if (di !== d) out.push([a[i].at, (d = di)]);
  }
  return out;
}
/** A stamp after a write (the same rule the frame script and the canvas use). */
export function moveStamp(at: number, moves: [number, number][]): number {
  let d = 0;
  for (const [from, delta] of moves) {
    if (at >= from) d = delta;
    else break;
  }
  return at + d;
}

/** Only the panel's properties; values without quotes, `;`, markup, braces, line breaks or url(). */
export function checkSet(set: unknown): StyleSet {
  if (!set || typeof set !== "object" || Array.isArray(set)) throw new EditError("set must be an object of CSS properties", 400);
  const out: StyleSet = {};
  const entries = Object.entries(set as Record<string, unknown>);
  if (!entries.length || entries.length > 24) throw new EditError("set must hold 1 to 24 properties", 400);
  for (const [prop, value] of entries) {
    if (!EDIT_PROPS.has(prop)) throw new EditError(`the Edit tool does not set ${prop}`, 400);
    if (value === null) {
      out[prop] = null;
      continue;
    }
    if (typeof value !== "string" || !value.trim() || value.length > 200) throw new EditError(`${prop}: a value of 1 to 200 characters`, 400);
    if (/[";<>{}\\\r\n]|url\s*\(|expression\s*\(/i.test(value)) throw new EditError(`${prop}: the value has a character the Edit tool does not write`, 400);
    out[prop] = value.trim();
  }
  return out;
}

// ---- the style attribute ----

type Decl = { prop: string; value: string };

/** `a: b; c: d(e; f)` → declarations; `;` and `:` inside quotes or parentheses stay. */
export function parseDecls(style: string): Decl[] {
  const out: Decl[] = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  const take = (end: number) => {
    const part = style.slice(start, end);
    start = end + 1;
    let d = 0;
    let q = "";
    for (let i = 0; i < part.length; i++) {
      const c = part[i];
      if (q) {
        if (c === "\\") i++;
        else if (c === q) q = "";
      } else if (c === '"' || c === "'") q = c;
      else if (c === "(") d++;
      else if (c === ")") d--;
      else if (c === ":" && d === 0) {
        const prop = part.slice(0, i).trim();
        const value = part.slice(i + 1).trim();
        if (prop && value) out.push({ prop, value });
        return;
      }
    }
  };
  for (let i = 0; i < style.length; i++) {
    const c = style[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "(") depth++;
    else if (c === ")") depth = Math.max(0, depth - 1);
    else if (c === ";" && depth === 0) take(i);
  }
  take(style.length);
  return out;
}

const key = (prop: string) => (prop.startsWith("--") ? prop : prop.toLowerCase());

/** The old declarations with `set` applied: a value replaces in place, a new one goes last, null removes. */
export function mergeStyle(old: string, set: StyleSet): string {
  const decls = parseDecls(old);
  for (const [prop, value] of Object.entries(set)) {
    const i = decls.findIndex((d) => key(d.prop) === key(prop));
    if (value === null) {
      if (i >= 0) decls.splice(i, 1);
    } else if (i >= 0) decls[i] = { prop: decls[i].prop, value };
    else decls.push({ prop, value });
  }
  return decls.map((d) => `${d.prop}: ${d.value}`).join("; ");
}

export const escapeAttr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;");

/** The file text with the `style` attribute of one start tag changed, and that attribute's new value. */
export function restyleTag(text: string, t: SourceTag, set: StyleSet): { text: string; style: string | null } {
  const attr = t.attrs.find((a) => a.name === "style");
  const value = mergeStyle(attr?.value ?? "", set);
  if (!value) {
    if (!attr) return { text, style: null };
    let s = attr.start;
    while (s > t.at && /\s/.test(text[s - 1])) s--; // the space before it goes too
    return { text: text.slice(0, s) + text.slice(attr.end), style: null };
  }
  const html = `style="${escapeAttr(value)}"`;
  if (attr) return { text: text.slice(0, attr.start) + html + text.slice(attr.end), style: value };
  // A new attribute goes last, before `>` or `/>` (unless that `/` ends an unquoted value: `href=x/>`).
  let i = t.end - 1;
  if (text[i - 1] === "/" && !t.attrs.some((a) => a.end === i)) i--;
  const space = /\s/.test(text[i - 1]) ? "" : " ";
  return { text: text.slice(0, i) + space + html + text.slice(i), style: value };
}

/** The `style` value of the element whose start tag is at `at` (null: none, or no such element). */
export function styleAt(text: string, at: number): string | null {
  const t = sourceTags(text).find((x) => x.at === at);
  return t?.attrs.find((a) => a.name === "style")?.value ?? null;
}

// ---- the undo steps: .board/edits/<hash of the file path>.json ----

export type Step = { kind?: "style" | "text" | "paste" | "delete" | "settings"; at: number; before: string; after: string; beforeSha: string; afterSha: string; time: string };
type Steps = { file: string; undo: Step[]; redo: Step[] };
const MAX_STEPS = 50;

const stepsFile = (root: string, file: string) => path.join(boardPaths(root).dir, "edits", sha(file).slice(0, 16) + ".json");

function readSteps(root: string, file: string): Steps {
  try {
    const s = JSON.parse(fs.readFileSync(stepsFile(root, file), "utf8")) as Steps;
    if (s.file === file && Array.isArray(s.undo) && Array.isArray(s.redo)) return s;
  } catch {
    /* none yet */
  }
  return { file, undo: [], redo: [] };
}

function writeSteps(root: string, s: Steps) {
  const f = stepsFile(root, s.file);
  if (!s.undo.length && !s.redo.length) return void fs.rmSync(f, { force: true });
  fs.mkdirSync(path.dirname(f), { recursive: true });
  ensureIgnores(root);
  fs.writeFileSync(f, JSON.stringify(s) + "\n");
}

// ---- the writes: one at a time per file ----

const chains = new Map<string, Promise<unknown>>();
export function oneAtATime<T>(file: string, fn: () => T): Promise<T> {
  const run = (chains.get(file) ?? Promise.resolve()).then(fn, fn);
  chains.set(file, run.catch(() => undefined));
  return run;
}

export function target(root: string, nodeId: unknown): string {
  if (typeof nodeId !== "string") throw new EditError("node must be a node id", 400);
  const r = nodeHtmlFile(root, readBoard(root).nodes.find((n) => n.id === nodeId));
  if ("reason" in r) throw new EditError(r.reason, r.status);
  return r.file;
}

/** One hand edit: `set` on the element whose start tag is at `at` in the text whose sha is `sha`. */
export async function editStyle(root: string, req: { node?: unknown; at?: unknown; tag?: unknown; sha?: unknown; set?: unknown }): Promise<EditResult> {
  const file = target(root, req.node);
  if (typeof req.at !== "number" || !Number.isInteger(req.at) || req.at < 0) throw new EditError("at must be a source offset", 400);
  if (typeof req.tag !== "string" || !/^[A-Za-z][\w:-]{0,40}$/.test(req.tag)) throw new EditError("tag must be a tag name", 400);
  if (typeof req.sha !== "string" || !/^[0-9a-f]{64}$/.test(req.sha)) throw new EditError("sha must be the page's sha", 400);
  const set = checkSet(req.set);
  const at = req.at;
  const tag = req.tag;
  const shown = req.sha;
  return oneAtATime(file, () => {
    const text = fs.readFileSync(file, "utf8");
    if (sha(text) !== shown) throw new EditError("the page changed since it was shown (it reloads)", 409);
    const tags = sourceTags(text);
    const t = tags.find((x) => x.at === at);
    if (!t || t.tag.toLowerCase() !== tag.toLowerCase() || afterTagName(text, at, t.tag) < 0) throw new EditError("that element is not at this place in the file", 409);
    const next = restyleTag(text, t, set);
    if (next.text === text) return { ok: true as const, sha: shown, at, moves: [], style: next.style, nothing: true };
    const moves = stampMoves(tags, next.text);
    if (!moves) throw new EditError("the style could not be placed in the file", 409);
    writeInPlace(file, next.text);
    const afterSha = sha(next.text);
    pushStep(root, file, { kind: "style", at, before: text, after: next.text, beforeSha: shown, afterSha, time: new Date().toISOString() });
    return { ok: true as const, sha: afterSha, at, moves, style: next.style };
  });
}

export function pushStep(root: string, file: string, step: Step) {
  const steps = readSteps(root, file);
  steps.undo.push(step);
  if (steps.undo.length > MAX_STEPS) steps.undo.splice(0, steps.undo.length - MAX_STEPS);
  steps.redo = [];
  writeSteps(root, steps);
}

// ---- words ----

/** Elements whose content is not words of the page (raw text, or never shown). */
const NOT_WORDS = new Set(["script", "style", "textarea", "title", "template", "noscript", "xmp", "iframe", "noembed", "noframes", "plaintext"]);

/** One character reference as the parser reads it in text (cached: a page has few kinds). */
const refs = new Map<string, string>();
function decodeRef(raw: string): string {
  let v = refs.get(raw);
  if (v === undefined) {
    const f = parseFragment(raw) as unknown as { childNodes: { value?: string }[] };
    v = f.childNodes.map((n) => n.value ?? "").join("");
    if (refs.size < 500) refs.set(raw, v);
  }
  return v;
}

/** The source of a text node in pieces, each with the words it stands for (`&mdash;` → "—", CRLF → LF). */
function pieces(raw: string): { raw: string; dec: string }[] {
  const out: { raw: string; dec: string }[] = [];
  for (let i = 0; i < raw.length; ) {
    const c = raw[i];
    if (c === "\r") {
      const n = raw[i + 1] === "\n" ? 2 : 1;
      out.push({ raw: raw.slice(i, i + n), dec: "\n" });
      i += n;
      continue;
    }
    if (c === "&") {
      const m = /^&(?:#[xX][0-9a-fA-F]*;?|#[0-9]*;?|[A-Za-z][A-Za-z0-9]*;?)/.exec(raw.slice(i, i + 40));
      if (m) {
        out.push({ raw: m[0], dec: decodeRef(m[0]) });
        i += m[0].length;
        continue;
      }
    }
    const n = (raw.codePointAt(i) ?? 0) > 0xffff ? 2 : 1;
    out.push({ raw: raw.slice(i, i + n), dec: raw.slice(i, i + n) });
    i += n;
  }
  return out;
}

const escapeText = (s: string, crlf: boolean) => {
  const t = s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/ /g, "&nbsp;");
  return crlf ? t.replace(/\r?\n/g, "\r\n") : t;
};

/**
 * The new source of one text node: the pieces the words keep at the start and at the end stay as
 * written; only the typed middle is new (escaped). Null when the source does not read as `old`.
 */
export function retext(raw: string, old: string, next: string, crlf = false): string | null {
  const u = pieces(raw);
  if (u.map((x) => x.dec).join("") !== old) return null;
  let a = 0;
  let pa = 0;
  while (a < u.length && next.startsWith(u[a].dec, pa)) pa += u[a++].dec.length;
  let b = u.length;
  let pb = next.length;
  while (b > a && pb - u[b - 1].dec.length >= pa && next.endsWith(u[b - 1].dec, pb)) pb -= u[--b].dec.length;
  return u.slice(0, a).map((x) => x.raw).join("") + escapeText(next.slice(pa, pb), crlf) + u.slice(b).map((x) => x.raw).join("");
}

const isWords = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 2000 && v.every((s) => typeof s === "string" && s.length <= 20000);

/**
 * Words typed in a block: `old` are its text nodes as the page showed them, `new` the same nodes
 * after typing. Refused (409) when the file's text nodes of that element are not `old` (a script
 * made those words, or the page changed). `check`: only that test, nothing written.
 */
export async function editText(
  root: string,
  req: { node?: unknown; at?: unknown; tag?: unknown; sha?: unknown; old?: unknown; new?: unknown; check?: unknown },
): Promise<EditResult> {
  const file = target(root, req.node);
  if (typeof req.at !== "number" || !Number.isInteger(req.at) || req.at < 0) throw new EditError("at must be a source offset", 400);
  if (typeof req.tag !== "string" || !/^[A-Za-z][\w:-]{0,40}$/.test(req.tag)) throw new EditError("tag must be a tag name", 400);
  if (typeof req.sha !== "string" || !/^[0-9a-f]{64}$/.test(req.sha)) throw new EditError("sha must be the page's sha", 400);
  if (!isWords(req.old) || !isWords(req.new) || req.old.length !== req.new.length) throw new EditError("old and new must be lists of words of the same length", 400);
  if (req.new.reduce((n, s) => n + s.length, 0) > 200_000) throw new EditError("too many words for one edit", 400);
  const at = req.at;
  const tag = req.tag;
  const shown = req.sha;
  const old = req.old;
  const next = req.new;
  const check = req.check === true;
  return oneAtATime(file, () => {
    const text = fs.readFileSync(file, "utf8");
    if (sha(text) !== shown) throw new EditError("the page changed since it was shown (it reloads)", 409);
    const el = textsAt(text, at);
    if (!el || el.tag.toLowerCase() !== tag.toLowerCase() || afterTagName(text, at, el.tag) < 0) throw new EditError("that element is not at this place in the file", 409);
    if (NOT_WORDS.has(el.tag.toLowerCase())) throw new EditError("these are not words of the page", 400);
    if (el.texts.length !== old.length || el.texts.some((t, i) => t.value !== old[i]))
      throw new EditError("the words on the page are not the words in the file (a script on the page made them)", 409);
    const style = styleAt(text, at);
    if (check || old.every((v, i) => v === next[i])) return { ok: true as const, sha: shown, at, moves: [], style, nothing: true };
    const crlf = text.includes("\r\n");
    let after = text;
    for (let i = el.texts.length - 1; i >= 0; i--) {
      const t = el.texts[i];
      if (old[i] === next[i]) continue;
      if (NOT_WORDS.has(t.parent.toLowerCase())) throw new EditError("these are not words of the page", 400);
      const src = retext(text.slice(t.start, t.end), old[i], next[i], crlf);
      if (src === null) throw new EditError("the words could not be placed in the file", 409);
      after = after.slice(0, t.start) + src + after.slice(t.end);
    }
    // The file must read back as exactly the typed words, with the same tags (a text node typed
    // empty is gone: the parser makes no empty ones; the frame drops them too).
    const moves = stampMoves(text, after);
    const back = textsAt(after, at);
    const kept = next.filter((v) => v !== "");
    if (!moves || !back || back.texts.length !== kept.length || back.texts.some((t, i) => t.value !== kept[i]))
      throw new EditError("the words could not be placed in the file", 409);
    writeInPlace(file, after);
    const afterSha = sha(after);
    pushStep(root, file, { kind: "text", at, before: text, after, beforeSha: shown, afterSha, time: new Date().toISOString() });
    return { ok: true as const, sha: afterSha, at, moves, style, text: kept };
  });
}

/** ⌘Z (back) or ⌘⇧Z (again) on the hand edits of a node's file. */
export async function stepEdit(root: string, nodeId: unknown, dir: "undo" | "redo", by: "hand" | "settings" = "hand"): Promise<EditResult> {
  const file = target(root, nodeId);
  return oneAtATime(file, () => {
    const steps = readSteps(root, file);
    // One list for the file, two ways in: the Edit tool's ⌘Z takes hand edits only, the canvas's ⌘Z
    // after «Make default» (a settings node) takes that write only. The other one's step stops it.
    const top = (dir === "undo" ? steps.undo : steps.redo).at(-1);
    if (top && (top.kind === "settings") !== (by === "settings"))
      throw new EditError(
        top.kind === "settings"
          ? `the last change of this page is a «Make default» of its settings node: leave the Edit tool and press ⌘Z on the canvas to ${dir} it`
          : `a hand edit came after «Make default» on this page: ${dir} it in the Edit tool (E) first`,
        409,
      );
    const step = (dir === "undo" ? steps.undo : steps.redo).pop();
    const now = fs.readFileSync(file, "utf8");
    const nowSha = sha(now);
    if (!step) return { ok: true as const, sha: nowSha, at: 0, moves: [], style: null, nothing: true };
    const [from, to, fromSha, toSha] = dir === "undo" ? [step.after, step.before, step.afterSha, step.beforeSha] : [step.before, step.after, step.beforeSha, step.afterSha];
    if (nowSha !== fromSha) {
      writeSteps(root, { file, undo: [], redo: [] });
      throw new EditError("the file changed since your last hand edit, so undo stops here", 409);
    }
    writeInPlace(file, to);
    (dir === "undo" ? steps.redo : steps.undo).push(step);
    writeSteps(root, steps);
    const text = step.kind === "text" ? textsAt(to, step.at)?.texts.map((t) => t.value) : undefined;
    // A pasted or deleted block: `gone` marks the direction where the block is out of the page.
    const structural =
      step.kind === "paste"
        ? { kind: "paste" as const, ...(dir === "undo" ? { gone: true } : {}) }
        : step.kind === "delete"
          ? { kind: "delete" as const, ...(dir === "redo" ? { gone: true } : {}) }
          : {};
    return { ok: true as const, sha: toSha, at: step.at, moves: stampMoves(from, to), style: styleAt(to, step.at), ...(text ? { text } : {}), ...structural };
  });
}
