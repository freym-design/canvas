import fs from "node:fs";
import path from "node:path";
import { boardPaths, type Board, type BoardNode } from "./store.js";
import { resolveArtifact, isUrl } from "./paths.js";
import { artifactPath } from "./snaps.js";
import { mediaKind } from "./media.js";
import { readDecl, cleanValues, fmtValue, type Value } from "./settings.js";

export type StateClick = {
  /** "change": a field got a new value (`value`); else a click. */
  kind?: "change";
  sel: string;
  text?: string;
  value?: string;
  /** The page it was on when that is not the node's own file (relative to it, as `at`). */
  on?: string;
};
export type PageState = {
  /** The frame's address when it is not the node's file: relative to it ("feed.html#friends", "#tab=2", "?step=3"). */
  at?: string;
  /** The unsaved values of the settings node wired to the page (name → value), and that node. */
  settings?: Record<string, Value>;
  settingsNode?: string;
  /** A settings clone's own values (its `preset` on the board, checked against the page's block): the wired ones go over them. */
  preset?: Record<string, Value>;
  /** The clicks and field changes since the frame was mounted, the oldest first (the last MAX_CLICKS). */
  clicks?: StateClick[];
  /** Clicks before those. */
  more?: number;
  /** The DOM as the user saw it: a file in the comment's context folder. */
  dom?: string;
  /** The DOM was not kept: its size (bytes) was past the limit. */
  domSkipped?: number;
};

export const MAX_CLICKS = 30;
/** A snapshot past this is not kept (the line says so). */
export const DOM_LIMIT = Number(process.env.FREYM_STATE_DOM_LIMIT) || 3_000_000;

const oneLine = (v: unknown, max: number): string | undefined => {
  if (typeof v !== "string") return undefined;
  const t = v.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
  return t || undefined;
};

/** A local HTML page in a frame (not a picture, a video, a web address, a sketch or a text). */
export const isLocalPage = (n: BoardNode): n is BoardNode & { src: string } =>
  Boolean(n.src && !n.kind && mediaKind(n.src) === null && !isUrl(n.src));

const ORIGIN = "http://files.invalid";

/**
 * A path the canvas sent (path + search + hash on the files origin) as a URL on the files server, or null:
 * another origin, a path outside the project or in a hidden folder, or no file there (a `pushState` route).
 */
export function resolveFramePath(root: string, board: Pick<Board, "nodes">, raw: unknown): URL | null {
  if (typeof raw !== "string" || raw.length > 2048 || !/^\/(?!\/)/.test(raw) || /[\u0000-\u001f\u007f\s\\]/.test(raw)) return null;
  let u: URL;
  try {
    u = new URL(raw, ORIGIN);
  } catch {
    return null;
  }
  if (u.origin !== ORIGIN) return null;
  // /~<id>/… = a node whose file is outside the project: only its own folder (as the files server).
  const ext = /^\/~([\w-]+)(\/.*)?$/.exec(u.pathname);
  let r: ReturnType<typeof resolveArtifact>;
  if (ext) {
    const n = board.nodes.find((x) => x.id === ext[1] && typeof x.src === "string" && path.isAbsolute(x.src));
    if (!n) return null;
    r = resolveArtifact(n.root ?? path.dirname(n.src!), ext[2] ?? "/");
  } else r = resolveArtifact(root, u.pathname);
  return "file" in r ? u : null;
}

/** `u` relative to the node's file: "" for the node's file itself, "#…"/"?…" for the same file, else a relative path. */
export function relativeToNode(n: BoardNode & { src: string }, u: URL): string {
  const own = artifactPath(n);
  const tail = u.search + u.hash;
  if (u.pathname === own) return tail;
  const rel = path.posix.relative(path.posix.dirname(own), u.pathname) || path.posix.basename(u.pathname);
  return rel + tail;
}

/** The address of a state's `at` on the files server: path + search (a colon encoded: the frame page refuses one) and the hash. */
export function stateAddress(n: BoardNode & { src: string }, at: string | undefined): { src: string; hash: string } {
  const own = artifactPath(n);
  if (!at) return { src: own, hash: "" };
  const u = new URL(at, ORIGIN + own);
  return { src: u.pathname + u.search.replace(/:/g, "%3A"), hash: u.hash };
}

