// Comments: the user writes on a node in the canvas, an agent session receives them
// (`freym comments --watch`; Claude Code runs it in its Monitor tool) and answers with
// `freym reply`. Stored in .board/comments.json, changed under the board lock.
//
// Sending: a comment from
// the canvas goes to the agent at once (Enter), as a batch of one. ⌥Enter or "Queue" keeps it
// as a DRAFT until the user presses "Send N comments"; then all drafts get one batch id and the
// watch prints them as one block. A comment with no `draft` field counts as sent (old files).
// Marks: strokes the user drew on the node with the pen, in node space (0–1); the server
// draws them on the node picture (.board/context/<id>/mark.png and crop.png).
// Pins: the comment tool puts a
// comment at a point, the way Figma keeps a comment as a node id + an offset from the node's
// top-left corner, or as canvas coordinates when it is on no node. On an HTML page the point is in
// px of the whole page (its scroll added), with the element under it, so the pin moves with the
// page's content. A comment with no pin (made before, a note) stays valid.
import { checkTaskFiles, giveTaskFiles } from "./taskpics.js";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { boardPaths, sharedRead, readBoard, withLock, writeJsonAtomic, BoardError, refuseNewer, COMMENTS_FORMAT, type BoardNode } from "./store.js";
import { cleanStrokes, type Stroke } from "./strokes.js";
import { mediaKind } from "./media.js";
import { alive } from "./processes.js";
import { answers, isAgentNote, isAgentRuntime } from "./working.js";
export { isAgentNote };
import { cleanState, writeStateFiles, type PageState } from "./pagestate.js";
import type { PlanStep, WorkProgress } from "./progress-model.js";
export type { Stroke };
export type { PageState };
export type { PlanStep, WorkProgress };

/**
 * Where a comment sits. `in` says what x, y are:
 *   "canvas": board px; the comment is on no node (`page` names its page).
 *   "page":   px of the whole HTML page, its scroll added; `el` = the element under the point
 *             and the point's place in that element's box (0–1), as the live frame saw it.
 *   "node":   0–1 of the node's box (a picture, a video, a sketch, a title or a note), as marks.
 */
export type Pin = { in: "canvas" | "page" | "node"; x: number; y: number; el?: PinElement; setting?: PinSetting };
/**
 * What a pin on a settings node is on: the canvas reads it from the node's rows, as a page's frame says its element. `group` and `row`:
 * the names the page gives; `part`: «option «B»», «switch (on)», «slider (27pt)», «the name», «the group title».
 */
export type PinSetting = { group?: string; row?: string; key?: string; part?: string };
export type PinElement = { sel: string; fx: number; fy: number; tag?: string; text?: string };

export type Reply = { text: string; by: string; at: string };
/**
 * A step in a comment's life, for the canvas's «working» panel: sent (by the
 * user), picked (a worker took it; older entries also came from watch output), held (`freym hold --as NAME`), progress
 * (`freym progress`), asked (a reply with --keep-open), replied. The last MAX_STEPS only.
 */
