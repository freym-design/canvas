// The Edit tool (E) talks to a live page through the frame script (src/server.ts, EDIT_SCRIPT):
// which stamped block is under a point, its box, DOM chain/children/siblings, a preview while
// dragging or resizing, and the style the file holds after a write. All boxes are view px of that
// page (1 frame px = 1 board px).
import { frameOf, nodeOfWindow, onFrameMessage, postFrame } from "../frameScroll";
import { editWords, type BlockFrom, type EditDone } from "../api";

export type Box = { x: number; y: number; w: number; h: number };
export type ChainItem = { at: number; tag: string; label: string };
/** A block of a live page, as the frame script reads it. */
export type ElInfo = {
  at: number;
  tag: string;
  label: string;
  box: Box;
  /** The element's own `style` attribute (what hand edits change). */
  style: string | null;
  /** Computed values (kebab-case names). */
  cs: Record<string, string>;
  /** Stamped blocks from the top of the page down to this one (itself last). */
  chain: ChainItem[];
  /** Selectable direct children (piercing display:contents). */
  kids: ChainItem[];
  /** Previous and next selectable siblings in the same parent. */
  prev: number | null;
  next: number | null;
  text: boolean;
  words: string;
  child: number | null;
  parent: { at: number | null; box: Box; display: string; dir: string } | null;
  /** The pin-style path: picks the element again after the page reloads. */
  sel: string;
  /** Its layout size (offsetWidth / offsetHeight; null: not an HTML element): a paste keeps it. */
  ow?: number | null;
  oh?: number | null;
  /** A picture's address (img), for the copy carried over the canvas. */
  pic?: string | null;
  /** True when the pointer landed on a JS-generated element inside this stamped container. */
  unstamped?: boolean;
};
export type Hit = { fid: string; sha: string; stamped: boolean; el: ElInfo | null; unstamped?: boolean };
export type Boxes = { fid: string; sel: Box | null; hover: Box | null; hoverLabel: string | null; parent: Box | null; sibs: Box[] };
export type ResizePin = {
  x?: ["l" | "r", number];
  y?: ["t" | "b", number];
  tx: number;
  ty: number;
  hadInline: boolean;
};

const asks = new Map<string, (d: Record<string, unknown> | null) => void>();
const boxes = new Map<string, { w: Window; b: Boxes }>();
const fids = new Map<string, { w: Window; fid: string }>();
const listeners = new Set<() => void>();
const readyListeners = new Set<(nodeId: string, fid: string) => void>();
let queued = 0;
const changed = () => {
  queued ||= requestAnimationFrame(() => {
    queued = 0;
    for (const f of listeners) f();
  });
};

const isBox = (v: unknown): v is Box =>
  Boolean(v) && typeof v === "object" && ["x", "y", "w", "h"].every((k) => Number.isFinite((v as Record<string, unknown>)[k]));

let stop: (() => void) | null = null;
function listen() {
  stop ??= onFrameMessage((raw, w) => {
    const d = raw as Record<string, unknown> | null;
    if (!d || typeof d !== "object") return;
    const id = nodeOfWindow(w);
    if (id && typeof d.fid === "string") {
      const prev = fids.get(id);
      const isNew = !prev || prev.w !== w || prev.fid !== d.fid;
      fids.set(id, { w, fid: d.fid });
      if (isNew || d.freym === "edit-ready") {
        lostTyping();
        for (const f of [...readyListeners]) f(id, d.fid);
      }
    }
    if (d.freym === "edit" && typeof d.rid === "string") {
      const done = asks.get(d.rid);
      asks.delete(d.rid);
      done?.(d);
    }
    if (d.freym === "edit-text-done") typingDone(w, d);
    if (d.freym === "boxes" && id) {
      boxes.set(id, {
        w,
        b: {
          fid: typeof d.fid === "string" ? d.fid : "",
          sel: isBox(d.sel) ? d.sel : null,
          hover: isBox(d.hover) ? d.hover : null,
          hoverLabel: typeof d.hoverLabel === "string" ? d.hoverLabel : null,
          parent: isBox(d.parent) ? d.parent : null,
          sibs: Array.isArray(d.sibs) ? d.sibs.filter(isBox) : [],
        },
      });
      changed();
    }
  });
}