/** The unsaved values of the settings node wired to `n`, checked against the page's block when it can be read. */
export function wiredSettings(root: string, board: Board, n: BoardNode & { src: string }): { values: Record<string, Value>; node: string } | null {
  for (const e of board.edges ?? []) {
    if (e.target !== n.id) continue;
    const s = board.nodes.find((x) => x.id === e.source && x.kind === "settings");
    const vals = s?.values;
    if (!s || !vals || !Object.keys(vals).length) continue;
    let values: Record<string, Value> = { ...vals };
    try {
      const decl =
        isUrl(n.src)
          ? null
          : readDecl(fs.readFileSync(path.isAbsolute(n.src) ? n.src : path.join(root, n.src), "utf8"));
      if (decl) values = cleanValues(decl, vals);
    } catch {
      /* the values as the board has them */
    }
    if (Object.keys(values).length) return { values, node: s.id };
  }
  return null;
}

/** A settings clone's own values, checked against the page's block when it can be read; null: none. */
export function nodePreset(root: string, n: BoardNode & { src: string }): Record<string, Value> | null {
  if (!n.preset || !Object.keys(n.preset).length) return null;
  let values: Record<string, Value> = { ...n.preset };
  try {
    const decl =
      isUrl(n.src)
        ? null
        : readDecl(fs.readFileSync(path.isAbsolute(n.src) ? n.src : path.join(root, n.src), "utf8"));
    if (decl) values = cleanValues(decl, n.preset);
  } catch {
    /* the values as the board has them */
  }
  return Object.keys(values).length ? values : null;
}

/** The settings in words: «Nav = B pill on top, Bottom gap = 27px» (the page's labels when it can be read). */
export function settingsWords(root: string, n: BoardNode | undefined, values: Record<string, Value>): string {
  let decl = null;
  try {
    if (n?.src) {
      decl =
        isUrl(n.src)
          ? null
          : readDecl(fs.readFileSync(path.isAbsolute(n.src) ? n.src : path.join(root, n.src), "utf8"));
    }
  } catch {
    /* the names */
  }
  return Object.entries(values)
    .map(([k, v]) => {
      const p = decl?.params[k];
      return p ? `${p.label} = ${fmtValue(p, v)}` : `${k} = ${String(v)}`;
    })
    .join(", ");
}

/** The context folder of a comment (as src/context.ts contextDir; no import: context.ts imports comments.ts). */
const contextFolder = (root: string, id: string) => path.join(boardPaths(root).dir, "context", id);

/** The name of a state's DOM file: state.html for a comment, state-<node>.html for a task. */
export const stateFileName = (task: boolean, nodeId: string) => (task ? `state-${nodeId}.html` : "state.html");

/** The snapshot with the server's own <base>, so its styles and pictures load from the page's real folder. */
function withBase(html: string, base: string): string {
  const tag = `<base href="${base.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")}">`;
  const head = /<head\b[^>]*>/i.exec(html);
  if (head) return html.slice(0, head.index + head[0].length) + tag + html.slice(head.index + head[0].length);
  const top = /<html\b[^>]*>/i.exec(html);
  if (top) return html.slice(0, top.index + top[0].length) + `<head>${tag}</head>` + html.slice(top.index + top[0].length);
  return tag + html;
}

/**
 * The state the canvas sent for these nodes (`raw`: node id → { href, base, clicks, more, dom, bytes }),
 * checked. Only local HTML pages in `allowed`; settings come from the board even when the canvas sent
 * nothing. A part that does not check out is dropped, never the comment. `files`: the DOM files to write
 * (name → HTML), once the comment has its id.
 */
