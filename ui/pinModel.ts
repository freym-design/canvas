// Comment pins. As in Figma, a comment is a node + an offset from
// the node's top-left corner, or a point of the canvas. On an HTML page the offset is in px of the
// whole page and the pin also keeps the element under it, so it moves with the page's content
// (ui/frameScroll.ts asks the frame where it is). Comments at the same point form one pin (one
// thread); a comment with no pin (older ones, notes) sits at its node's corner.
import type { BoardNode, Comment, Pin } from "./api";
import type { Stroke } from "./ink";
import { mediaKind } from "./HtmlNode";
import { commentState } from "./status";
import { isAgentNote } from "../src/working";

export type Rect = { x: number; y: number; w: number; h: number };

/** One pin on the canvas: the comments at one point. */
export type PinGroup = {
  key: string;
  nodeId?: string;
  page?: string;
  /** None: the whole node (a comment from before pins): the pin sits at the node's corner. */
  pin?: Pin;
  comments: Comment[];
};

/** The pin a comment belongs to. */
export const pinKey = (c: Pick<Comment, "nodeId" | "page" | "pin">): string =>
  c.nodeId ? (c.pin ? `${c.nodeId}|${c.pin.x}|${c.pin.y}` : `${c.nodeId}|node`) : `canvas|${c.page}|${c.pin?.x}|${c.pin?.y}`;

/** The pin of a whole node: its older comments and the agent's notes. */
export const nodeKey = (nodeId: string) => `${nodeId}|node`;

/** An HTML page in a frame (a pin on it is in page px): not a picture, video, native ios:// screen, sketch or text. */
export const isPageNode = (n: Pick<BoardNode, "kind" | "src">) =>
  Boolean(n.src && !n.kind && mediaKind(n.src) === null && !/^ios:\/\//i.test(n.src));

/** The comments of one page as pins, in the order they were first written. */
export function groupPins(comments: Comment[], pageOf: Map<string, string>, page: string): PinGroup[] {
  const out = new Map<string, PinGroup>();
  for (const c of comments) {
    if ((c.nodeId ? pageOf.get(c.nodeId) : c.page) !== page) continue;
    const key = pinKey(c);
    const g = out.get(key) ?? out.set(key, { key, nodeId: c.nodeId, page: c.nodeId ? undefined : c.page, pin: c.pin, comments: [] }).get(key)!;
    g.comments.push(c);
  }
  return [...out.values()];
}

export type PinLook = "asks" | "working" | "replied" | "open" | "done";
export function pinLook(g: PinGroup, now: number, unseen: (c: Comment) => boolean, asking?: (c: Comment) => boolean): PinLook {
  let look: PinLook = "done";
  if (asking && g.comments.some((c) => !isAgentNote(c) && commentState(c, now) === "asks" && asking(c))) return "asks";
  for (const c of g.comments) {
    if (isAgentNote(c)) continue; // a note (★ pick, a question): read in the thread
    const s = commentState(c, now);
    if (s === "working") return "working";
    if ((s === "done" || (s === "asks" && !asking)) && unseen(c)) look = "replied";
    else if (look === "done" && (s === "draft" || s === "waiting" || s === "asks")) look = "open";
  }
  return look;
}

/**
 * A comment's drawing (the pen in the comment box; older comments' pen marks): node space on a
 * node (−1…2: it may go past the edge), board px on the empty canvas. On a page, `scroll` is where
 * the page was when it was drawn: the drawing moves with the page's content, like the pin.
 */
export type Ink = { nodeId?: string; strokes: Stroke[]; scroll?: { x: number; y: number }; faint?: boolean; picked?: number };

/**
 * A drawing in board px now, and the box it is cut to (a page that scrolled since it was drawn: only
 * what is on the node shows). Its width is one of the screen (src/inkline.ts). Null: its node is gone.
 */
export function inkToBoard(ink: Ink, r: Rect | undefined, page: boolean, cur?: { x: number; y: number }): { strokes: Stroke[]; clip?: Rect } | null {
  if (!ink.nodeId) return { strokes: ink.strokes };
  if (!r) return null;
  const dx = page ? (ink.scroll?.x ?? 0) - (cur?.x ?? 0) : 0;
  const dy = page ? (ink.scroll?.y ?? 0) - (cur?.y ?? 0) : 0;
  return {
    strokes: ink.strokes.map((s) => ({ ...s, points: s.points.map(([x, y, p]) => [r.x + x * r.w + dx, r.y + y * r.h + dy, p] as [number, number, number]) })),
    ...(dx || dy ? { clip: r } : {}),
  };
}

/** Off the page's view: the pin is drawn at that edge of the node. */
export type Off = "up" | "down" | null;

/** The top right of the pen marks of a pin's comments (0–1 of the node), if they have marks. */
function marksCorner(g: PinGroup): { x: number; y: number } | null {
  let x = -1;
  let y = 2;
  for (const c of g.comments) for (const s of c.marks ?? []) for (const [px, py] of s.points) (x = Math.max(x, px)), (y = Math.min(y, py));
  return x < 0 ? null : { x: Math.min(1, x), y: Math.max(0, y) };
}

/**
 * Where a pin is on the canvas now (board px), or null (its node is gone). A page pin: where its
 * live frame put it (`at`, view px), else its page px less the frame's scroll (`scroll`; a picture
 * is the top of the page). Outside the node's box it goes to the nearest edge (`off`). A node's own
 * thread (no pin): at its marks, else `corner` = inside its top right corner (the label row above
 * the node keeps its title).
 */
export function pinPoint(
  g: PinGroup,
  r: Rect | undefined,
  at?: [number, number],
  scroll?: { x: number; y: number },
): { x: number; y: number; off: Off; corner?: true } | null {
  const p = g.pin;
  if (!g.nodeId) return p ? { x: p.x, y: p.y, off: null } : null;
  if (!r) return null;
  if (!p) {
    const m = marksCorner(g);
    return m ? { x: r.x + m.x * r.w, y: r.y + m.y * r.h, off: null } : { x: r.x + r.w, y: r.y, off: null, corner: true };
  }
  if (p.in !== "page") return { x: r.x + p.x * r.w, y: r.y + p.y * r.h, off: null };
  const [vx, vy] = at ?? [p.x - (scroll?.x ?? 0), p.y - (scroll?.y ?? 0)];
  const off: Off = vy < 0 ? "up" : vy > r.h ? "down" : null;
  return { x: r.x + Math.max(0, Math.min(r.w, vx)), y: r.y + Math.max(0, Math.min(r.h, vy)), off };
}