function ask(nodeId: string, m: Record<string, unknown>, ms = 600): Promise<Record<string, unknown> | null> {
  listen();
  const w = frameOf(nodeId)?.contentWindow;
  if (!w) return Promise.resolve(null);
  const rid = Math.random().toString(36).slice(2);
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      asks.delete(rid);
      resolve(null);
    }, ms);
    asks.set(rid, (d) => {
      clearTimeout(t);
      resolve(d);
    });
    postFrame(nodeId, { ...m, rid });
  });
}

const toHit = (d: Record<string, unknown> | null): Hit | null =>
  d && typeof d.sha === "string"
    ? {
        fid: typeof d.fid === "string" ? d.fid : "",
        sha: d.sha,
        stamped: d.stamped === true,
        el: (d.el as ElInfo | null) ?? null,
        unstamped: d.unstamped === true,
      }
    : null;

/** The current frame load id (changes on BOTH React remounts AND location.reload()). */
export function frameFid(nodeId: string): string | null {
  const e = fids.get(nodeId);
  return e && frameOf(nodeId)?.contentWindow === e.w ? e.fid : null;
}
export function onFrameReady(f: (nodeId: string, fid: string) => void): () => void {
  listen();
  readyListeners.add(f);
  return () => readyListeners.delete(f);
}

/** The stamped block at a point of the page's view (px from its top-left). `below` pierces that stamp. */
export const editHit = async (nodeId: string, x: number, y: number, below?: number) =>
  toHit(await ask(nodeId, { freym: "edit-hit", x, y, ...(below != null ? { below } : {}) }));
/** A block by its stamp, or (after a reload) by its path. */
export const editSelect = async (nodeId: string, at: number | null, sel?: string) =>
  toHit(await ask(nodeId, { freym: "edit-select", at, sel }));
/** The frame reports the selected block's box (and optional hovered breadcrumb/child, parent, siblings). */
export function editWatch(nodeId: string, sel: number | null, hover: number | null = null) {
  listen();
  if (sel == null && hover == null) boxes.delete(nodeId);
  postFrame(nodeId, { freym: "edit-watch", sel, hover });
}
export const editPreview = (nodeId: string, at: number, css: Record<string, string | null>, pin?: ResizePin) =>
  postFrame(nodeId, { freym: "edit-preview", at, css, ...(pin ? { pin } : {}) });
/** Apply a resize preview and read back the exact edge-pinned `translate` value before committing. */
export async function editPreviewResolve(
  nodeId: string,
  at: number,
  css: Record<string, string | null>,
  pin: ResizePin,
): Promise<string | null | undefined> {
  const d = await ask(nodeId, { freym: "edit-preview", at, css, pin });
  if (!d) return undefined;
  return typeof d.tr === "string" ? d.tr : null;
}
export const editCancel = (nodeId: string, at: number) => postFrame(nodeId, { freym: "edit-cancel", at });

/** A stamp after a write: the delta of the last run [from, delta] whose from <= it (src/handedit.ts). */
export function moveStamp(at: number, moves: [number, number][] | null): number {
  let d = 0;
  for (const [from, delta] of moves ?? []) {
    if (at >= from) d = delta;
    else break;
  }
  return at + d;
}
type Written = Pick<EditDone, "sha" | "at" | "moves" | "style" | "text" | "gone">;
/**
 * After a write or an undo: the element gets the file's style (and words), or is removed in place
 * when `gone` is true with `moves`, and the remaining stamps shift (no moves: the page reloads).
 * A typing session on that page goes on with the new sha and stamp.
 */