export function cleanState(
  root: string,
  board: Board,
  allowed: BoardNode[],
  raw: unknown,
  task: boolean,
): { state: Record<string, PageState>; files: Record<string, string> } {
  const state: Record<string, PageState> = {};
  const files: Record<string, string> = {};
  const given = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  for (const n of allowed) {
    if (!isLocalPage(n)) continue;
    const r = (given[n.id] && typeof given[n.id] === "object" ? given[n.id] : {}) as Record<string, unknown>;
    const s: PageState = {};
    const here = resolveFramePath(root, board, r.href);
    if (here) {
      const at = relativeToNode(n, here);
      if (at) s.at = at;
    }
    const set = wiredSettings(root, board, n);
    if (set) {
      s.settings = set.values;
      s.settingsNode = set.node;
    }
    const preset = nodePreset(root, n);
    if (preset) s.preset = preset;
    if (Array.isArray(r.clicks)) {
      const list: StateClick[] = [];
      for (const k of r.clicks.slice(-MAX_CLICKS)) {
        if (!k || typeof k !== "object") continue;
        const o = k as Record<string, unknown>;
        const sel = oneLine(o.sel, 300);
        if (!sel) continue;
        const click: StateClick = { ...(o.kind === "change" ? { kind: "change" as const } : {}), sel };
        const text = oneLine(o.text, 60);
        if (text) click.text = text;
        const value = o.kind === "change" ? oneLine(o.value, 60) : undefined;
        if (value) click.value = value;
        const on = resolveFramePath(root, board, o.href);
        const onRel = on ? relativeToNode(n, on) : "";
        if (onRel && !onRel.startsWith("#") && !onRel.startsWith("?")) click.on = onRel.replace(/[?#].*$/, "");
        list.push(click);
      }
      if (list.length) s.clicks = list;
      const more = (r.clicks.length > MAX_CLICKS ? r.clicks.length - MAX_CLICKS : 0) + (typeof r.more === "number" && r.more > 0 ? Math.min(1e6, Math.round(r.more)) : 0);
      if (more) s.more = more;
    }
    const bytes = typeof r.bytes === "number" && Number.isFinite(r.bytes) && r.bytes > 0 ? Math.round(r.bytes) : 0;
    if (typeof r.dom === "string" && r.dom.length) {
      const size = Buffer.byteLength(r.dom);
      if (size > DOM_LIMIT) s.domSkipped = size;
      else {
        // The base: the page's own (a path with a file), else where the frame is, else the node's file.
        const base = resolveFramePath(root, board, r.base) ?? here;
        const name = stateFileName(task, n.id);
        files[name] = withBase(r.dom, base ? base.pathname + base.search : artifactPath(n));
        s.dom = name;
      }
    } else if (bytes) s.domSkipped = bytes;
    if (Object.keys(s).length) state[n.id] = s;
  }
  return { state, files };
}

/** Writes the DOM files of a comment's state into its context folder. */
export function writeStateFiles(root: string, commentId: string, files: Record<string, string>): void {
  const names = Object.keys(files);
  if (!names.length) return;
  const dir = contextFolder(root, commentId);
  fs.mkdirSync(dir, { recursive: true });
  for (const name of names) fs.writeFileSync(path.join(dir, name), files[name]);
}

/** A state's DOM file, when it is there (the context folder goes a day after the comment closed). */
export function stateFile(root: string, commentId: string, s: PageState | undefined): string | null {
  if (!s?.dom) return null;
  const f = path.join(contextFolder(root, commentId), s.dom);
  return fs.existsSync(f) ? f : null;
}

/**
 * Where the server's Chrome loads a node in its state: one address for the crop/mark shot, the DOM hint and
 * a task's base picture. The DOM file when it is there (served raw, scripts off), else the address with the
 * settings (`set`, the frame page posts them as a live frame gets them) and the hash. Null: no state to show.
 */
export function stateSrc(root: string, commentId: string, n: BoardNode & { src: string }, s: PageState | undefined): { src: string; more: Record<string, string> } | null {
  if (stateFile(root, commentId, s)) return { src: `/__board/state/${commentId}/${s!.dom}`, more: {} };
  // A settings clone shows its own values under the wired ones, also with no state (an older comment, a moved pin).
  const set = { ...(s?.preset ?? nodePreset(root, n) ?? {}), ...(s?.settings ?? {}) };
  const has = Object.keys(set).length > 0;
  if (!s?.at && !has) return null;
  const a = stateAddress(n, s?.at);
  return { src: a.src, more: { ...(a.hash ? { hash: a.hash } : {}), ...(has ? { set: JSON.stringify(set) } : {}) } };
}


/** The project path of a state's address (the node's folder + `at`), for the line; a node outside the project: `at` itself. */
export function statePlace(n: BoardNode & { src: string }, at: string): string {
  if (path.isAbsolute(n.src)) return at;
  if (/^[?#]/.test(at)) return n.src + at;
  const m = /^([^?#]*)(.*)$/.exec(at)!;
  let p = m[1];
  try {
    p = decodeURIComponent(p);
  } catch {
    /* as it is */
  }
  return path.posix.normalize(path.posix.join(path.posix.dirname(n.src), p)) + m[2];
}

/**
 * A settings clone in words: it shows its file with its own values, and an edit of the file reaches every clone. Only
 * the values that differ from the file's defaults now (all of them when the block cannot be read).
 */
function presetWords(root: string, n: BoardNode | undefined, preset: Record<string, Value>): string {
  let decl = null;
  try {
    if (n?.src && !isUrl(n.src)) decl = readDecl(fs.readFileSync(path.isAbsolute(n.src) ? n.src : path.join(root, n.src), "utf8"));
  } catch {
    /* all of them */
  }
  const differ = Object.fromEntries(Object.entries(preset).filter(([k, v]) => !decl?.params[k] || decl.params[k].default !== v));
  const shared = `a settings clone: it shows ${n?.src ?? "its file"} (the same file as other nodes: an edit reaches them all) with its own settings`;
  return Object.keys(differ).length ? `${shared}, not the file's defaults: ${settingsWords(root, n, differ)}` : `${shared}, the same as the file's defaults now`;
}

/** One node's state in words, for the watch's line (`dom`: the file's path when it is there). */
export function stateWords(root: string, n: BoardNode | undefined, s: PageState, dom: string | null): string[] {
  const parts: string[] = [];
  const page = n && isLocalPage(n) ? n : undefined;
  if (s.at) parts.push(`on ${page ? statePlace(page, s.at) : s.at} (the node's file is ${n?.src ?? "?"}): open that address`);
  if (s.preset) parts.push(presetWords(root, n, s.preset));
  if (s.settings) parts.push(`settings not saved into the page${s.settingsNode ? ` (settings node ${s.settingsNode})` : ""}: ${settingsWords(root, n, s.settings)}`);
  if (s.clicks?.length) {
    const shown = s.clicks.slice(-8);
    const one = (k: StateClick) =>
      `${k.kind === "change" ? `set ${k.text ? `«${k.text}» ` : ""}to «${k.value ?? ""}»` : `«${k.text || k.sel}»`} ${k.sel}${k.on ? ` on ${page ? statePlace(page, k.on) : k.on}` : ""}`;
    const before = s.clicks.length - shown.length + (s.more ?? 0);
    parts.push(`after ${s.clicks.length + (s.more ?? 0)} click${s.clicks.length + (s.more ?? 0) === 1 ? "" : "s"} since the page loaded: ${before ? `… ${before} before, then ` : ""}${shown.map(one).join("; ")}`);
  }
  if (dom) parts.push(`the page as the user saw it: ${dom} (its DOM, scripts removed; the pictures are drawn from it)`);
  else if (s.dom) parts.push("the page as the user saw it is gone (closed a day): the pictures are drawn from the address");
  else if (s.domSkipped) parts.push(`the page as the user saw it was too large to keep (${(s.domSkipped / 1e6).toFixed(1)} MB > ${(DOM_LIMIT / 1e6).toFixed(0)} MB): the pictures are drawn from the address`);
  return parts;
}

/**
 * A comment's state in the watch's line: «· state: on … · settings … · after N clicks … · the page as the user
 * saw it: …» for a comment; «· state of "Title" n_x: …» for each node of a task. Empty: no state.
 */
export function stateLine(root: string, c: { id: string; kind?: string; nodeId?: string; state?: Record<string, PageState> }, nodes: BoardNode[]): string {
  if (!c.state) return "";
  const out: string[] = [];
  for (const [id, s] of Object.entries(c.state)) {
    const n = nodes.find((x) => x.id === id);
    const file = stateFile(root, c.id, s);
    const parts = stateWords(root, n, s, file ? path.relative(root, file).split(path.sep).join("/") : null);
    if (!parts.length) continue;
    const head = c.kind === "task" || id !== c.nodeId ? `state of "${(n?.title ?? id).replace(/\s+/g, " ")}" ${id}` : "state";
    out.push(` · ${head}: ${parts.join(" · ")}`);
  }
  return out.join("");
}

/** A comment's state for --json: as stored, with the project path of its address and of its DOM file (null: gone). */
export function stateJson(root: string, c: { id: string; state?: Record<string, PageState> }, nodes: BoardNode[]) {
  if (!c.state) return undefined;
  const out: Record<string, PageState & { place?: string; domFile?: string | null }> = {};
  for (const [id, s] of Object.entries(c.state)) {
    const n = nodes.find((x) => x.id === id);
    const file = stateFile(root, c.id, s);
    out[id] = {
      ...s,
      ...(s.at && n && isLocalPage(n) ? { place: statePlace(n, s.at) } : {}),
      ...(s.dom ? { domFile: file ? path.relative(root, file).split(path.sep).join("/") : null } : {}),
    };
  }
  return out;
}