export type StepKind = "sent" | "picked" | "held" | "progress" | "asked" | "replied";
export type Step = { kind: StepKind; text?: string; by?: string; at: string };
export type Comment = {
  /** "c_…" for a comment, "t_…" for a task. */
  id: string;
  kind?: "task";
  /** A task's nodes (on its page), in the order the user named them. */
  nodes?: string[];
  /** Pictures pasted into the task field: file names in the task's context folder (src/taskpics.ts). */
  pictures?: string[];
  /** Other files dropped or pasted there (a video, a PDF, a text), the same folder: `f_<id>-<the user's name>`. */
  files?: string[];
  /** The node it is on; none for a comment on the empty canvas (then `page` and `pin` say where). */
  nodeId?: string;
  /** A comment on the canvas: its page. */
  page?: string;
  /** Where it sits (the comment tool); none on older comments: they belong to the whole node. */
  pin?: Pin;
  text: string;
  by: string;
  at: string;
  status: "open" | "done";
  replies: Reply[];
  /** Written in the canvas, not sent to the agent yet. */
  draft?: boolean;
  /** Set when the user sends it: every comment of one "Send" has the same batch. */
  batch?: string;
  sentAt?: string;
  marks?: Stroke[];
  /** A mark on a video: the time (s) of the frame the user drew on. */
  markTime?: number;
  /** A mark on a scrolled page: where its frame was scrolled to (CSS px); the marks are on that view. */
  markScroll?: { x: number; y: number };
  /**
   * The prototype's state under it, by node id: the live frame's address when
   * it is not the node's file, the unsaved values of the wired settings node, the clicks since the frame was
   * mounted, and the DOM as the user saw it (a file in the context folder). A comment: its node; a task: its
   * nodes and the nodes its strokes touch. A pin moved to another node leaves it.
   */
  state?: Record<string, PageState>;
  /** Explicit managed provider target ("claude" | "codex" | "antigravity"): external `freym watch` skips it so it is never stolen. */
  targetProvider?: "claude" | "codex" | "antigravity";
  /**
   * Legacy pickup time, retained for older clients. Old watches wrote it on stdout delivery;
   * it is not proof of acceptance. New work uses acceptedAt and work.at.
   */
  pickedAt?: string;
  /** Explicit acceptance by `hold` or `progress`; a watch never writes this. */
  acceptedAt?: string;
  /** Server response only: recent accepted work whose known owner has not exited. Never persisted. */
  workActive?: boolean;
  /** The agent's last progress line on it (`freym progress <comment id> "…" [--pct 40] [--step 2/5] [--plan "…"]`). */
  work?: { text: string; at: string; pct?: number; done?: number; total?: number; steps?: PlanStep[] };
  /**
   * Who has it (`freym hold --as hero`, src/holds.ts). The canvas shows it as the one working.
   */
  agent?: string;
  /** The agent session that holds it (`freym hold`). */
  lead?: { session?: string; pid?: number };
  /** The user reopened it: replies before this time are old answers. */
  reopenedAt?: string;
  /** Its last steps, the oldest first. */
  steps?: Step[];
};
export type Comments = { version: 1; comments: Comment[] };
export const isSent = (c: Comment) => !c.draft;
/**
 * Since when the server draws a comment's pictures: its Send, or its reopen (a reopened comment whose
 * pictures the sweep took gets them drawn again). The watch waits for them from this time (MARKS_WAIT_MS).
 */
export const drawingSince = (c: Pick<Comment, "at" | "sentAt" | "reopenedAt">): number =>
  Math.max(Date.parse(c.sentAt ?? c.at) || 0, Date.parse(c.reopenedAt ?? "") || 0);

/** The page a comment is on: its node's, or its own (a comment on the canvas). */
export const commentPage = (c: Comment, pageOf: Map<string, string>): string | undefined => (c.nodeId ? pageOf.get(c.nodeId) : c.page);

/** The nodes a comment or task is about: a comment's node, a task's nodes. */
export const commentNodes = (c: Pick<Comment, "kind" | "nodeId" | "nodes">): string[] => (c.kind === "task" ? (c.nodes ?? []) : c.nodeId ? [c.nodeId] : []);

/** The server draws a picture for it (.board/context/<id>/): pen marks, or a pin on a node. */
export const hasContext = (c: Comment): boolean => Boolean(c.marks?.length || (c.nodeId && c.pin && c.pin.in !== "canvas"));

/** An HTML page in a frame (a pin on it is in page px): not a picture, video, sketch or text. */
export const isPageNode = (n: Pick<BoardNode, "kind" | "src">): boolean => Boolean(n.src && !n.kind && mediaKind(n.src) === null);


const MAX_TEXT = 4000;
const MAX_WORK = 200;
export const MAX_STEPS = 10;
/** A step keeps a short text only: the reply itself stays in `replies`. */
const STEP_TEXT = 200;

/**
 * Adds a step (inside a locked write). The same kind by the same one twice in a row is one step:
 * the watch stamps again on each re-arm and a lead may hold again; a repeat would push the real
 * history out of the last ten.
 */
