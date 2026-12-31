// What an agent SEES of a pen mark or a sketch: PNG files, made by the server with headless
// Chrome (plan §6, §7). The browser never paints these: a picture from the files origin would
// taint its canvas, and big data URLs would not fit the API's body limit.
//   .board/context/<comment id>/crop.png   the place: the element, the pin (a dot) and the drawing, close
//   .board/context/<comment id>/mark.png   the same, wider: the whole node, or one screen of a long page
//   .board/context/<comment id>/target.json what was marked (node, box in %, the pin's px in crop.png, files)
//   .board/sketches/<node id>.png          a sketch on white, for agents that read PNG only
import { isTaskFile, pastedDir } from "./taskpics.js";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { boardPaths, sketchFile, readBoardShared, writeJsonAtomic, type BoardNode } from "./store.js";
import { marksSvg, strokesBox, MARK_COLOR, type Stroke } from "./strokes.js";
import { hasChrome, pageShot } from "./snapshot.js";
import { readComments, isSent, type Comment, type Pin } from "./comments.js";

/** A comment's drawing that leaves its node: some point lies more than 10 % past an edge. */
export function leavesNode(marks: Stroke[]): boolean {
  const b = strokesBox(marks);
  return Boolean(b && (b.x0 < -0.1 || b.y0 < -0.1 || b.x1 > 1.1 || b.y1 > 1.1));
}

export type StrokeTarget = { stroke: number; how: "circles" | "on" | "near"; ids: string[]; titles: string[]; px?: number };

/**
 * What each stroke of a drawing that leaves its node points at on the board. In board px: "circles" = the nodes whose middle is inside the stroke's box (the
 * smallest first, at most 3); else "on" = the node under the stroke's middle; else "near" = the
 * nearest node, with its distance in px.
 */
export function strokeTargets(node: BoardNode, marks: Stroke[], nodes: BoardNode[]): StrokeTarget[] {
  const others = nodes.filter((n) => n.page === node.page);
  const label = (n: BoardNode) => (n.title || n.text || "").replace(/\s+/g, " ").slice(0, 60);
  const area = (n: BoardNode) => n.w * n.h;
  const out: StrokeTarget[] = [];
  marks.forEach((s, i) => {
    const b = strokesBox([s]);
    if (!b) return;
    const x0 = node.x + b.x0 * node.w;
    const x1 = node.x + b.x1 * node.w;
    const y0 = node.y + b.y0 * node.h;
    const y1 = node.y + b.y1 * node.h;
    const cx = (x0 + x1) / 2;
    const cy = (y0 + y1) / 2;
    const circled = others
      .filter((n) => {
        const mx = n.x + n.w / 2;
        const my = n.y + n.h / 2;
        return mx >= x0 && mx <= x1 && my >= y0 && my <= y1;
      })
      .sort((a, b2) => area(a) - area(b2))
      .slice(0, 3);
    if (circled.length) return void out.push({ stroke: i + 1, how: "circles", ids: circled.map((n) => n.id), titles: circled.map(label) });
    const under = others.filter((n) => cx >= n.x && cx <= n.x + n.w && cy >= n.y && cy <= n.y + n.h).sort((a, b2) => area(a) - area(b2))[0];
    if (under) return void out.push({ stroke: i + 1, how: "on", ids: [under.id], titles: [label(under)] });
    let best: BoardNode | undefined;
    let bd = Infinity;
    for (const n of others) {
      const d = Math.hypot(Math.max(n.x - cx, 0, cx - (n.x + n.w)), Math.max(n.y - cy, 0, cy - (n.y + n.h)));
      if (d < bd) {
        bd = d;
        best = n;
      }
    }
    if (best) out.push({ stroke: i + 1, how: "near", ids: [best.id], titles: [label(best)], px: Math.round(bd) });
  });
  return out;
}

/** The targets on the node's page (the board read now); none when the board cannot be read. */
export function outsideTargets(root: string, node: BoardNode, marks: Stroke[]): StrokeTarget[] {
  try {
    return strokeTargets(node, marks, readBoardShared(root).nodes);
  } catch {
    return [];
  }
}

/** The targets in words, for the watch's line. */
export function targetsText(t: StrokeTarget[]): string {
  if (!t.length) return "";
  const one = (x: StrokeTarget) =>
    `stroke ${x.stroke} ${x.how} ${x.ids.map((id, k) => `${id} "${x.titles[k]}"`).join(", ")}${x.how === "near" ? ` (${x.px} px away)` : ""}`;
  return ` · past the node: ${t.slice(0, 8).map(one).join("; ")}${t.length > 8 ? `; … ${t.length - 8} more` : ""}`;
}

/** The exact point of a pin in its node's picture (0–1). `view`: where a page is scrolled in the shot. */
export function pinPoint(pin: Pin, w: number, h: number, view: { x: number; y: number } = { x: 0, y: 0 }): { x: number; y: number } {
  return pin.in === "page" ? { x: (pin.x - view.x) / w, y: (pin.y - view.y) / h } : { x: pin.x, y: pin.y };
}