export function editApply(nodeId: string, r: Written) {
  postFrame(nodeId, { freym: "edit-apply", sha: r.sha, at: r.at, moves: r.moves, style: r.style, ...(r.gone ? { remove: true } : {}) });
  if (r.moves && r.text) postFrame(nodeId, { freym: "edit-text-set", at: moveStamp(r.at, r.moves), values: r.text });
  for (const t of [typing, ...saving])
    if (t && t.nodeId === nodeId) {
      t.sha = r.sha;
      t.at = moveStamp(t.at, r.moves);
    }
}

// ---- the writes of all hand edits: one at a time, each with the sha the previous one left ----
let writes: Promise<unknown> = Promise.resolve();
export function queueWrite<T>(fn: () => Promise<T>): Promise<T | undefined> {
  const run = writes.then(fn, fn);
  writes = run.catch(() => undefined);
  return run.catch(() => undefined);
}

/** Remember the last edited node across Edit mode toggles so ⌘Z keeps working on re-entry. */
let lastEditNode: string | null = null;
export const getLastEditNode = () => lastEditNode;
export function setLastEditNode(nodeId: string | null) {
  lastEditNode = nodeId;
}

// ---- typing in a block (src/frametext.ts in the frame) ----
type Typing = { nodeId: string; at: number; tag: string; sha: string; win: Window | null; fid: string | null };
let typing: Typing | null = null;
let typingSeq = 0;
/** Ended sessions whose words wait for their write (they follow the stamps too). */
const saving = new Set<Typing>();
export type TypingEvent =
  | { kind: "start" | "end"; nodeId: string }
  | { kind: "saved"; nodeId: string; r: EditDone }
  | { kind: "failed"; nodeId: string; status: number; error: string };
const typingListeners = new Set<(e: TypingEvent) => unknown>();
export function onTyping(f: (e: TypingEvent) => unknown): () => void {
  listen();
  typingListeners.add(f);
  return () => typingListeners.delete(f);
}
const emit = async (e: TypingEvent) => {
  for (const f of [...typingListeners]) await f(e);
};
const isWords = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string");
export const typingNow = () => typing;
/** Cancel an in-flight pre-check (e.g., if the user clicked away or exited Edit mode before check finished). */
export function cancelPendingTyping() {
  typingSeq++;
}

function stopTyping(t: Typing) {
  if (typing !== t) return false;
  typing = null;
  const fr = frameOf(t.nodeId);
  if (fr) fr.style.pointerEvents = "";
  void emit({ kind: "end", nodeId: t.nodeId });
  return true;
}

/**
 * Type in a block: first reads its text nodes and checks them against the file on the server so
 * JS-generated words never flash editable; then makes the block editable and gives the frame focus.
 * Null: typing; else what to tell the user.
 */