export function addStep(c: Comment, kind: StepKind, opts: { text?: string; by?: string; at?: string } = {}): void {
  const steps = c.steps ?? [];
  const last = steps[steps.length - 1];
  if (last && last.kind === kind && last.by === opts.by && kind !== "progress" && kind !== "asked" && kind !== "replied") return;
  const text = opts.text?.replace(/\s+/g, " ").trim();
  const step: Step = {
    kind,
    ...(text ? { text: text.length > STEP_TEXT ? text.slice(0, STEP_TEXT - 1) + "…" : text } : {}),
    ...(opts.by ? { by: opts.by } : {}),
    at: opts.at ?? new Date().toISOString(),
  };
  c.steps = [...steps, step].slice(-MAX_STEPS);
}

export const commentsFile = (root: string) => path.join(boardPaths(root).dir, "comments.json");

export function readComments(root: string): Comments {
  return readCommentsFile(root).data;
}

/** `readComments` for a loop that only looks (store.ts sharedRead): never change what it returns. */
export const readCommentsShared = (root: string): Comments => sharedRead(commentsFile(root), () => readComments(root));

/** The comments and the format on disk (null: no file yet). */
function readCommentsFile(root: string): { data: Comments; version: number | null } {
  const file = commentsFile(root);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { data: { version: 1, comments: [] }, version: null };
    throw new BoardError(`cannot read ${file}: ${(e as Error).message}`, 3);
  }
  let data: Comments & Record<string, unknown>;
  try {
    data = JSON.parse(text);
    if (!Array.isArray(data?.comments)) throw new Error("no comments array");
  } catch {
    throw new BoardError(`${file} is not valid comments JSON`, 3);
  }
  const version = typeof data.version === "number" ? data.version : 1;
  // Unknown top-level fields stay (a newer board may have added some).
  return { data: { ...data, version: 1, comments: data.comments }, version };
}

/** Comments for a write: refused when a newer board wrote the file. */
function readForWrite(root: string): Comments {
  const { data, version } = readCommentsFile(root);
  refuseNewer(commentsFile(root), version, COMMENTS_FORMAT);
  return data;
}

function cleanText(text: unknown): string {
  if (typeof text !== "string" || !text.trim()) throw new BoardError("the comment text is empty", 1);
  const t = text.trim();
  if (t.length > MAX_TEXT) throw new BoardError(`the comment text is longer than ${MAX_TEXT} characters`, 1);
  return t;
}

function change<T>(root: string, fn: (data: Comments) => T): Promise<T> {
  return withLock(root, () => {
    const data = readForWrite(root);
    const result = fn(data);
    writeJsonAtomic(commentsFile(root), data);
    return result;
  });
}

/**
 * Runs `fn` on all comments under the board lock and saves only when it says so.
 */
export function underCommentsLock<T>(root: string, fn: (data: Comments) => { value: T; dirty: boolean }): Promise<T> {
  return withLock(root, () => {
    const data = readForWrite(root);
    const r = fn(data);
    if (r.dirty) writeJsonAtomic(commentsFile(root), data);
    return r.value;
  });
}

function newBatch(data: Comments): string {
  let batch: string;
  do batch = "b_" + crypto.randomBytes(3).toString("hex");
  while (data.comments.some((c) => c.batch === batch));
  return batch;
}

function find(data: Comments, id: string): Comment {
  const c = data.comments.find((x) => x.id === id);
  if (!c) throw new BoardError(`no comment with id ${id}`, 2);
  return c;
}

/** A frame's scroll from the canvas: two whole numbers of CSS px, 0–1e6; none when the page was at the top. */
function cleanScroll(raw: unknown): { x: number; y: number } | undefined {
  const r = raw as { x?: unknown; y?: unknown } | null | undefined;
  const px = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.round(Math.max(0, Math.min(1e6, v))) : 0);
  const x = px(r?.x);
  const y = px(r?.y);
  return x || y ? { x, y } : undefined;
}

const num = (v: unknown, lo: number, hi: number, digits: number): number | null =>
  typeof v === "number" && Number.isFinite(v) ? Math.round(Math.max(lo, Math.min(hi, v)) * 10 ** digits) / 10 ** digits : null;
/** One line of plain text (a selector, an element's words): no line breaks or control characters. */
const oneLine = (v: unknown, max: number): string | undefined => {
  if (typeof v !== "string") return undefined;
  const t = v.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
  return t || undefined;
};