type Drawn = {
  element?: { selector: string; text: string };
  scroll?: { x: number; y: number };
  point?: { x: number; y: number } | null;
  frame?: string;
  files?: { crop: string | null };
};
/** target.json of a comment; {} while it is not drawn yet. */
function drawnTarget(root: string, commentId: string): Drawn {
  try {
    return JSON.parse(fs.readFileSync(path.join(contextDir(root, commentId), "target.json"), "utf8")) as Drawn;
  } catch {
    return {};
  }
}
/** target.json in one step: an agent (or a test) that reads it while it is written gets all of it, old or new. */
export const writeTarget = (dir: string, value: unknown) => writeJsonAtomic(path.join(dir, "target.json"), value);
const elWords = (sel: string, text?: string) => `${sel}${text ? ` "${text.slice(0, 60)}"` : ""}`;
const pinPlace = (pin: Pin) => (pin.in === "page" ? `x ${pin.x} y ${pin.y} px of the whole page` : `x ${Math.round(pin.x * 100)}% y ${Math.round(pin.y * 100)}% of the node`);

/** A one-line description of a pin on a node, for the watch. */
export function pinLine(root: string, commentId: string, pin: Pin): string {
  const p = contextPaths(root, commentId);
  const t = drawnTarget(root, commentId);
  const el = pin.el ? ` · element: ${elWords(pin.el.sel, pin.el.text)}` : t.element ? ` · element: ${elWords(t.element.selector, t.element.text)}` : "";
  // A note has no picture: its words are the place.
  if (t.files?.crop === null && pin.in === "node" && pin.el) return ` · pin: ${pinPlace(pin)}${el}`;
  const how = t.point === null ? "the pin's place is not in this picture" : `the dot is the exact point${t.frame ? ", the thin frame is the element under it" : ""}`;
  return ` · pin: ${pinPlace(pin)} → ${p.crop} (${how}; wider: ${p.mark})${el}${settingWords(pin.setting)}`;
}

/** A pin on a settings node, in words: « · on the setting «Nav» (group «Nav», param nav): option «B»». */
export function settingWords(s: Pin["setting"]): string {
  if (!s) return "";
  const where = s.row ? `the setting «${s.row}»` : s.group ? `the group «${s.group}»` : "the settings panel";
  const more = [s.row && s.group ? `group «${s.group}»` : "", s.key ? `param ${s.key}` : ""].filter(Boolean).join(", ");
  return ` · on ${where}${more ? ` (${more})` : ""}${s.part ? `: ${s.part}` : ""}`;
}

export const contextDir = (root: string, commentId: string) => path.join(boardPaths(root).dir, "context", commentId);

/**
 * The server finished drawing a comment's marks (the picture, and the DOM hint on a page), or
 * gave up. The watch holds a sent comment with marks until then (at most MARKS_WAIT_MS), so the
 * agent never reads a crop that is not there yet: a comment can be sent the moment it is written.
 */
export const marksDrawn = (root: string, commentId: string) => fs.existsSync(path.join(contextDir(root, commentId), "drawn"));
export function setMarksDrawn(root: string, commentId: string) {
  fs.mkdirSync(contextDir(root, commentId), { recursive: true });
  fs.writeFileSync(path.join(contextDir(root, commentId), "drawn"), new Date().toISOString() + "\n");
}
/** The pictures are old (the pin moved): the watch waits again until they are drawn anew. */
export function clearMarksDrawn(root: string, commentId: string) {
  fs.rmSync(path.join(contextDir(root, commentId), "drawn"), { force: true });
}
export const MARKS_WAIT_MS = Number(process.env.BOARD_MARKS_WAIT_MS) || 15_000;

export const CONTEXT_KEEP_MS = Number(process.env.FREYM_CONTEXT_KEEP_MS) || 24 * 3600_000;
const CONTEXT_ID = /^[a-z]_[A-Za-z0-9_-]{1,64}$/;

/** The newest time anything happened to a comment (written, sent, reopened, held, worked on, answered). */
function lastTouched(c: Comment): number {
  const times = [c.at, c.sentAt, c.reopenedAt, c.acceptedAt, c.pickedAt, c.work?.at, ...(c.replies ?? []).map((r) => r.at), ...(c.steps ?? []).map((s) => s.at)];
  return Math.max(0, ...times.map((t) => (typeof t === "string" ? Date.parse(t) || 0 : 0)));
}

/**
 * Removes the pictures of comments closed (or gone) for CONTEXT_KEEP_MS; returns their ids. Fails closed:
 * a comments.json that cannot be read, or that holds no comment, removes nothing; so does a folder with a
 * file changed within that time, an open comment, a draft, and anything that is not a real folder (a link)
 * named as a comment id.
 */
export function sweepContext(root: string, now = Date.now()): string[] {
  let list: Comment[];
  try {
    list = readComments(root).comments;
  } catch {
    return [];
  }
  if (!list.length) return [];
  const byId = new Map(list.map((c) => [c.id, c]));
  const base = path.join(boardPaths(root).dir, "context");
  let names: string[];
  try {
    names = fs.readdirSync(base);
  } catch {
    return [];
  }
  const gone: string[] = [];
  // Pasted into the task field and never sent (src/taskpics.ts).
  for (const f of names.includes("pasted") ? fs.readdirSync(pastedDir(root)) : []) {
    const file = path.join(pastedDir(root), f);
    if (isTaskFile(f) && now - fs.lstatSync(file).mtimeMs >= CONTEXT_KEEP_MS) fs.rmSync(file, { force: true });
  }
  for (const name of names) {
    if (!CONTEXT_ID.test(name)) continue;
    const dir = path.join(base, name);
    let newest = 0;
    let files: string[];
    try {
      const st = fs.lstatSync(dir);
      if (!st.isDirectory()) continue;
      newest = st.mtimeMs;
      files = fs.readdirSync(dir);
      for (const f of files) newest = Math.max(newest, fs.lstatSync(path.join(dir, f)).mtimeMs);
    } catch {
      continue;
    }
    if (now - newest < CONTEXT_KEEP_MS) continue;
    const c = byId.get(name);
    if (c && (c.status !== "done" || !isSent(c) || now - lastTouched(c) < CONTEXT_KEEP_MS)) continue;
    // The user's own pictures and files stay with their task: nothing draws them again.
    const own = new Set([...(c?.pictures ?? []), ...(c?.files ?? [])]);
    const old = files.filter((f) => !own.has(f));
    if (old.length === files.length) fs.rmSync(dir, { recursive: true, force: true });
    else if (old.length) for (const f of old) fs.rmSync(path.join(dir, f), { recursive: true, force: true });
    else continue;
    gone.push(name);
  }
  return gone;
}