export async function startTyping(
  nodeId: string,
  el: { at: number; tag: string },
  sha: string,
  x: number,
  y: number,
  all: boolean,
): Promise<string | null> {
  listen();
  if (typing) endTyping();
  const seq = ++typingSeq;
  const fr = frameOf(nodeId);
  if (!fr?.contentWindow) return "The page is not live yet.";
  const win = fr.contentWindow;
  const fid0 = frameFid(nodeId);
  // 1. Read text nodes without altering the DOM or cutting a hole yet.
  const pre = await ask(nodeId, { freym: "edit-text-read", at: el.at }, 1500);
  if (seq !== typingSeq) return null;
  if (!pre || pre.ok !== true || !isWords(pre.old)) return "This block cannot be typed in.";
  const old = pre.old;
  if (!old.some((v) => v.trim())) return "No words in this block to type in.";
  // 2. Verify against the file BEFORE opening contentEditable.
  const c = await queueWrite(() => editWords({ node: nodeId, at: el.at, tag: el.tag, sha, old, new: old, check: true }));
  if (seq !== typingSeq) return null;
  if (!c) return "Cannot type here: could not check the file.";
  if (!c.ok) {
    return c.status === 409
      ? "These words cannot be typed here: a script on the page made them, or the page changed."
      : `Cannot type here: ${c.error}`;
  }
  // Confirm the frame did not reload while we checked.
  const curFr = frameOf(nodeId);
  const fidNow = frameFid(nodeId);
  if (!curFr?.contentWindow || curFr.contentWindow !== win || (fid0 && fidNow && fid0 !== fidNow)) {
    return "The page reloaded: try again.";
  }
  // 3. Now open the hole and enter contentEditable.
  const t: Typing = { nodeId, at: el.at, tag: el.tag, sha, win, fid: fidNow };
  typing = t;
  curFr.style.pointerEvents = "auto";
  curFr.focus();
  void emit({ kind: "start", nodeId });
  const d = await ask(nodeId, { freym: "edit-text", at: el.at, x, y, all }, 1500);
  if (typing !== t) return null;
  if (!d || d.ok !== true || !isWords(d.old)) {
    stopTyping(t);
    return "This block cannot be typed in.";
  }
  return null;
}
/** End the typing (Enter in the page does it too): the words are saved. */
export function endTyping(save = true) {
  typingSeq++;
  const t = typing;
  if (!t) return;
  const curFr = frameOf(t.nodeId);
  const curFid = frameFid(t.nodeId);
  if (curFr?.contentWindow !== t.win || (t.fid && curFid && curFid !== t.fid)) return void lostTyping();
  postFrame(t.nodeId, { freym: "edit-text-end", save });
}
/** The page reloaded or went away while typing (an agent wrote its file, or location.reload): the words are gone. */
export function lostTyping() {
  const t = typing;
  if (!t) return;
  const curWin = frameOf(t.nodeId)?.contentWindow ?? null;
  const curFid = frameFid(t.nodeId);
  if (curWin === t.win && (!t.fid || !curFid || curFid === t.fid)) return;
  if (stopTyping(t)) void emit({ kind: "failed", nodeId: t.nodeId, status: 409, error: "the page reloaded while you typed" });
}

function typingDone(w: Window, d: Record<string, unknown>) {
  const t = typing;
  if (!t || w !== t.win) return;
  stopTyping(t);
  if (d.changed !== true || !isWords(d.old) || !isWords(d.new) || d.old.length !== d.new.length) return;
  const old = d.old;
  const next = d.new;
  saving.add(t);
  void queueWrite(async () => {
    const before = t.sha;
    const r = await editWords({ node: t.nodeId, at: t.at, tag: t.tag, sha: t.sha, old, new: next });
    saving.delete(t);
    if (r.ok && !r.nothing) followClip(t.nodeId, before, r);
    if (!r.ok) {
      postFrame(t.nodeId, { freym: "edit-text-set", at: t.at, values: old });
      return emit({ kind: "failed", nodeId: t.nodeId, status: r.status, error: r.error });
    }
    if (r.nothing) return;
    lastEditNode = t.nodeId;
    rememberOwnWrite(r.sha, t.nodeId);
    editApply(t.nodeId, r);
    await emit({ kind: "saved", nodeId: t.nodeId, r });
  });
}

/** The last boxes a node's frame reported (only while that frame is the one on the canvas). */
export function frameBoxes(nodeId: string): Boxes | undefined {
  const e = boxes.get(nodeId);
  return e && frameOf(nodeId)?.contentWindow === e.w ? e.b : undefined;
}
export function onBoxes(f: () => void): () => void {
  listen();
  listeners.add(f);
  return () => listeners.delete(f);
}

// The shas of our own writes and the node that made each: the file event of such a write does not reload
// that node (its frame already shows it); other nodes of the same file do. Search from the newest entry so undo/redo across clones matches the latest writer.
const own: { sha: string; node: string }[] = [];
export function rememberOwnWrite(sha: string, node: string) {
  own.push({ sha, node });
  if (own.length > 20) own.shift();
}
/** The node whose hand edit wrote this sha most recently, or null when the write is not this tab's. */
export function ownWriter(sha: string | undefined): string | null {
  if (!sha) return null;
  for (let i = own.length - 1; i >= 0; i--) if (own[i].sha === sha) return own[i].node;
  return null;
}