/**
 * A pin from the canvas, checked. What x, y mean comes from the target, never from the request:
 * no node = board px; a page node = page px; any other node = 0–1 of its box.
 */
function cleanPin(raw: unknown, node: BoardNode | null): Pin | undefined {
  const r = raw as { x?: unknown; y?: unknown; el?: unknown } | null | undefined;
  if (!r || typeof r !== "object") return undefined;
  const kind: Pin["in"] = !node ? "canvas" : isPageNode(node) ? "page" : "node";
  const [lo, hi, digits] = kind === "canvas" ? [-1e7, 1e7, 0] : kind === "page" ? [0, 1e6, 0] : [0, 1, 4];
  const x = num(r.x, lo, hi, digits);
  const y = num(r.y, lo, hi, digits);
  if (x === null || y === null) return undefined;
  const pin: Pin = { in: kind, x, y };
  const e = r.el as { sel?: unknown; fx?: unknown; fy?: unknown; tag?: unknown; text?: unknown } | null | undefined;
  if ((kind === "page" || node?.kind === "text") && e && typeof e === "object") {
    const sel = oneLine(e.sel, 300);
    const fx = num(e.fx, 0, 1, 4);
    const fy = num(e.fy, 0, 1, 4);
    const tag = oneLine(e.tag, 20);
    const text = oneLine(e.text, 120);
    if (sel && fx !== null && fy !== null) pin.el = { sel, fx, fy, ...(tag && /^[a-z][a-z0-9-]*$/.test(tag) ? { tag } : {}), ...(text ? { text } : {}) };
  }
  const st = (r as { setting?: unknown }).setting as Record<string, unknown> | null | undefined;
  if (kind === "node" && node?.kind === "settings" && st && typeof st === "object") {
    const setting: PinSetting = {};
    for (const k of ["group", "row", "part"] as const) {
      const v = oneLine(st[k], 80);
      if (v) setting[k] = v;
    }
    const key = oneLine(st.key, 41);
    if (key && /^[A-Za-z][\w-]{0,40}$/.test(key)) setting.key = key;
    if (Object.keys(setting).length) pin.setting = setting;
  }
  return pin;
}

/** Match a leading `@claude`, `@codex`, `@agy`, or `@antigravity` mention on a board comment or task. */
export function parseProviderMention(text: string): "claude" | "codex" | "antigravity" | undefined {
  const m = text.trim().match(/^@(claude|codex|agy|antigravity)(?=[\s,:;.!?-]|$)/i);
  if (!m) return undefined;
  const k = m[1].toLowerCase();
  return k === "claude" ? "claude" : k === "codex" ? "codex" : "antigravity";
}

function cleanTargetProvider(raw: unknown, text: string): "claude" | "codex" | "antigravity" | undefined {
  if (raw === "claude" || raw === "codex" || raw === "antigravity") return raw;
  return parseProviderMention(text);
}

/**
 * A comment. `nodeId` null = on the empty canvas: then `page` and a pin are needed.
 * `markScroll`: where the page's frame was scrolled when the marks were drawn or the pin was put.
 */