/** The pictures of a comment that has them (pen marks, a pin on a node) are gone: the sweep took them. */
export function contextGone(root: string, commentId: string): boolean {
  try {
    const files = fs.readdirSync(contextDir(root, commentId));
    return files.length > 0 && files.every(isTaskFile); // the user's own pictures and files stay (sweepContext)
  } catch {
    return true;
  }
}

/** Paths as the watch line and --json name them (relative to the project). */
export function contextPaths(root: string, commentId: string) {
  const dir = contextDir(root, commentId);
  const rel = (f: string) => path.relative(root, path.join(dir, f)).split(path.sep).join("/");
  return { mark: rel("mark.png"), crop: rel("crop.png"), ready: fs.existsSync(path.join(dir, "crop.png")) };
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

export type SketchOverlay = {
  id: string;
  title: string;
  /** `.board/sketches/<id>.png` when rendered, else `.board/sketches/<id>.svg`. */
  file: string;
  svg: string;
  box: { x: [number, number]; y: [number, number]; unit: "% of the node" };
  px: { x: number; y: number; w: number; h: number };
  onNode?: string;
};

/** Sketch nodes on the same page whose box overlaps `node` (board order, newest last / on top). */
export function sketchesOnNode(node: BoardNode, nodes: readonly BoardNode[]): BoardNode[] {
  if (node.kind === "sketch" || node.w <= 0 || node.h <= 0) return [];
  return nodes.filter(
    (n) =>
      n.kind === "sketch" &&
      n.id !== node.id &&
      n.page === node.page &&
      n.w > 0 &&
      n.h > 0 &&
      n.x < node.x + node.w &&
      n.x + n.w > node.x &&
      n.y < node.y + node.h &&
      n.y + n.h > node.y,
  );
}

/** Describe sketch nodes overlapping `node`, with project-relative paths and coordinates in `node`. */
export function sketchesOverInfo(root: string, node: BoardNode, nodes: readonly BoardNode[]): SketchOverlay[] {
  const rel = (p: string) => path.relative(root, p).split(path.sep).join("/");
  const pct = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 100);
  const w = Math.max(1, node.w);
  const h = Math.max(1, node.h);
  return sketchesOnNode(node, nodes).map((s) => {
    const svgAbs = sketchFile(root, s.id, ".svg");
    const pngAbs = sketchFile(root, s.id, ".png");
    const svg = rel(svgAbs);
    const file = fs.existsSync(pngAbs) ? rel(pngAbs) : svg;
    const dx = s.x - node.x;
    const dy = s.y - node.y;
    return {
      id: s.id,
      title: (s.title || "Sketch").replace(/\s+/g, " ").slice(0, 60),
      file,
      svg,
      box: { x: [pct(dx / w), pct((dx + s.w) / w)], y: [pct(dy / h), pct((dy + s.h) / h)], unit: "% of the node" },
      px: { x: Math.round(dx), y: Math.round(dy), w: Math.round(s.w), h: Math.round(s.h) },
    };
  });
}

const formatSketchOverlay = (s: SketchOverlay) =>
  `${s.id} "${s.title}"${s.onNode ? ` on ${s.onNode}` : ""} at x ${s.box.x[0]}–${s.box.x[1]}% y ${s.box.y[0]}–${s.box.y[1]}% → ${s.file}${s.file !== s.svg ? ` (svg: ${s.svg})` : ""}`;

/** One-line summary of sketch nodes overlapping `node`, for watch/comments output. */
export function sketchesOverLine(root: string, node: BoardNode | undefined, nodes: readonly BoardNode[]): string {
  if (!node) return "";
  const list = sketchesOverInfo(root, node, nodes);
  return list.length ? ` · sketch${list.length === 1 ? "" : "es"} on node: ${list.map(formatSketchOverlay).join("; ")}` : "";
}