// ---- a block copied (⌘C, or dragged out of its page) and its preview in another page (src/frameplace.ts) ----

/** A copied block: its page's element and how big it is there. `text`: what the system clipboard holds. */
export type BlockClip = BlockFrom & { project: string; w: number | null; h: number | null; label: string; text: string; pic: string | null };
export const BLOCK_CLIP = "application/x-freym-block";
let blockClip: BlockClip | null = null;
export const lastBlockClip = () => blockClip;
export function setBlockClip(c: BlockClip | null) {
  blockClip = c;
}
/**
 * A write to a page the clip was copied from (a move, a paste in the same page): the clip follows
 * it (its stamp moves, its sha is the new one), so ⌘V works again; only when the clip had the sha
 * the write started from.
 */
export function followClip(nodeId: string, before: string, r: Pick<EditDone, "sha" | "moves" | "gone">) {
  const c = blockClip;
  if (!c || c.node !== nodeId || c.sha !== before) return;
  if (!r.moves) {
    if (r.gone) blockClip = null;
    return;
  }
  if (r.gone) {
    for (const [to, delta] of r.moves) {
      if (delta < 0 && c.at >= to + delta && c.at < to) {
        blockClip = null;
        return;
      }
    }
  }
  blockClip = { ...c, at: moveStamp(c.at, r.moves), sha: r.sha };
}

export type Trial = { into: { at: number | null; tag: string }; box: Box; el: Box; css: Record<string, string> };
/**
 * The copy shown in a page at a point of its view (px from its top-left): `grab` = where the pointer
 * holds the block (px from its top-left), null = its middle under the pointer. The same key moves the
 * same copy. Null: no answer; `error`: the page said why not.
 */
export async function editTrial(
  nodeId: string,
  key: string,
  html: string,
  x: number,
  y: number,
  grab: { x: number; y: number } | null,
  size: { w: number | null; h: number | null },
): Promise<Trial | { error: string } | null> {
  const d = await ask(nodeId, { freym: "edit-trial", key, html, x, y, gx: grab?.x ?? 0, gy: grab?.y ?? 0, center: !grab, ow: size.w, oh: size.h }, 1500);
  if (!d) return null;
  if (d.ok !== true) return { error: typeof d.error === "string" ? d.error : "the page did not take it" };
  return d as unknown as Trial;
}
/** The copy is written (`stamps`, `style` from the server: it becomes a block of the page) or not (it goes away). */
export function editTrialEnd(nodeId: string, key: string, done?: { stamps: number[]; style: string | null }) {
  postFrame(nodeId, { freym: "edit-trial-end", key, ...(done ?? {}) });
}

// ---- CSS values ----

/**
 * `translate` as the computed style gives it ("none", "12px", "12px -4px", "-50% -50%") → px.
 * Percentage values resolve against the element's own layout box (ow / oh) so dragging never teleports.
 */
export function readTranslate(v: string | undefined, ow?: number | null, oh?: number | null): { x: number; y: number } {
  if (!v || v === "none") return { x: 0, y: 0 };
  const [a, b] = v.trim().split(/\s+/);
  const one = (s: string | undefined, ref: number) => {
    if (!s) return 0;
    if (s.endsWith("px")) return parseFloat(s) || 0;
    if (s.endsWith("%")) return ((parseFloat(s) || 0) / 100) * ref;
    return 0;
  };
  return { x: one(a, ow ?? 0), y: one(b, oh ?? 0) };
}
export const hasInlineProp = (style: string | null, prop: string) =>
  new RegExp(`(?:^|;)\\s*${prop}\\s*:`, "i").test(style ?? "");
const r1 = (n: number) => Math.round(n * 10) / 10;
export const px = (n: number) => `${r1(n)}px`;
export const translateValue = (x: number, y: number) => `${px(x)} ${px(y)}`;