export async function addComment(
  root: string,
  nodeId: string | null,
  text: unknown,
  by = "you",
  opts: { draft?: boolean; send?: boolean; marks?: unknown; markTime?: unknown; markScroll?: unknown; pin?: unknown; page?: unknown; task?: { nodes?: unknown; pictures?: unknown; files?: unknown }; state?: unknown; targetProvider?: unknown } = {},
): Promise<Comment> {
  if (opts.task) return addTask(root, text, by, opts);
  // The comment's drawing: node space on a node (it may go a little past its edge), board px on the canvas.
  const marks = cleanStrokes(opts.marks, nodeId === null ? "free" : "near");
  const scroll = cleanScroll(opts.markScroll);
  const body = typeof text === "string" && !text.trim() && marks.length ? "(see the drawing)" : cleanText(text);
  return change(root, (data) => {
    const board = readBoard(root);
    const node = nodeId === null ? null : board.nodes.find((n) => n.id === nodeId);
    if (node === undefined) throw new BoardError(`no node with id ${nodeId}`, 2);
    const pin = cleanPin(opts.pin, node);
    let page: string | undefined;
    if (!node) {
      if (typeof opts.page !== "string" || !board.pages.some((p) => p.id === opts.page)) throw new BoardError(`no page with id ${String(opts.page)}`, 2);
      if (!pin) throw new BoardError("a comment on the canvas needs a pin (x, y)", 1);
      page = opts.page;
    }
    let id: string;
    do id = "c_" + crypto.randomBytes(3).toString("hex");
    while (data.comments.some((c) => c.id === id));
    const targetProvider = cleanTargetProvider(opts.targetProvider, body);
    const at = new Date().toISOString();
    const c: Comment = {
      id,
      ...(node ? { nodeId: node.id } : { page }),
      ...(pin ? { pin } : {}),
      text: body,
      by,
      at,
      status: "open",
      replies: [],
      // Sent at once: a batch of one, as "Send N comments" would make it.
      ...(opts.send ? { batch: newBatch(data), sentAt: at } : opts.draft ? { draft: true } : {}),
      ...(targetProvider ? { targetProvider } : {}),
      ...(marks.length ? { marks } : {}),
      ...(marks.length && typeof opts.markTime === "number" && Number.isFinite(opts.markTime) && opts.markTime > 0
        ? { markTime: Math.round(Math.min(opts.markTime, 86400) * 1000) / 1000 }
        : {}),
      ...((marks.length || pin?.in === "page") && scroll ? { markScroll: scroll } : {}),
    };
    // The prototype's state on a page (its address, the wired settings, the clicks, the DOM).
    if (node) {
      const st = cleanState(root, board, [node], opts.state, false);
      if (Object.keys(st.state).length) c.state = st.state;
      writeStateFiles(root, id, st.files);
    }
    if (opts.send) addStep(c, "sent", { by: "you", at });
    data.comments.push(c);
    return c;
  });
}

/** Task ids: "t_" + 6 hex, unique among comments and tasks. */
function newId(data: Comments, prefix: "c_" | "t_"): string {
  let id: string;
  do id = prefix + crypto.randomBytes(3).toString("hex");
  while (data.comments.some((c) => c.id === id));
  return id;
}

/**
 * A task from the task field: its page, the nodes it names (on that page; none = the whole page), the
 * words and a drawing in board px (it may cross several nodes). No pin. A draft unless `send`.
 */
async function addTask(
  root: string,
  text: unknown,
  by: string,
  opts: { draft?: boolean; send?: boolean; marks?: unknown; page?: unknown; task?: { nodes?: unknown; pictures?: unknown; files?: unknown }; state?: unknown; targetProvider?: unknown },
): Promise<Comment> {
  const marks = cleanStrokes(opts.marks, "free");
  const { pictures, files } = checkTaskFiles(root, opts.task);
  const bare = typeof text === "string" && !text.trim();
  const body = bare && marks.length ? "(see the drawing)" : bare && files.length ? `(see the file${pictures.length + files.length === 1 ? "" : "s"})` : bare && pictures.length ? `(see the picture${pictures.length === 1 ? "" : "s"})` : cleanText(text);
  const raw = opts.task?.nodes ?? [];
  if (!Array.isArray(raw) || raw.length > 200 || !raw.every((x) => typeof x === "string")) throw new BoardError("nodes must be a list of node ids", 1);
  return change(root, (data) => {
    const board = readBoard(root);
    if (typeof opts.page !== "string" || !board.pages.some((p) => p.id === opts.page)) throw new BoardError(`no page with id ${String(opts.page)}`, 2);
    const page = opts.page;
    const nodes: string[] = [];
    for (const id of raw as string[]) {
      const n = board.nodes.find((x) => x.id === id);
      if (!n) throw new BoardError(`no node with id ${id}`, 2);
      if (n.page !== page) throw new BoardError(`node ${id} is not on page ${page}`, 2);
      if (!nodes.includes(id)) nodes.push(id);
    }
    const targetProvider = cleanTargetProvider(opts.targetProvider, body);
    const at = new Date().toISOString();
    const c: Comment = {
      id: newId(data, "t_"),
      kind: "task",
      page,
      nodes,
      text: body,
      by,
      at,
      status: "open",
      replies: [],
      ...(opts.send ? { batch: newBatch(data), sentAt: at } : { draft: true }),
      ...(targetProvider ? { targetProvider } : {}),
      ...(marks.length ? { marks } : {}),
      ...(pictures.length ? { pictures } : {}),
      ...(files.length ? { files } : {}),
    };
    giveTaskFiles(root, c.id, [...pictures, ...files]);
    // The state of the pages the canvas sent (its nodes and the ones its strokes touch): pages of this page only.
    const sent = opts.state && typeof opts.state === "object" ? Object.keys(opts.state as object) : [];
    const st = cleanState(root, board, board.nodes.filter((n) => n.page === page && (nodes.includes(n.id) || sent.includes(n.id))), opts.state, true);
    if (Object.keys(st.state).length) c.state = st.state;
    writeStateFiles(root, c.id, st.files);
    if (opts.send) addStep(c, "sent", { by: "you", at });
    data.comments.push(c);
    return c;
  });
}