/** Unique sketch nodes overlapping any of `nodeIds` (for task comments mentioning `@node`). */
export function taskSketchesOver(root: string, nodeIds: readonly string[], nodes: readonly BoardNode[]): SketchOverlay[] {
  const seen = new Set<string>();
  const out: SketchOverlay[] = [];
  for (const id of nodeIds) {
    const n = nodes.find((x) => x.id === id);
    if (!n) continue;
    for (const s of sketchesOverInfo(root, n, nodes)) {
      const k = `${s.id}:${n.id}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ ...s, onNode: n.id });
    }
  }
  return out;
}

/** One-line summary of sketch nodes overlapping a task's referenced nodes. */
export function taskSketchesOverLine(root: string, nodeIds: readonly string[], nodes: readonly BoardNode[]): string {
  const list = taskSketchesOver(root, nodeIds, nodes);
  return list.length ? ` · sketch${list.length === 1 ? "" : "es"} on node: ${list.map(formatSketchOverlay).join("; ")}` : "";
}

type Box = { x: number; y: number; w: number; h: number };
/** The long side of a picture an agent reads: larger ones are made smaller before the model sees them. */
const OUT = 1600;
/** Air round the place, in px of the page. */
const AIR = 56;
const grow = (b: Box, m: number): Box => ({ x: b.x - m, y: b.y - m, w: b.w + 2 * m, h: b.h + 2 * m });
const union = (a: Box, b: Box): Box => {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
};
/** `v` moved into `b`; cut only when it is larger. */
const into = (v: Box, b: Box): Box => {
  const w = Math.min(v.w, b.w);
  const h = Math.min(v.h, b.h);
  return { x: Math.max(b.x, Math.min(v.x, b.x + b.w - w)), y: Math.max(b.y, Math.min(v.y, b.y + b.h - h)), w, h };
};
/** The part of `a` on `b`; null when they are apart. */
const meet = (a: Box, b: Box): Box | null => {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const w = Math.min(a.x + a.w, b.x + b.w) - x;
  const h = Math.min(a.y + a.h, b.y + b.h) - y;
  return w < 0 || h < 0 ? null : { x, y, w, h };
};
const holds = (b: Box, p: { x: number; y: number }, slack = 0) => p.x >= b.x - slack && p.x <= b.x + b.w + slack && p.y >= b.y - slack && p.y <= b.y + b.h + slack;

/**
 * The part a picture shows. every size was a share of the node (a ring of 2 %, a margin
 * of 8 %, a line of 1/220 of its long side): on a landing page 21,382 px tall the ring went round a whole
 * section, the pen was a 97 px blob and the crop 4,261 px tall. Now the place decides, in px of the page.
 * close: the place with air, at least 640 × 440 px, so the words around it can be read.
 */
export function closeView(place: Box, bounds: Box): Box {
  const v = grow(place, AIR);
  const w = Math.max(v.w, 640);
  const h = Math.max(v.h, 440);
  return into({ x: v.x - (w - v.w) / 2, y: v.y - (h - v.h) / 2, w, h }, bounds);
}
/** wide: all of `bounds`, or, on a page longer than a picture can show, its full width and one screen round the place. */
export function wideView(place: Box, bounds: Box): Box {
  const h = Math.max(OUT / Math.min(1, OUT / bounds.w), place.h + 2 * AIR);
  return bounds.h <= h ? bounds : into({ x: bounds.x, y: place.y + place.h / 2 - h / 2, w: bounds.w, h }, bounds);
}
/** Picture px per page px: 1, more for a small node, less when a side would pass OUT. */
export const viewZoom = (v: Box) => Math.min(3, OUT / Math.max(v.w, v.h), Math.max(1, 480 / v.w));

/**
 * The pin in a picture of `out` px: a dot on the exact point, and what it is on: a thin frame round that element, or a thin
 * ring to find the dot by (no element: a picture, a video, a large section). White edges: it shows on any
 * colour. Beside a drawing the dot stands alone.
 */
export function pointer(at: { x: number; y: number }, out: { w: number; h: number }, find: "ring" | "none" | Box): string {
  const k = Math.min(1.8, Math.max(1, Math.max(out.w, out.h) / 900));
  const n = (v: number) => Math.round(v * 10) / 10;
  const c = `cx="${n(at.x)}" cy="${n(at.y)}"`;
  const twice = (shape: string) => `<${shape} fill="none" stroke="#fff" stroke-width="${n(4.5 * k)}"/><${shape} fill="none" stroke="${MARK_COLOR}" stroke-width="${n(2 * k)}"/>`;
  const area =
    find === "none" ? "" : find === "ring" ? twice(`circle ${c} r="${n(22 * k)}"`) : twice(`rect x="${n(find.x)}" y="${n(find.y)}" width="${n(find.w)}" height="${n(find.h)}" rx="4"`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${out.w}" height="${out.h}" style="position:absolute;left:0;top:0">${area}<circle ${c} r="${n(6 * k)}" fill="${MARK_COLOR}" stroke="#fff" stroke-width="${n(2 * k)}"/></svg>`;
}

type Part = Box & { file: string | null; title: string };
/** The page Chrome photographs: the nodes' pictures (a white card for one with none), the marks over them, cut to `view`. */
function composeHtml(parts: Part[], view: Box, zoom: number, out: { w: number; h: number }, over: string, back: string): string {
  const under = parts
    .map((p) => {
      const at = `position:absolute;left:${p.x - view.x}px;top:${p.y - view.y}px;width:${p.w}px;height:${p.h}px`;
      return p.file
        ? `<img src="${esc(p.file)}" style="${at};object-fit:fill">`
        : `<div style="${at};background:#fff;border:2px solid #e6e4e0;box-sizing:border-box;font:600 ${Math.max(14, Math.round(Math.min(p.w, 1600) / 40))}px system-ui;color:#6b6b6b;padding:16px">${esc(p.title)}</div>`;
    })
    .join("");
  return `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;background:${back};overflow:hidden}</style>
<div style="position:absolute;left:0;top:0;width:${view.w}px;height:${view.h}px;transform:scale(${zoom});transform-origin:0 0">${under}</div>
<div style="position:absolute;left:0;top:0;width:${out.w}px;height:${out.h}px">${over}</div>`;
}

/** The marks (board or node px) as they lie in a picture of `view`: the pen's width is the picture's, not the node's. */
const marksOver = (marks: Stroke[], view: Box, zoom: number, out: { w: number; h: number }) =>
  marks.length
    ? marksSvg(marks.map((s) => ({ ...s, points: s.points.map(([x, y, p]) => [((x - view.x) * zoom) / out.w, ((y - view.y) * zoom) / out.h, p] as [number, number, number]) })), out.w, out.h).replace("<svg ", '<svg style="position:absolute;left:0;top:0" ')
    : "";

export type MarkOptions = {
  /** The comment's exact point (0–1 of the node), with or without marks. */
  pin?: { x: number; y: number };
  /** The element under the pin, in px of the node's picture. */
  el?: Box;
  /** The nodes round this one, for a drawing that goes past its edge, and how to get a node's picture file. */
  near?: { nodes: BoardNode[]; baseOf: (n: BoardNode) => string | null };
  /** A page too long for one sharp picture: its part from `y`, `h` px tall, at full size (a file), or null. */
  part?: (y: number, h: number) => Promise<string | null>;
  /** `node` is only a place on the empty canvas (board px): nothing to draw for it. */
  canvas?: boolean;
};

/**
 * Draw the marks of one comment. `base` is the node's picture file (a snap, an image, a sketch
 * SVG) or null. `overlays` are sketch nodes sitting on top of `node` on the canvas, composited
 * between `base` and the marks so agents see them where the user placed them. A drawing past the
 * node's edge takes the picture there, over the nodes it is on (`near`). Returns false when Chrome
 * is missing (the marks stay in comments.json).
 */
export async function renderMarks(
  root: string,
  commentId: string,
  node: BoardNode,
  marks: Stroke[],
  base: string | null,
  overlays: BoardNode[] = [],
  opts: MarkOptions = {},
): Promise<boolean> {
  if ((!strokesBox(marks) && !opts.pin) || !hasChrome) return false;
  const dir = contextDir(root, commentId);
  fs.mkdirSync(dir, { recursive: true });
  const w = Math.max(40, Math.round(node.w));
  const h = Math.max(40, Math.round(node.h));
  const self: Box = { x: 0, y: 0, w, h };
  const px = marks.map((s) => ({ ...s, points: s.points.map(([x, y, p]) => [x * w, y * h, p] as [number, number, number]) }));
  // A pin off the picture (a site's page, shot at its top) is not drawn: the line says so.
  const pin = opts.pin && holds({ x: 0, y: 0, w: 1, h: 1 }, opts.pin) ? { x: opts.pin.x * w, y: opts.pin.y * h } : null;

  // The place: the drawing and the pin; with a pin alone, the element under it too, unless that is a whole section.
  const inkBox = strokesBox(px);
  const ink: Box | null = inkBox && { x: inkBox.x0, y: inkBox.y0, w: inkBox.x1 - inkBox.x0, h: inkBox.y1 - inkBox.y0 };
  const point: Box | null = pin && { ...pin, w: 0, h: 0 };
  const el = !ink && pin && opts.el && opts.el.w <= 900 && opts.el.h <= 700 && holds(opts.el, pin, 2) ? opts.el : undefined;
  let place = ink && point ? union(ink, point) : (ink ?? point ?? self);
  if (el) place = union(place, el);
  // A drawing past the edge: the picture goes there with it, when it can show what is there.
  const past = Boolean(ink && opts.near && (ink.x < 0 || ink.y < 0 || ink.x + ink.w > w || ink.y + ink.h > h));
  // Else only the part on the node; a drawing that is all beside it, with nothing known there: the whole node.
  if (!past && ink) place = meet(place, self) ?? self;

  const tempFiles = ["mark.html", "crop.html"];
  let baseName: string | null = null;
  if (base && fs.existsSync(base)) {
    baseName = "base" + path.extname(base).toLowerCase();
    fs.copyFileSync(base, path.join(dir, baseName));
  }
  const sketchPics: Part[] = [];
  overlays.forEach((s, i) => {
    const svg = sketchFile(root, s.id, ".svg");
    const png = sketchFile(root, s.id, ".png");
    const src = fs.existsSync(svg) ? svg : fs.existsSync(png) ? png : null;
    if (!src) return;
    const name = `sketch-${i}-${s.id.replace(/[^A-Za-z0-9_-]/g, "")}${path.extname(src).toLowerCase()}`;
    fs.copyFileSync(src, path.join(dir, name));
    tempFiles.push(name);
    const pic = { file: name, title: "", x: s.x - node.x, y: s.y - node.y, w: s.w, h: s.h };
    sketchPics.push(pic);
    // The place touches this sketch: all of it is shown, unless it is as large as a page.
    const shown = past ? pic : meet(pic, self);
    if (shown && meet(place, shown) && pic.w <= 1200 && pic.h <= 1200) place = union(place, { x: shown.x, y: shown.y, w: shown.w, h: shown.h });
  });

  const bounds = past || opts.canvas ? union(self, grow(place, AIR)) : self;
  const views = { crop: closeView(place, bounds), mark: wideView(place, bounds) };
  const parts: Part[] = opts.canvas ? [] : [{ ...self, file: baseName, title: node.title }];
  if (past || opts.canvas) {
    const v = union(views.crop, views.mark);
    const others = (opts.near?.nodes ?? []).filter(
      (n) =>
        n.id !== node.id && n.page === node.page && n.kind !== "text" && !overlays.some((o) => o.id === n.id) &&
        n.x - node.x < v.x + v.w && n.x - node.x + n.w > v.x && n.y - node.y < v.y + v.h && n.y - node.y + n.h > v.y,
    );
    const round: Part[] = [];
    for (const n of others.sort((a, b) => Number(a.kind === "sketch") - Number(b.kind === "sketch")).slice(0, 24)) {
      const from = opts.near!.baseOf(n);
      let file: string | null = null;
      if (from && fs.existsSync(from)) {
        file = `near-${n.id.replace(/[^A-Za-z0-9_-]/g, "")}${path.extname(from).toLowerCase()}`;
        fs.copyFileSync(from, path.join(dir, file));
        tempFiles.push(file);
      }
      round.push({ file, title: (n.title || n.text || n.id).replace(/\s+/g, " ").slice(0, 60), x: n.x - node.x, y: n.y - node.y, w: n.w, h: n.h });
    }
    parts.unshift(...round);
  }
  if (opts.part) {
    const v = into(union(views.crop, views.mark), self);
    const y = Math.floor(v.y);
    const tall = Math.min(h, Math.ceil(v.y + v.h)) - y;
    const file = await opts.part(y, tall);
    if (file) parts.push({ x: 0, y, w, h: tall, title: "", file: path.relative(dir, file) });
  }
  parts.push(...sketchPics);

  const back = past || opts.canvas ? "#fafafa" : "#fff";
  const cropZoom = viewZoom(views.crop);
  const shoot = (name: "crop" | "mark") => {
    const v = views[name];
    const zoom = name === "crop" ? cropZoom : Math.min(1, OUT / Math.max(v.w, v.h));
    const out = { w: Math.max(40, Math.round(v.w * zoom)), h: Math.max(40, Math.round(v.h * zoom)) };
    const on = (b: Box): Box => ({ x: (b.x - v.x) * zoom, y: (b.y - v.y) * zoom, w: b.w * zoom, h: b.h * zoom });
    const over = marksOver(px, v, zoom, out) + (pin ? pointer(on(point!), out, ink ? "none" : el ? grow(on(el), 3) : "ring") : "");
    fs.writeFileSync(path.join(dir, `${name}.html`), composeHtml(parts, v, zoom, out, over, back));
    return pageShot(pathToFileURL(path.join(dir, `${name}.html`)).href, out.w, out.h, path.join(dir, `${name}.png`), 1);
  };
  const [okCrop, okMark] = await Promise.all([shoot("crop"), shoot("mark")]);

  const unit = strokesBox(marks);
  const pct = (v: number) => Math.round(v * 100);
  const r = Math.round;
  const viewOf = (v: Box) => ({ x: r(v.x), y: r(v.y), w: r(v.w), h: r(v.h) });
  const sketchesOver = overlays.length ? sketchesOverInfo(root, node, overlays) : [];
  writeTarget(dir, {
    comment: commentId,
    node: { id: node.id, title: node.title, src: node.src ?? null, kind: node.kind ?? null, w, h },
    ...(unit ? { box: { x: [pct(unit.x0), pct(unit.x1)], y: [pct(unit.y0), pct(unit.y1)], unit: "% of the node" } } : {}),
    strokes: marks.length,
    ...(pin ? { point: { x: r((pin.x - views.crop.x) * cropZoom), y: r((pin.y - views.crop.y) * cropZoom), unit: "px of crop.png: the exact place of the pin" } } : opts.pin ? { point: null } : {}),
    ...(el ? { frame: "the thin frame in the pictures is the element under the pin" } : {}),
    shows: { crop: viewOf(views.crop), mark: viewOf(views.mark), unit: "px of the node's picture" },
    ...(leavesNode(marks) && !opts.canvas ? { pastTheNode: outsideTargets(root, node, marks) } : {}),
    ...(sketchesOver.length ? { sketchesOver } : {}),
    base: baseName,
    files: { mark: okMark ? "mark.png" : null, crop: okCrop ? "crop.png" : null },
  });
  for (const f of tempFiles) fs.rmSync(path.join(dir, f), { force: true });
  return okMark && okCrop;
}

/** A PNG of a sketch on white (agents that cannot read SVG read this). */
export async function renderSketch(root: string, node: BoardNode): Promise<boolean> {
  const svg = sketchFile(root, node.id);
  if (!hasChrome || !fs.existsSync(svg)) return false;
  const html = sketchFile(root, node.id, ".html");
  fs.writeFileSync(html, `<!doctype html><style>html,body{margin:0;background:#fff}</style><img src="${esc(path.basename(svg))}">`);
  try {
    return await pageShot(pathToFileURL(html).href, Math.max(40, Math.round(node.w)), Math.max(40, Math.round(node.h)), sketchFile(root, node.id, ".png"), 1);
  } finally {
    fs.rmSync(html, { force: true });
  }
}

/** A one-line description of a comment's marks, for the watch. */
export function marksLine(root: string, commentId: string, marks: Stroke[], time?: number, scroll?: { x: number; y: number }, node?: BoardNode, pin?: Pin): string {
  const past = node && leavesNode(marks) ? targetsText(outsideTargets(root, node, marks)) : "";
  return marksLineOnNode(root, commentId, marks, time, scroll, pin) + past;
}

function marksLineOnNode(root: string, commentId: string, marks: Stroke[], time?: number, scroll?: { x: number; y: number }, pin?: Pin): string {
  const b = strokesBox(marks);
  if (!b) return "";
  // A drawing may go past the node's edge: the % say the part on the node.
  const pct = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 100);
  const p = contextPaths(root, commentId);
  const t = drawnTarget(root, commentId);
  scroll = t.scroll ?? scroll; // the scroll the page really took
  const under = t.element ? elWords(t.element.selector, t.element.text) : "";
  // The pin's own place and element: the drawing may be far from it, or beside the node.
  const at0 = pin ? ` · pin: ${pinPlace(pin)}${pin.el ? `, on ${elWords(pin.el.sel, pin.el.text)}` : ""}` : "";
  const el = at0 + (under ? ` · element: ${under}` : "");
  // The % are of the part on screen: say where that part was, or the agent looks at the top of the page.
  const at = scroll && (scroll.x || scroll.y) ? `, on the page scrolled to ${scroll.x ? `x ${scroll.x} px, ` : ""}y ${scroll.y} px` : "";
  // All of it beside the node ("x 0–0%" would say its edge).
  const beside = [b.x1 < 0 ? "left of" : b.x0 > 1 ? "right of" : "", b.y1 < 0 ? "above" : b.y0 > 1 ? "below" : ""].filter(Boolean).join(" and ");
  const where = beside ? `${beside} the node` : `x ${pct(b.x0)}–${pct(b.x1)}% y ${pct(b.y0)}–${pct(b.y1)}%`;
  return ` · marks: ${marks.length} stroke${marks.length === 1 ? "" : "s"}${time ? ` at ${time.toFixed(1)} s` : ""}, ${where}${at} → ${p.crop} (${pin && t.point !== null ? "the dot is the pin; " : ""}wider: ${p.mark})${el}`;
}

/** A drawing on the empty canvas (board px), for the watch. */
export function canvasMarksLine(root: string, commentId: string, marks: Stroke[]): string {
  const b = strokesBox(marks);
  if (!b) return "";
  const r = Math.round;
  return ` · drawing: ${marks.length} stroke${marks.length === 1 ? "" : "s"} at x ${r(b.x0)}–${r(b.x1)} y ${r(b.y0)}–${r(b.y1)} (board px) → ${contextPaths(root, commentId).crop} (the dot is the pin)`;
}


/** A node a stroke of a task's drawing touches (its box meets the stroke's box), in board px. */
function touches(n: BoardNode, s: Stroke): boolean {
  const b = strokesBox([s]);
  return Boolean(b && b.x1 >= n.x && b.x0 <= n.x + n.w && b.y1 >= n.y && b.y0 <= n.y + n.h);
}

/** The nodes of `page` a task's strokes touch, smallest first when one lies on another. */
export function taskTouched(nodes: BoardNode[], page: string, marks: Stroke[]): BoardNode[] {
  return nodes.filter((n) => n.page === page && n.w > 0 && n.h > 0 && marks.some((s) => touches(n, s))).sort((a, b) => a.w * a.h - b.w * b.h);
}

/** The board px strokes in a node's space (0–1 of its box). */
const toNode = (n: BoardNode, marks: Stroke[]): Stroke[] =>
  marks.map((s) => ({ ...s, points: s.points.map(([x, y, p]) => [(x - n.x) / n.w, (y - n.y) / n.h, p] as [number, number, number]) }));

/**
 * Draw a task's pictures (see above). `baseOf` gives a node's picture file (the server's snap, an
 * image file, a sketch) or null. Returns false when Chrome is missing or nothing could be drawn.
 */
export async function renderTaskMarks(
  root: string,
  taskId: string,
  page: string,
  marks: Stroke[],
  nodes: BoardNode[],
  baseOf: (n: BoardNode) => string | null | Promise<string | null>,
): Promise<boolean> {
  const all = strokesBox(marks); // board px here
  if (!all || !hasChrome) return false;
  const dir = contextDir(root, taskId);
  fs.mkdirSync(dir, { recursive: true });
  const touched = taskTouched(nodes, page, marks);
  const label = (n: BoardNode) => (n.title || n.text || n.id).replace(/\s+/g, " ").slice(0, 60);
  // The board views: the drawing with a margin (crop), and the drawing with its nodes whole (mark).
  const M = 40;
  const box = (x0: number, y0: number, x1: number, y1: number) => ({ x: Math.round(x0), y: Math.round(y0), w: Math.max(40, Math.round(x1 - x0)), h: Math.max(40, Math.round(y1 - y0)) });
  const cropView = box(all.x0 - M, all.y0 - M, all.x1 + M, all.y1 + M);
  const wholeView = box(
    Math.min(all.x0, ...touched.map((n) => n.x)) - M,
    Math.min(all.y0, ...touched.map((n) => n.y)) - M,
    Math.max(all.x1, ...touched.map((n) => n.x + n.w)) + M,
    Math.max(all.y1, ...touched.map((n) => n.y + n.h)) + M,
  );
  // A long page: its full width and one screen round the drawing (as a comment's mark.png).
  const markView = wideView({ x: all.x0, y: all.y0, w: all.x1 - all.x0, h: all.y1 - all.y0 }, wholeView);
  const within = (view: { x: number; y: number; w: number; h: number }) =>
    nodes.filter((n) => n.page === page && n.kind !== "text" && n.x < view.x + view.w && n.x + n.w > view.x && n.y < view.y + view.h && n.y + n.h > view.y);
  // Each picture once, copied next to the pages Chrome loads (the mark view holds the crop view's nodes).
  const bases = new Map<string, string | null>();
  const need = [...new Map([...within(markView), ...touched].map((n) => [n.id, n])).values()];
  for (let i = 0; i < need.length; i += 3)
    await Promise.all(
      need.slice(i, i + 3).map(async (n) => {
        const base = await baseOf(n);
        let name: string | null = null;
        if (base && fs.existsSync(base)) {
          name = `base-${n.id}${path.extname(base).toLowerCase()}`;
          if (path.resolve(base) !== path.resolve(path.join(dir, name))) fs.copyFileSync(base, path.join(dir, name));
        }
        bases.set(n.id, name);
      }),
    );
  const fileOf = (n: BoardNode) => bases.get(n.id) ?? null;
  const shoot = async (name: string, view: { x: number; y: number; w: number; h: number }, zoom: number) => {
    const inView = within(view).sort((a, b) => Number(a.kind === "sketch") - Number(b.kind === "sketch"));
    const parts = inView.map((n) => ({ file: fileOf(n), title: label(n), x: n.x, y: n.y, w: n.w, h: n.h }));
    const out = { w: Math.max(40, Math.round(view.w * zoom)), h: Math.max(40, Math.round(view.h * zoom)) };
    fs.writeFileSync(path.join(dir, `${name}.html`), composeHtml(parts, view, zoom, out, marksOver(marks, view, zoom, out), "#fafafa"));
    try {
      return await pageShot(pathToFileURL(path.join(dir, `${name}.html`)).href, out.w, out.h, path.join(dir, `${name}.png`), 1);
    } finally {
      fs.rmSync(path.join(dir, `${name}.html`), { force: true });
    }
  };
  const okCrop = await shoot("crop", cropView, viewZoom(cropView));
  const okMark = await shoot("mark", markView, Math.min(1, OUT / Math.max(markView.w, markView.h)));
  // Each node a stroke touches: its own mark and crop (renderMarks in a folder of its own, moved up).
  const perNode: { id: string; title: string; src: string | null; box: { x: number[]; y: number[]; unit: string }; crop: string | null; mark: string | null }[] = [];
  const queue = touched.slice(0, 12);
  const one = async (n: BoardNode) => {
    const mine = marks.filter((s) => touches(n, s));
    const local = toNode(n, mine);
    const sub = `${taskId}/${n.id}`;
    const base = fileOf(n);
    await renderMarks(root, sub, n, local, base ? path.join(dir, base) : null, sketchesOnNode(n, nodes));
    const subDir = contextDir(root, sub);
    const move = (f: string, to: string) => {
      const from = path.join(subDir, f);
      if (!fs.existsSync(from)) return null;
      fs.renameSync(from, path.join(dir, to));
      return to;
    };
    const b = strokesBox(local)!;
    const pct = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 100);
    perNode.push({
      id: n.id,
      title: label(n),
      src: n.src ?? null,
      box: { x: [pct(b.x0), pct(b.x1)], y: [pct(b.y0), pct(b.y1)], unit: "% of the node" },
      crop: move("crop.png", `crop-${n.id}.png`),
      mark: move("mark.png", `mark-${n.id}.png`),
    });
    fs.rmSync(subDir, { recursive: true, force: true });
  };
  // Three at a time: each is two Chrome runs.
  for (let i = 0; i < queue.length; i += 3) await Promise.all(queue.slice(i, i + 3).map(one));
  perNode.sort((a, b) => touched.findIndex((n) => n.id === a.id) - touched.findIndex((n) => n.id === b.id));
  const r = Math.round;
  writeTarget(dir, {
    task: taskId,
    page,
    strokes: marks.length,
    box: { x: [r(all.x0), r(all.x1)], y: [r(all.y0), r(all.y1)], unit: "board px" },
    touched: perNode,
    ...(touched.length > queue.length ? { more: touched.slice(queue.length).map((n) => n.id) } : {}),
    files: { crop: okCrop ? "crop.png" : null, mark: okMark ? "mark.png" : null },
  });
  for (const f of fs.readdirSync(dir)) if (/^(crop|mark)\.svg$|^base-|^page-/.test(f)) fs.rmSync(path.join(dir, f), { force: true });
  return okCrop || okMark;
}