/**
 * "Send N comments": every draft that matches (all, one page's nodes, or the given nodes)
 * gets one batch id. Returns the batch (null when nothing was waiting).
 */
export async function sendDrafts(
  root: string,
  scope: { page?: string; nodeIds?: string[] } = {},
): Promise<{ batch: string | null; comments: Comment[] }> {
  return change(root, (data) => {
    const pageOf = new Map(readBoard(root).nodes.map((n) => [n.id, n.page]));
    const pick = (c: Comment) =>
      c.draft === true &&
      (scope.nodeIds ? commentNodes(c).some((id) => scope.nodeIds!.includes(id)) : scope.page === undefined || commentPage(c, pageOf) === scope.page);
    const list = data.comments.filter(pick);
    if (!list.length) return { batch: null, comments: [] };
    const batch = newBatch(data);
    const at = new Date().toISOString();
    for (const c of list) {
      delete c.draft;
      c.status = "open"; // a reply of an older freym may have closed it in the queue
      c.batch = batch;
      c.sentAt = at;
      addStep(c, "sent", { by: "you", at });
    }
    return { batch, comments: list };
  });
}

/**
 * A pin dragged to another place: all comments of that pin go to the new node or canvas point. The pin is checked for
 * its new target as at add. `marks`: a comment's drawing in the new target's space (the canvas
 * moves a drawing with the pin when the pin leaves its node or the canvas); a drawing that is not
 * given stays as it was, which only fits when the target did not change. `markScroll`: the new
 * page's scroll (the view the drawing and the pin are in).
 */
export async function moveComments(
  root: string,
  ids: unknown,
  nodeId: string | null,
  opts: { page?: unknown; pin?: unknown; marks?: unknown; markScroll?: unknown } = {},
): Promise<Comment[]> {
  if (!Array.isArray(ids) || !ids.length || ids.length > 200 || !ids.every((x) => typeof x === "string")) throw new BoardError("ids must be a list of comment ids", 1);
  const scroll = cleanScroll(opts.markScroll);
  const drawings = opts.marks && typeof opts.marks === "object" ? (opts.marks as Record<string, unknown>) : {};
  return change(root, (data) => {
    const board = readBoard(root);
    const node = nodeId === null ? null : board.nodes.find((n) => n.id === nodeId);
    if (node === undefined) throw new BoardError(`no node with id ${nodeId}`, 2);
    const pin = cleanPin(opts.pin, node);
    if (!pin) throw new BoardError("a move needs a pin (x, y)", 1);
    if (!node && (typeof opts.page !== "string" || !board.pages.some((p) => p.id === opts.page))) throw new BoardError(`no page with id ${String(opts.page)}`, 2);
    const list = (ids as string[]).map((id) => find(data, id));
    const task = list.find((c) => c.kind === "task");
    if (task) throw new BoardError(`${task.id} is a task: it has no pin to move`, 1);
    for (const c of list) {
      const same = node ? c.nodeId === node.id : !c.nodeId && c.page === opts.page;
      const given = Object.hasOwn(drawings, c.id);
      if (!same && c.marks?.length && !given) throw new BoardError(`the drawing of ${c.id} must come with it to the new place`, 1);
      const marks = given ? cleanStrokes(drawings[c.id], node ? "near" : "free") : c.marks;
      // The scroll is of the drawing's view: kept for a drawing that stays, else the new page's.
      const keepScroll = !given && Boolean(c.marks?.length) ? c.markScroll : undefined;
      for (const k of ["nodeId", "page", "marks", "markScroll"] as const) delete c[k];
      if (!same) delete c.markTime; // a video's frame belongs to that video
      if (!same) delete c.state; // the state was of the old page
      Object.assign(c, node ? { nodeId: node.id } : { page: opts.page as string }, { pin });
      if (marks?.length) c.marks = marks;
      const view = keepScroll ?? (node && isPageNode(node) ? scroll : undefined);
      if (view) c.markScroll = view;
    }
    return list.map((c) => structuredClone(c));
  });
}

/** A draft can be taken back; a sent comment cannot. */
export async function removeDraft(root: string, id: string): Promise<Comment> {
  return change(root, (data) => {
    const c = find(data, id);
    if (!c.draft) throw new BoardError("only a comment that is not sent yet can be removed", 1);
    data.comments = data.comments.filter((x) => x !== c);
    return c;
  });
}

/**
 * A note from an agent on a node (the art-director ★ pick and its reason, a question,
 * a "fixed myself" line). It is born closed, so `comments --watch` never echoes it.
 */
export async function addNote(root: string, nodeId: string, text: unknown, by = "agent"): Promise<Comment> {
  const body = cleanText(text);
  const author = by.trim() || "agent";
  return change(root, (data) => {
    if (!readBoard(root).nodes.some((n) => n.id === nodeId)) throw new BoardError(`no node with id ${nodeId}`, 2);
    let id: string;
    do id = "c_" + crypto.randomBytes(3).toString("hex");
    while (data.comments.some((c) => c.id === id));
    const c: Comment = { id, nodeId, text: body, by: author, at: new Date().toISOString(), status: "done", replies: [] };
    data.comments.push(c);
    return c;
  });
}

/**
 * The reply's last sentence is a question. Web addresses, closing quotes and brackets and one bracketed tail at the end
 * do not count: «Какой оставить? (проверил на 1440 и 390) http://…» ends with a question.
 */