/** A task's picture paths, as --json names them: the whole drawing and one crop per node touched. */
export function taskContextPaths(root: string, taskId: string) {
  const p = contextPaths(root, taskId);
  const dir = contextDir(root, taskId);
  const rel = (f: string) => path.relative(root, path.join(dir, f)).split(path.sep).join("/");
  let nodes: { id: string; title: string; crop: string | null; mark: string | null; box: unknown }[] = [];
  try {
    const t = JSON.parse(fs.readFileSync(path.join(dir, "target.json"), "utf8")) as { touched?: { id: string; title: string; crop: string | null; mark: string | null; box: unknown }[] };
    nodes = (t.touched ?? []).map((x) => ({ id: x.id, title: x.title, crop: x.crop ? rel(x.crop) : null, mark: x.mark ? rel(x.mark) : null, box: x.box }));
  } catch {
    /* not drawn yet */
  }
  return { ...p, nodes };
}

/** A task's drawing in one part of the watch's line. */
export function taskMarksLine(root: string, taskId: string, marks: Stroke[]): string {
  const b = strokesBox(marks);
  if (!b) return "";
  const r = Math.round;
  const t = taskContextPaths(root, taskId);
  const on = t.nodes.filter((n) => n.crop).map((n) => `"${n.title}" ${n.id} → ${n.crop}`);
  return ` · drawing: ${marks.length} stroke${marks.length === 1 ? "" : "s"} at x ${r(b.x0)}–${r(b.x1)} y ${r(b.y0)}–${r(b.y1)} (board px) → ${t.crop} (whole: ${t.mark})${on.length ? ` · on ${on.join("; ")}` : ""}`;
}