export function endsWithQuestion(text: string): boolean {
  let t = text.trim();
  for (let i = 0; i < 8; i++) {
    const next = t
      .replace(/\s*\S+:\/\/\S+$/u, "")
      .replace(/\s*\([^()]*\)$/u, "")
      .replace(/[\s"'»”“)\]*_`]+$/u, "")
      .trim();
    if (next === t) break;
    t = next;
  }
  return /[?？]$/u.test(t);
}

/**
 * Adds a reply. By default the reply also closes the comment; `keepOpen` = a question back: the
 * comment is open and waits for the user in the canvas's «Waits for you».
 * An agent's reply to the user's comment that answered an earlier question back (src/working.ts
 * `answers`: sent after it, on its node or at its canvas point) also closes that question: the talk
 * goes on in the new comment.
 */
export async function replyComment(root: string, id: string, text: unknown, opts: { by?: string; keepOpen?: boolean } = {}): Promise<Comment> {
  const body = cleanText(text);
  return change(root, (data) => {
    const c = find(data, id);
    // It closed the comment, and Send then sent a closed one that no watch prints.
    if (c.draft) throw new BoardError(`comment ${id} is not sent yet: it waits in the user's queue. Reply when the watch prints it`, 1);
    const by = opts.by?.trim() || "agent";
    const at = new Date().toISOString();
    const agent = by !== "you" && !by.startsWith("you ");
    const answered = agent ? data.comments.filter((q) => answers(c, q)) : [];
    c.replies.push({ text: body, by, at });
    // The one who answers: the holder, else the session that runs the watch.
    if (by !== "you") addStep(c, opts.keepOpen ? "asked" : "replied", { text: body, by: isAgentRuntime(by) ? (c.agent ?? "lead") : by, at });
    // A user's own word never opens a closed comment again: only an agent's question does.
    c.status = !opts.keepOpen ? "done" : agent ? "open" : c.status;
    for (const q of answered) q.status = "done";
    return c;
  });
}

/**
 * The user answers an agent's question back (or adds a follow-up) in the same thread: appends a
 * `by: "you"` reply, clears the previous hold and work, and stamps a fresh batch + sentAt + reopenedAt, so
 * `freym watch` delivers it as fresh work and the canvas takes it out of «Waits for you» at once.
 */
export async function answerComment(root: string, id: string, text: unknown): Promise<Comment> {
  const body = cleanText(text);
  return change(root, (data) => {
    const c = find(data, id);
    if (c.draft) throw new BoardError("cannot answer an unsent draft", 1);
    if (isAgentNote(c)) throw new BoardError("cannot answer an agent note", 1);
    const at = new Date().toISOString();
    c.replies.push({ text: body, by: "you", at });
    c.status = "open";
    c.batch = newBatch(data);
    c.sentAt = at;
    c.reopenedAt = at;
    delete c.pickedAt;
    delete c.acceptedAt;
    delete c.work;
    delete c.agent;
    delete c.lead;
    addStep(c, "sent", { by: "you", text: body, at });
    return c;
  });
}

export function setCommentStatus(root: string, id: string, status: "open" | "done"): Promise<Comment> {
  return change(root, (data) => {
    const c = find(data, id);
    // Reopened: the agent has to get it again, so it is "waiting" until then.
    if (status === "open" && c.status === "done") {
      delete c.pickedAt;
      delete c.acceptedAt;
      delete c.work;
      delete c.agent;
      delete c.lead;
      c.reopenedAt = new Date().toISOString();
      // Sent again: the steps go on (the earlier ones say what happened before).
      addStep(c, "sent", { by: "you", at: c.reopenedAt });
    }
    c.status = status;
    return c;
  });
}

/** A short line from the agent on a comment it works on: the canvas shows it (and "working"). */
export async function workComment(
  root: string,
  id: string,
  text: unknown,
  owner: Comment["lead"] = {},
  progress?: WorkProgress,
): Promise<Comment> {
  if (typeof text !== "string" || !text.trim()) throw new BoardError("the progress text is empty", 1);
  const line = text.trim().replace(/\s+/g, " ");
  if (line.length > MAX_WORK) throw new BoardError(`the progress text is longer than ${MAX_WORK} characters`, 1);
  return change(root, (data) => {
    const c = find(data, id);
    if (c.status !== "open" || !isSent(c)) throw new BoardError(`comment ${id} is not open and sent: progress is for a comment you work on`, 1);
    // A resumed agent must first transfer the old assignment under the same lock as other holds.
    // Otherwise its new progress would still belong to a dead process in the canvas.
    const ownerPid = c.lead?.pid;
    if (ownerPid && !alive(ownerPid))
      throw new BoardError(`comment ${id}'s owner has exited; run freym hold ${id} --as NAME before sending progress`, 7);
    const at = new Date().toISOString();
    if (!c.agent) {
      c.agent = "lead";
      if (owner.session || owner.pid) c.lead = owner;
      else delete c.lead;
    }
    const prev = c.work;
    const nextPct = progress?.pct ?? (progress ? undefined : prev?.pct);
    const nextDone = progress?.done ?? (progress ? undefined : prev?.done);
    const nextTotal = progress?.total ?? (progress ? undefined : prev?.total);
    const nextSteps = progress?.steps ?? (progress ? undefined : prev?.steps);
    c.work = {
      text: line,
      at,
      ...(nextPct !== undefined ? { pct: nextPct } : {}),
      ...(nextDone !== undefined ? { done: nextDone } : {}),
      ...(nextTotal !== undefined ? { total: nextTotal } : {}),
      ...(nextSteps?.length ? { steps: nextSteps } : {}),
    };
    c.acceptedAt ??= at;
    c.pickedAt = c.acceptedAt;
    addStep(c, "progress", { text: line, ...(c.agent ? { by: c.agent } : {}), at });
    return c;
  });
}
