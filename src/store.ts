// The board file is the single source of truth. The CLI and the server both
// change it only through apply(): lock → read → one op → write tmp → rename.
//
// Version 2 adds pages (as in Figma), text nodes and placeholders. A version 1
// file still reads: all its nodes are on the page "main". A read never writes; the first op
// on a v1 file keeps a copy of it in .board/board.v1.bak.json and then writes v2.
// Sections (named regions) were removed: the canvas is free flow, and a title
// names a group. A file that still has "sections" or a node "section" reads without them.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { isPageLike, nextSlot, sizeSource, slotBeside, slotNear, slotUnder, wrapLines, footOf, GAP, MAX_ROW_W, type Push, type Slot } from "./layout.js";
import { parseMarkdown, plainLine, type Block, type Inline } from "./markdown.js";
import { checkSrc } from "./paths.js";
import { BoardError } from "./errors.js";
import { recordOwned } from "./owned.js";
import { cleanStrokes, sketchSvg, strokesBox, type Stroke } from "./strokes.js";
import { alive } from "./processes.js";
import { applyTopOrderToLists, defaultTopOrder, folderKey, normalizePageOrder, pageKey } from "./page-tree.js";

export { BoardError };

/**
 * A page of the board. An archived page leaves
 * the canvas's page list for a folded "Archived" group at its end; it still opens (links, shares,
 * comments) and takes nodes.
 */
export type PageFolder = { id: string; name: string };
export type Page = { id: string; title: string; archived?: true; folder?: string };

/** The first page that is not archived: where a new node goes when nothing else says. */
export const firstActive = (board: Board): Page => board.pages.find((p) => !p.archived) ?? board.pages[0];

export type TextStyle = "title" | "note";

/** Title sizes: each step doubles the font. No size = "m". */
export const TEXT_SIZES = ["s", "m", "l", "xl", "xxl"] as const;
export type TextSize = (typeof TEXT_SIZES)[number];
export const TITLE_PX: Record<TextSize, number> = { s: 32, m: 64, l: 128, xl: 256, xxl: 512 };

export type BoardNode = {
  id: string;
  page: string;
  /**
   * "text" = a title or a note on the canvas (no file). "sketch" = pen strokes drawn on the
   * empty canvas; its picture is .board/sketches/<id>.svg (made by the server from numbers).
   * "settings" = a settings node (src/settings.ts): controls for the params one HTML page
   * declares; an edge (board.edges) wires it to that page. Absent = a file, a URL or a placeholder.
   */
  kind?: "text" | "sketch" | "settings";
  /** A settings node: the values on its controls that are not saved into the page yet (name → value). */
  values?: Record<string, number | string | boolean>;
  /**
   * A settings clone: the page's
   * settings this node shows (name → value, every param the page declared at the clone's time). It shows the SAME
   * file as the page it was cloned from, with these values over the file's defaults: in its frame (the canvas posts
   * them), its picture, a comment's pictures and a copy. A wired settings node's values go over them.
   */
  preset?: Record<string, number | string | boolean>;
  /** Project-relative path, absolute path (a file outside the project), or http(s) URL. None for text and placeholders. */
  src?: string;
  /** For an absolute src only: the folder the page may load from (default: the file's folder). */
  root?: string;
  title: string;
  /** Free-form facts about the node: parent, source, site … */
  meta?: Record<string, unknown>;
  /** A title: plain text. A note: Markdown (src/markdown.ts), drawn by the canvas. */
  text?: string;
  style?: TextStyle;
  /**
   * A short line under a node (a file, an image, a video, a placeholder): what it is, a ratio, a
   * size. Inline Markdown only (bold, code, pills). It moves with the node; the layout keeps room.
   */
  caption?: string;
  /** Titles only. The canvas sizes a title to its text; w/h hold an estimate (for placement and `list`). */
  size?: TextSize;
  /** A placeholder: a result that is not there yet ("pending") or that did not come ("failed"). */
  state?: "pending" | "failed";
  brief?: string;
  agent?: string;
  error?: string;
  x: number;
  y: number;
  w: number;
  h: number;
  createdAt: string;
  /**
   * When the agent's result came: an add with a file or URL, or a placeholder that got its
   * file. The canvas marks such a node "new" for a viewer until they click it. A file the
   * user added on the canvas (an upload) has none.
   */
  readyAt?: string;
  /**
   * When the node last moved or changed size. A move made online lands only when it is newer: the last move wins.
   */
  movedAt?: string;
};

export type CoverEntry = { id: string; at: string };
export const MAX_COVER = 3;
/**
 * A wire between two nodes of one page: source = the settings node,
 * target = an HTML node it changes. A settings node may have several, a page has one settings node.
 * Written only by apply(); a removed node takes its edges.
 */
export type Edge = { id: string; source: string; target: string; page: string };

export type Board = { version: 2; pages: Page[]; folders?: PageFolder[]; pageOrder?: string[]; nodes: BoardNode[]; cover?: CoverEntry[]; edges?: Edge[] };

/**
 * The edges whose two nodes are still on the board, on the same page (an older freym's rm leaves some).
 * An edge's page is its nodes' page: an older freym's move to another page left the old one in the file.
 */
export function readEdges(board: Board): Edge[] {
  const page = new Map(board.nodes.map((n) => [n.id, n.page]));
  return (board.edges ?? [])
    .filter((e) => page.has(e.source) && page.get(e.source) === page.get(e.target))
    .map((e) => (e.page === page.get(e.source) ? e : { ...e, page: page.get(e.source)! }));
}
/**
 * What a wire says; its two nodes decide it, so the file holds no more than the wire.
 *   settings  a settings node → the page it changes;
 */
export type EdgeKind = "settings";
export const edgeKind = (source: Pick<BoardNode, "kind"> | undefined, _target?: Pick<BoardNode, "kind">): EdgeKind | null => (source?.kind === "settings" ? "settings" : null);
/** The board's wires of one kind. */
export function edgesOf(board: Board, kind: EdgeKind): Edge[] {
  const byId = new Map(board.nodes.map((n) => [n.id, n]));
  return readEdges(board).filter((e) => edgeKind(byId.get(e.source), byId.get(e.target)) === kind);
}
/**
 * The nodes that go along when this one goes to another page. A settings node and its pages, the settings node first.
 */
function partnersOf(board: Board, node: BoardNode): BoardNode[] {
  const find = (ids: Iterable<string>) => [...ids].filter((id) => id !== node.id).flatMap((id) => board.nodes.find((n) => n.id === id) ?? []);
  const set = edgesOf(board, "settings");
  const group = (id: string) => {
    const settings = set.find((e) => e.source === id || e.target === id)?.source;
    return settings ? [settings, ...set.filter((e) => e.source === settings).map((e) => e.target)] : [];
  };
  return find(group(node.id));
}
/** In a row on another page: a settings node before its pages. */
const goesFirst = (p: BoardNode, _n: BoardNode) => p.kind === "settings";
/** The settings node wired to this HTML node. */
export const settingsOf = (board: Board, target: string) => edgesOf(board, "settings").find((e) => e.target === target)?.source;

/** The cover entries whose node is still on the board, newest last (an older freym may have left one). */
export function readCover(board: Board): CoverEntry[] {
  const live = new Set(board.nodes.map((n) => n.id));
  return (board.cover ?? []).filter((c) => live.has(c.id));
}

/** A node with a file or URL (not a text node, not a placeholder that waits for its file). */
export type FileNode = BoardNode & { src: string };
export const hasSrc = (n: BoardNode): n is FileNode => typeof n.src === "string" && n.src.length > 0;

type Geo = { x?: number; y?: number; w?: number; h?: number };
type Meta = Record<string, unknown>;
export type Op =
  | ({
      op: "add";
      src?: string;
      root?: string;
      title?: string;
      meta?: Meta;
      page?: string;
      kind?: "text" | "sketch" | "settings";
      /** kind "settings": the HTML node it changes (the op adds the edge too). */
      target?: string | string[];
      /** kind "sketch": strokes in node pixels (see src/strokes.ts). */
      strokes?: unknown;
      text?: string;
      style?: TextStyle;
      size?: TextSize;
      caption?: string;
      state?: "pending";
      brief?: string;
      agent?: string;
      /** Made from this node: without x/y, place it in a row under that node (and on its page). */
      near?: string;
      /**
       * A new row right under the row of this node (and on its page): what lies under it moves down.
       * A new round of options inside a card. Not with x/y or near.
       */
      under?: string;
      /** The user's own file (an upload from the canvas): no readyAt, so it is not "new". */
      own?: boolean;
      /** Initial settings of a page. */
      preset?: Record<string, unknown>;
    } & Geo)
  | ({
      op: "set";
      id: string;
      src?: string;
      root?: string;
      title?: string;
      meta?: Meta;
      page?: string;
      text?: string;
      style?: TextStyle;
      size?: TextSize;
      /** "" removes it. */
      caption?: string;
      /** null = no longer a placeholder (it needs a src then) */
      state?: "pending" | "failed" | null;
      brief?: string;
      agent?: string;
      error?: string;
      /** A settings node's unsaved values ({} or null clears them). */
      values?: Record<string, unknown> | null;
      /** A page's own settings (a settings clone; {} or null removes them). */
      preset?: Record<string, unknown> | null;
    } & Geo)
  | { op: "rm"; id: string }
  /**
   * ⌘Z on the canvas: a removed node comes back
   * from .board/trash/ as it was: the same id (its comments find it again), the same place in
   * the list, a sketch with its picture. Only an id: the record is the board's own, never the canvas's.
   */
  | { op: "restore"; id: string }
  | { op: "page-add"; title: string; id?: string; folder?: string }
  | { op: "page-set"; id: string; title?: string; index?: number; topIndex?: number; archived?: boolean; folder?: string | null }
  /** nodes: true = remove the page's nodes with it (their files stay on disk). */
  | { op: "page-rm"; id: string; nodes?: boolean }
  | { op: "folder-add"; name: string; id?: string }
  | { op: "folder-set"; id: string; name?: string; index?: number; pageIndex?: number; topIndex?: number }
  /** Removes the folder only; its pages move back to project root. */
  | { op: "folder-rm"; id: string }
  /**
   * ⌘C/⌘V on the canvas: new nodes made from existing ones, on `page` (default: each one's own page).
   * A node with a local file gets its own copy of the file next to it (page-2.html), so a
   * comment on one never changes the other; a URL stays the same URL. Comments stay with the
   * original. A placeholder (it waits for an agent's file) and a node removed since are skipped.
   */
  /**
   * `same`: the copy shows the same file (no new file) at the item's w × h: one page at another width. An item's
   * `preset`, `title` and `caption` (a settings clone, src/settingssave.ts) are the copy's own, in the same write.
   */
  | {
      op: "copy";
      items: { id: string; x?: number; y?: number; w?: number; h?: number; preset?: Record<string, unknown>; title?: string; caption?: string }[];
      page?: string;
      same?: boolean;
    }
  /**
   * `freym move <ids…> --under <id>`:
   * these nodes, in this order, become one new row right under the row of `under` (on its page),
   * in lines of at most MAX_ROW_W; what lies under that row moves down to make room. Sizes stay. The CLI only.
   */
  | { op: "move"; ids: string[]; under: string }
  /**
   * Move 1–MAX_COPY nodes (plus the nodes wired to them) to another page, auto-placed via
   * nextSlot while preserving relative positions for clusters within MAX_ROW_W.
   */
  | { op: "move-page"; ids: string[]; page: string }
  /** The node's picture on the project's cover (the canvas's «…», `freym cover add`); a 4th drops the oldest. */
  | { op: "cover-add"; id: string }
  | { op: "cover-rm"; id: string }
  /** The wire of a settings node. `target`: one page, or several in one write (all or none). */
  | { op: "edge-add"; source: string; target: string | string[] }
  | { op: "edge-rm"; id: string };

export type Applied = {
  board: Board;
  node?: BoardNode;
  page?: Page;
  folder?: PageFolder;
  sketch?: Stroke[];
  nodes?: BoardNode[];
  /** The nodes that moved down to make room for a new row (`--under`, `move`, a round inside a card). */
  pushed?: { page: string; dy: number; at: number; ids: string[] };
  /** The cover after a cover op, newest last; `dropped` = the oldest that left for a 4th. */
  cover?: CoverEntry[];
  dropped?: string[];
  edge?: Edge;
  /** `copy`: wires created for copied settings nodes and their copied target pages. */
  edges?: Edge[];
  /** `set --page`: the node wired to it (its settings node, or the page it changes) went to that page too. */
  partner?: BoardNode;
  /** All of them: a settings node may have several pages. */
  partners?: BoardNode[];
  /** `move-page`: before/after page & coordinates for each moved node (used by ⌘Z undo). */
  moved?: { id: string; from: { page: string; x: number; y: number }; to: { page: string; x: number; y: number } }[];
};
/** What applyTo leaves for apply() to do on disk, under the same lock, before the board is written. */
type Touched = Omit<Applied, "board"> & { files?: [string, string][]; sketches?: [string, string][] };
/** At most this many nodes in one paste. */
export const MAX_COPY = 100;
/** Source board and already-staged relative file paths (by `op.items` index) for cross-project `copy`. */
export type CopySource = { board: Board; root: string; srcByItem: Map<number, string> };

export const BOARD_DIR = ".board";
export const MIN_W = 120;
export const MIN_H = 80;
const MAIN: Page = { id: "main", title: "Main" };
/** A lock that does not say who has it here goes by its age: an older freym's (its pid alone), another machine's, a half-written one. */
const LOCK_STALE_MS = 5_000;
/**
 * A lock whose process exists stays this long. Not for ever: after a crash its pid can belong
 * to another process, and a stopped holder must not hold every write. The age proves nothing after the Mac slept:
 * the guard that keeps the data is checkLock().
 */
const LOCK_HUNG_MS = 60_000;
const LOCK_TIMEOUT_MS = 10_000;
const MAX = { title: 200, pageTitle: 80, text: 4000, note: 20000, caption: 400, brief: 2000, agent: 40, error: 500 };
/** A new note's width: about 50 characters a line at the note's 28 px. */
export const NOTE_W = 720;
/** Max automatic width for notes that contain wide Markdown tables or horizontal code/diagram blocks. */
export const NOTE_WIDE_MAX = 1680;

export function boardPaths(root: string) {
  const dir = path.join(root, BOARD_DIR);
  return {
    dir,
    file: path.join(dir, "board.json"),
    lock: path.join(dir, "board.lock"),
    server: path.join(dir, "server.json"),
    backup: path.join(dir, "board.v1.bak.json"),
    bak: path.join(dir, "board.bak.json"),
    damaged: path.join(dir, "board.damaged.json"),
  };
}

/** Walks up from `start` to the first folder that holds .board/board.json. */
/** A sketch node's picture: .board/sketches/<id>.svg (and a .png for agents, made by the server). */
export const sketchesDir = (root: string) => path.join(boardPaths(root).dir, "sketches");
export const sketchFile = (root: string, id: string, ext = ".svg") => path.join(sketchesDir(root), `${id}${ext}`);

/**
 * The project's board above `start`. Inside a linked git worktree it is the main checkout's board at the
 * same place (storage plan §9): a worktree holds an old copy of every committed file, a committed
 * .board/board.json too, and an agent there must read and write the live board. When the main checkout
 * has no board there, the worktree's own board (one made there on purpose) is used, as before.
 */
export function findRoot(start = process.cwd()): string | null {
  const wt = linkedWorktree(start);
  if (wt) {
    const there = findBoardUp(path.join(wt.main, path.relative(wt.top, path.resolve(start))));
    if (there) return there;
  }
  return findBoardUp(start);
}

function findBoardUp(start: string): string | null {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(boardPaths(dir).file)) return dir;
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

export function linkedWorktree(start: string): { top: string; main: string } | null {
  let dir = path.resolve(start);
  for (;;) {
    const dotgit = path.join(dir, ".git");
    let st: fs.Stats | undefined;
    try {
      st = fs.lstatSync(dotgit);
    } catch {
      /* none here */
    }
    if (st) {
      if (!st.isFile()) return null;
      try {
        const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotgit, "utf8"));
        if (!m) return null;
        const gitdir = path.resolve(dir, m[1]);
        const common = path.resolve(gitdir, fs.readFileSync(path.join(gitdir, "commondir"), "utf8").trim());
        if (path.basename(common) !== ".git") return null;
        const main = path.dirname(common);
        return main === dir ? null : { top: dir, main };
      } catch {
        return null;
      }
    }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

/** Roots checked by refuseWorktreeCopy (a git process once per root and process). */
const worktreeCopies = new Map<string, string | null>();

/**
 * A board.json that git tracks inside a linked worktree is an old copy, not the live board: never written
 *. A board made in the worktree on
 * purpose (not tracked) is written as before.
 */
function refuseWorktreeCopy(root: string) {
  let main = worktreeCopies.get(root);
  if (main === undefined) {
    main = null;
    const wt = linkedWorktree(root);
    if (wt) {
      try {
        execFileSync("git", ["-C", wt.top, "ls-files", "--error-unmatch", "--", path.relative(wt.top, boardPaths(root).file)], { stdio: "ignore" });
        main = wt.main;
      } catch {
        /* not tracked (or no git): a board of its own */
      }
    }
    worktreeCopies.set(root, main);
  }
  if (main) throw new BoardError(`${boardPaths(root).file} is the committed copy in a git worktree, not the live board: the live one is in ${main} (run freym there)`, 1);
}

export function emptyBoard(): Board {
  return { version: 2, pages: [{ ...MAIN }], nodes: [] };
}

export function initBoard(root: string): boolean {
  const p = boardPaths(root);
  if (fs.existsSync(p.file)) return false;
  fs.mkdirSync(p.dir, { recursive: true });
  writeBoard(root, emptyBoard());
  ensureIgnores(root);
  return true;
}

/** board.json and comments.json are meant to be committed; runtime files are not. */
const IGNORES = ["server.json", "*.lock", "*.tmp", "snaps/", "runs/", "view.json", "board.v1.bak.json", "board.bak.json", "board.damaged.json", "context/", "sketches/*.png", "edits/", "trash/", "watches/", "owned.jsonl", "stop/"];

/** Add the runtime lines that a .board/.gitignore lacks (older boards have only the first three). */
export function ensureIgnores(root: string) {
  const file = path.join(boardPaths(root).dir, ".gitignore");
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    /* none yet */
  }
  const have = new Set(text.split("\n").map((l) => l.trim()));
  const missing = IGNORES.filter((l) => !have.has(l));
  if (!missing.length) return;
  fs.writeFileSync(file, (text && !text.endsWith("\n") ? text + "\n" : text) + missing.join("\n") + "\n");
}

// ---- progress of placeholders: runtime data in .board/runs/<id>.json, never in board.json

export type Progress = { id: string; text: string; pct?: number; done?: number; total?: number; agent?: string; at: string };
const NODE_ID = /^n_[0-9a-f]{6}$/;
export const runsDir = (root: string) => path.join(boardPaths(root).dir, "runs");

/** `freym progress`: one line about a placeholder that an agent works on now. */
export function writeProgress(root: string, id: string, text: unknown, pct?: unknown, step?: { done: number; total: number }, agent?: string): Progress {
  // The id goes into a file name: check its shape and that the node exists first.
  if (typeof id !== "string" || !NODE_ID.test(id)) throw new BoardError(`no node with id ${id}`, 2);
  const node = readBoard(root).nodes.find((n) => n.id === id);
  if (!node) throw new BoardError(`no node with id ${id}`, 2);
  if (node.state !== "pending") {
    throw new BoardError(`node ${id} is not a pending placeholder (progress is only for results that are not there yet)`, 1);
  }
  const line = str(text, "progress text", 200);
  if (!line) throw new BoardError("the progress text is empty", 1);
  const p: Progress = { id, text: line, at: new Date().toISOString() };
  const n = num(pct, "pct");
  if (n !== undefined) p.pct = Math.max(0, Math.min(100, n));
  if (step && step.total > 0) {
    p.done = Math.max(0, Math.min(step.done, step.total));
    p.total = step.total;
    if (p.pct === undefined) p.pct = Math.round((p.done / p.total) * 100);
  }
  const by = str(agent, "agent", 64);
  if (by) p.agent = by;
  fs.mkdirSync(runsDir(root), { recursive: true });
  writeJsonAtomic(path.join(runsDir(root), `${id}.json`), p);
  return p;
}

/** Progress of the pending placeholders (a file for a node that is gone or ready is ignored). */
export function readProgress(root: string, board = readBoard(root)): Record<string, Progress> {
  const pending = new Set(board.nodes.filter((n) => n.state === "pending").map((n) => n.id));
  const out: Record<string, Progress> = {};
  let names: string[] = [];
  try {
    names = fs.readdirSync(runsDir(root));
  } catch {
    return out;
  }
  for (const name of names) {
    const id = name.replace(/\.json$/, "");
    if (!NODE_ID.test(id) || !pending.has(id)) continue;
    try {
      const p = JSON.parse(fs.readFileSync(path.join(runsDir(root), name), "utf8")) as Progress;
      if (typeof p.text === "string" && typeof p.at === "string")
        out[id] = {
          id,
          text: p.text,
          at: p.at,
          ...(typeof p.pct === "number" ? { pct: p.pct } : {}),
          ...(typeof p.done === "number" ? { done: p.done } : {}),
          ...(typeof p.total === "number" ? { total: p.total } : {}),
          ...(typeof p.agent === "string" && p.agent ? { agent: p.agent } : {}),
        };
    } catch {
      /* half written: the next change reads it again */
    }
  }
  return out;
}

const clearProgress = (root: string, id: string) => fs.rmSync(path.join(runsDir(root), `${id}.json`), { force: true });

export function readBoard(root: string): Board {
  return readFile(root).board;
}

/**
 * One parsed copy of a file for the loops that ask again and again (the watch twice a second, the server
 * at each push): read again only when the file on disk is another one. a quiet `freym watch`
 * on this repo's board used 6 % of a core to parse the same 3.4 MB over and over. The copy is shared:
 * a caller must never change it (a write reads its own copy under the lock).
 */
const sharedReads = new Map<string, { stamp: string; value: unknown }>();
export function sharedRead<T>(file: string, read: () => T): T {
  let stamp: string;
  try {
    const st = fs.statSync(file); // before the read: a file replaced in between is only read once more
    stamp = `${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
  } catch {
    sharedReads.delete(file);
    return read();
  }
  const had = sharedReads.get(file);
  if (had?.stamp === stamp) return had.value as T;
  const value = read();
  sharedReads.set(file, { stamp, value });
  return value;
}

/** `readBoard` for a loop that only looks (sharedRead). */
export const readBoardShared = (root: string): Board => sharedRead(boardPaths(root).file, () => readBoard(root));

/**
 * The newest file formats this board knows. A colleague with a newer board may have written a
 * newer file into a shared repo: reading it is allowed, writing it is refused, so an older board
 * never drops what a newer one wrote ("run freym update"). Rule for a new format: release N
 * reads it, release N+1 writes it.
 */
export const BOARD_FORMAT = 2;
export const COMMENTS_FORMAT = 1;
export function refuseNewer(file: string, found: number | null, known: number) {
  if (found !== null && found > known) {
    throw new BoardError(`${path.basename(file)} was written by a newer freym (format ${found}; this one knows up to ${known}). Run \`freym update\`, then try again.`, 3);
  }
}

/** Where JSON.parse stopped, or -1. Node says the position, but for an unexpected token only the token and the 10 characters
 *  on each side of it: they give the place when they are in the file once. */
function faultAt(text: string, msg: string): number {
  const at = /position\s+(\d+)/i.exec(msg);
  if (at) return Number(at[1]);
  const near = /^Unexpected token '([\s\S]+?)', (\.\.\.)?"([\s\S]*)"(?:\.\.\.)? is not valid JSON$/.exec(msg);
  if (!near) return -1;
  if (!near[2]) return text.indexOf(near[1]); // in the first 10 characters of the file
  const start = text.indexOf(near[3]);
  return start >= 0 && text.indexOf(near[3], start + 1) < 0 ? start + 10 : -1;
}

/** `readBoard`'s error in the words of the recovery screen (02B): the short path, the line and the cause. */
export function shortFault(root: string, message: string): string {
  return message
    .replaceAll(boardPaths(root).file, ".board/board.json")
    .replace(/ is not valid JSON( \(line \d+\))?: /, "$1: ")
    .replace(/ in JSON at position[\s\S]*$/, "")
    .replace(/, (?:\.\.\.)?"[\s\S]*"(?:\.\.\.)? is not valid JSON$/, "");
}

/** The board (always v2 in memory) and the version on disk (null: no file yet). */
function readFile(root: string): { board: Board; version: number | null } {
  const { file } = boardPaths(root);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { board: emptyBoard(), version: null };
    throw new BoardError(`cannot read ${file}: ${(e as Error).message}`, 3);
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Unexpected syntax error";
    const pos = faultAt(text, msg);
    const loc = pos < 0 ? "" : ` (line ${text.slice(0, pos).split("\n").length})`;
    throw new BoardError(`${file} is not valid JSON${loc}: ${msg}`, 3);
  }
  const version = typeof (data as { version?: unknown })?.version === "number" ? (data as { version: number }).version : 1;
  return { board: normalize(data, file), version };
}

/**
 * Any v1 or v2 file → a v2 board where every node is on a real page (old sections are dropped).
 * Fields this board does not know (on the file, a page or a node) are kept, so a write never
 * drops what another board added.
 */
function normalize(data: unknown, file: string): Board {
  const d = data as { pages?: unknown; nodes?: unknown };
  const { pages: _p, nodes: _n, version: _v, sections: _s, ...rest } = (d ?? {}) as Record<string, unknown>;
  if (!Array.isArray(d?.nodes)) throw new BoardError(`${file} has no "nodes" array`, 3);
  const pages: Page[] = (Array.isArray(d.pages) ? d.pages : [])
    .filter((p): p is Page => Boolean(p) && typeof (p as Page).id === "string")
    .map((p) => ({ ...p, id: p.id, title: typeof p.title === "string" && p.title ? p.title : p.id }));
  if (!pages.length) pages.push({ ...MAIN });
  const pageIds = new Set(pages.map((p) => p.id));
  const nodes: BoardNode[] = (d.nodes as (BoardNode & { section?: unknown })[]).map(({ section: _old, ...n }) => ({
    ...n,
    page: pageIds.has(n.page) ? n.page : pages[0].id,
  }));
  const board = { ...rest, version: 2, pages, nodes } as Board;
  // Page folders: { id, name }, unique ids. Pages pointing to a missing folder return to project root.
  const rawFolders = (rest as { folders?: unknown }).folders;
  delete board.folders;
  const folderIds = new Set<string>();
  if (Array.isArray(rawFolders)) {
    const folders: PageFolder[] = [];
    for (const f of rawFolders) {
      if (!f || typeof (f as PageFolder).id !== "string" || !(f as PageFolder).id) continue;
      if (folderIds.has((f as PageFolder).id)) continue;
      const name = typeof (f as PageFolder).name === "string" && (f as PageFolder).name.trim() ? (f as PageFolder).name.trim() : (f as PageFolder).id;
      folderIds.add((f as PageFolder).id);
      folders.push({ id: (f as PageFolder).id, name });
    }
    if (folders.length) board.folders = folders;
  }
  for (const p of pages) {
    if (typeof p.folder !== "string" || !folderIds.has(p.folder)) delete p.folder;
  }
  const rawPageOrder = (rest as { pageOrder?: unknown }).pageOrder;
  delete board.pageOrder;
  const pageOrder = normalizePageOrder(pages, board.folders ?? [], rawPageOrder);
  if (pageOrder) board.pageOrder = pageOrder;
  // The cover: a short list of { id, at }; anything else in its place is dropped (newest last, at most 3).
  const raw = (rest as { cover?: unknown }).cover;
  delete board.cover;
  if (Array.isArray(raw)) {
    const seen = new Set<string>();
    const cover = raw
      .filter((c): c is CoverEntry => !!c && typeof c.id === "string" && typeof c.at === "string")
      .reverse()
      .filter((c) => !seen.has(c.id) && Boolean(seen.add(c.id)))
      .reverse()
      .slice(-MAX_COVER)
      .map((c) => ({ id: c.id, at: c.at }));
    if (cover.length) board.cover = cover;
  }
  // The edges: { id, source, target, page } strings, both ends on the board on one page.
  const edges = (rest as { edges?: unknown }).edges;
  delete board.edges;
  if (Array.isArray(edges)) {
    board.edges = edges
      .filter((e): e is Edge => !!e && ["id", "source", "target", "page"].every((k) => typeof (e as Record<string, unknown>)[k] === "string"))
      .map((e) => ({ id: e.id, source: e.source, target: e.target, page: e.page }));
    board.edges = readEdges(board);
    if (!board.edges.length) delete board.edges;
  }
  return board;
}

/** Write JSON through a tmp file + rename, so a reader never sees half a file. */
export function writeJsonAtomic(file: string, data: unknown) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
  try {
    checkLock();
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  fs.renameSync(tmp, file);
}

function writeBoard(root: string, board: Board) {
  const p = boardPaths(root);
  // Keep a last-known-good rolling backup (.board/board.bak.json) before overwriting an existing valid board.
  try {
    if (fs.existsSync(p.file)) {
      const prev = fs.readFileSync(p.file, "utf8");
      JSON.parse(prev);
      const bakTmp = `${p.bak}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      fs.writeFileSync(bakTmp, prev);
      fs.renameSync(bakTmp, p.bak);
    }
  } catch {
    /* never overwrite a good backup with a corrupt current file */
  }
  writeJsonAtomic(p.file, board);
}

export type BoardBackupInfo = {
  available: boolean;
  at: string | null;
  file: string;
  damagedFile: string;
};

/** Inspect the last-known-good rolling backup for 02B board recovery. */
export function boardBackupInfo(root: string): BoardBackupInfo {
  const p = boardPaths(root);
  const candidates = [p.bak, p.backup];
  for (const cand of candidates) {
    try {
      if (!fs.existsSync(cand)) continue;
      const st = fs.statSync(cand);
      JSON.parse(fs.readFileSync(cand, "utf8"));
      return {
        available: true,
        at: st.mtime.toISOString(),
        file: ".board/board.json",
        damagedFile: ".board/board.damaged.json",
      };
    } catch {
      /* try next candidate */
    }
  }
  return { available: false, at: null, file: ".board/board.json", damagedFile: ".board/board.damaged.json" };
}

/** Save the unreadable .board/board.json as .board/board.damaged.json, then restore the latest valid backup. */
export async function restoreBoardBackup(root: string): Promise<{ ok: true; restoredAt: string; damagedFile: string; board: Board }> {
  return await withLock(root, async () => {
    const p = boardPaths(root);
    const cand = [p.bak, p.backup].find((f) => {
      try {
        if (!fs.existsSync(f)) return false;
        normalize(JSON.parse(fs.readFileSync(f, "utf8")), f);
        return true;
      } catch {
        return false;
      }
    });
    if (!cand) throw new BoardError("No valid backup was found in .board/", 2);
    const restoredAt = fs.statSync(cand).mtime.toISOString();
    const restoredBoard = normalize(JSON.parse(fs.readFileSync(cand, "utf8")), cand);
    if (fs.existsSync(p.file)) {
      fs.copyFileSync(p.file, p.damaged);
    }
    writeJsonAtomic(p.file, restoredBoard);
    return { ok: true, restoredAt, damagedFile: ".board/board.damaged.json", board: restoredBoard };
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Lock = { text: string; ino: number; at: number };
/** The lock file as it is now, or null when there is none. */
function lookAtLock(file: string): Lock | null {
  try {
    const st = fs.statSync(file);
    let text = "";
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      /* gone since, or not readable: it goes by its age */
    }
    return { text, ino: st.ino, at: st.mtimeMs };
  } catch {
    return null;
  }
}
const sameLock = (a: Lock | null, b: Lock) => a?.text === b.text && a.ino === b.ino && a.at === b.at;

/** Its holder is gone. A lock says «pid token host»; the token names one hold, so a pid used again is not taken for it. */
function lockIsStale(l: Lock): boolean {
  const age = Date.now() - l.at;
  const m = /^(\d+) [0-9a-f]+ (.+)$/.exec(l.text);
  if (!m || m[2] !== os.hostname()) return age > LOCK_STALE_MS;
  // Never this process's own: it does not wait while it holds the lock (`fn` is synchronous).
  return Number(m[1]) === process.pid || !alive(Number(m[1])) || age > LOCK_HUNG_MS;
}

/**
 * Takes a stale lock away. Several waiters see the same dead holder at once, so one at a time does it
 * (takeover.lock) and looks again first: the lock there now can be the next holder's. True: it is gone.
 */
function takeAway(lock: string, stale: Lock): boolean {
  const gate = path.join(path.dirname(lock), "takeover.lock");
  try {
    fs.writeFileSync(gate, "", { flag: "wx" });
  } catch {
    const g = lookAtLock(gate);
    if (g && Date.now() - g.at > LOCK_STALE_MS) fs.rmSync(gate, { force: true }); // left by a kill
    return false;
  }
  const out = `${lock}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    if (!sameLock(lookAtLock(lock), stale)) return false;
    fs.renameSync(lock, out);
    if (sameLock(lookAtLock(out), stale)) return true;
    fs.linkSync(out, lock); // an older freym does not know the gate, and its new lock came in between: put it back
    return false;
  } catch {
    return false;
  } finally {
    fs.rmSync(out, { force: true });
    fs.rmSync(gate, { force: true });
  }
}

/** The lock this process holds while `fn` of withLock runs: `fn` is synchronous, so there is one at most. */
let held: { lock: string; text: string } | null = null;
/** Before each write under the lock: another process may have taken it (this one was held up): then it wrote, and its change stays. */
function checkLock() {
  if (held && lookAtLock(held.lock)?.text !== held.text) {
    throw new BoardError("another process took the board's lock while this one was held up: this change was not saved, try again", 3);
  }
}

/** One lock for every file in .board/ (board.json, comments.json). `fn` must be synchronous. */
export async function withLock<T>(root: string, fn: () => T): Promise<T> {
  const { lock } = boardPaths(root);
  const text = `${process.pid} ${crypto.randomBytes(8).toString("hex")} ${os.hostname()}`;
  const started = Date.now();
  for (;;) {
    try {
      fs.writeFileSync(lock, text, { flag: "wx" });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") {
        throw new BoardError(`cannot lock the board: ${(e as Error).message}`, 3);
      }
      const other = lookAtLock(lock);
      if (!other) continue; // the lock went away between the open and the look
      if (lockIsStale(other) && takeAway(lock, other)) continue;
      if (Date.now() - started > LOCK_TIMEOUT_MS) {
        throw new BoardError(`the board is locked by another process${/^\d+/.test(other.text) ? ` (pid ${other.text.split(" ")[0]})` : ""}`, 3);
      }
      await sleep(5 + Math.random() * 20);
    }
  }
  held = { lock, text };
  try {
    return fn();
  } finally {
    held = null;
    if (lookAtLock(lock)?.text === text) fs.rmSync(lock, { force: true }); // never another's
  }
}

function num(v: unknown, name: string): number | undefined {
  if (v === undefined || v === null) return undefined;
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) throw new BoardError(`${name} must be a number`, 1);
  return Math.round(n);
}

/** Trimmed text, or undefined when absent. Agents write these, the canvas shows them as plain text. */
function str(v: unknown, name: string, max: number): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string" || v.includes("\0")) throw new BoardError(`${name} must be text`, 1);
  const t = v.trim();
  if (t.length > max) throw new BoardError(`${name} is longer than ${max} characters`, 1);
  return t;
}

/** Meta must be a small plain object (it travels to the canvas with every board update). */
function checkMeta(meta: unknown): Record<string, unknown> {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) throw new BoardError("meta must be a JSON object", 1);
  if (JSON.stringify(meta).length > 20_000) throw new BoardError("meta is larger than 20 KB", 1);
  return meta as Record<string, unknown>;
}

function newId(board: Board): string {
  for (;;) {
    const id = "n_" + crypto.randomBytes(3).toString("hex");
    if (!board.nodes.some((n) => n.id === id)) return id;
  }
}

/** "Hero research" → "hero-research". Empty for a title with no Latin letters or digits. */
export function slug(title: string): string {
  return title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
}

const PAGE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

function textSize(v: unknown): TextSize {
  if (!(TEXT_SIZES as readonly unknown[]).includes(v)) throw new BoardError(`size must be one of ${TEXT_SIZES.join(", ")}`, 1);
  return v as TextSize;
}

/**
 * Em per character of the board's text. Titles are Inter semibold: 0.486 Latin,
 * 0.534 Cyrillic (measured in Chrome); 0.56 keeps the guess just over both.
 * Notes and captions are Paper Mono (ui/fonts), 0.606 at every weight; Cyrillic falls back to the
 * system mono (SF Mono, Menlo: ~0.62). A note wraps at words, so a line holds fewer characters.
 */
export const TITLE_EM = 0.6;
export const NOTE_EM = 0.66;

/** About the box a title takes on the canvas (Inter semibold, 1.12 lines). */
function titleBox(text: string, size: TextSize = "m"): { w: number; h: number } {
  const px = TITLE_PX[size];
  const lines = text.split("\n");
  const longest = Math.max(...lines.map((l) => [...l].length));
  return { w: Math.max(MIN_W, Math.round(longest * px * TITLE_EM + px / 8)), h: Math.max(MIN_H, Math.round(lines.length * px * 1.12 + px / 4)) };
}
const isTitle = (n: BoardNode) => n.kind === "text" && (n.style ?? "title") === "title";
const isNote = (n: BoardNode) => n.kind === "text" && n.style === "note";

function inlineText(nodes: Inline[]): string {
  let out = "";
  for (const n of nodes) {
    if (n.t === "text" || n.t === "code") out += n.v;
    else if (n.t === "pill") out += ` ${n.v} `;
    else if (n.t === "br") out += " ";
    else out += inlineText(n.c);
  }
  return out;
}

/**
 * Default width for a Markdown note when no explicit `--w` is passed:
 * ordinary prose stays at the comfortable 720 px column width, while notes containing
 * multi-column tables or wide code/diagram blocks automatically expand up to NOTE_WIDE_MAX (1680 px)
 * so columns stay readable horizontally instead of shattering words.
 */
export function noteWidth(text: string): number {
  const raw = text.trim();
  if (!raw || (!raw.includes("|") && !raw.includes("```") && !raw.includes("~~~"))) return NOTE_W;
  let best = NOTE_W;
  const visit = (blocks: Block[]) => {
    for (const b of blocks) {
      if (b.t === "table") {
        const cols = b.head.length;
        if (cols >= 2) {
          let sumPx = 0;
          for (let ci = 0; ci < cols; ci++) {
            const headTxt = inlineText(b.head[ci] ?? []).trim();
            const headLen = [...headTxt].length;
            let maxWord = Math.max(0, ...headTxt.split(/\s+/).map((w) => [...w].length));
            const cellLens: number[] = [];
            for (const row of b.rows) {
              const ct = inlineText(row[ci] ?? []).trim();
              cellLens.push([...ct].length);
              for (const w of ct.split(/\s+/)) {
                const wl = [...w].length;
                if (wl > maxWord) maxWord = wl;
              }
            }
            cellLens.sort((a, c) => a - c);
            const p75 = cellLens.length ? cellLens[Math.floor((cellLens.length - 1) * 0.75)] : 0;
            const targetChars = Math.max(8, Math.min(26, Math.max(headLen, Math.min(maxWord, 20), Math.round(p75 * 0.75))));
            sumPx += targetChars * 15.2 + 24;
          }
          const tableW = Math.min(NOTE_WIDE_MAX, Math.ceil((sumPx + 48) / 20) * 20);
          if (tableW > best) best = tableW;
        }
      } else if (b.t === "pre") {
        const longest = Math.max(0, ...b.v.split("\n").map((l) => [...l].length));
        if (longest > 52) {
          const preW = Math.min(1440, Math.ceil((longest * 14.2 + 96) / 20) * 20);
          if (preW > best) best = preW;
        }
      } else if (b.t === "quote") {
        visit(b.c);
      } else if (b.t === "list") {
        for (const it of b.items) visit(it.c);
      }
    }
  };
  visit(parseMarkdown(raw));
  return Math.max(NOTE_W, Math.min(NOTE_WIDE_MAX, best));
}

/**
 * About the height a note takes at width w (the canvas draws its Markdown in Paper Mono at 28 px,
 * line 1.45, padding 20/24, see ui/styles.css). Only a first guess for placement: the owner's canvas
 * measures the note and writes its real height (ui/TextNode.tsx).
 */
export function noteHeight(text: string, w: number): number {
  const px = 28;
  const perLine = Math.max(8, Math.floor((w - 48) / (px * NOTE_EM)));
  let h = 40;
  let code = false;
  for (const raw of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(raw)) {
      code = !code;
      h += px * 0.6;
      continue;
    }
    if (!raw.trim()) {
      h += px * 0.5;
      continue;
    }
    const head = code ? null : /^\s*(#{1,3})\s/.exec(raw);
    const scale = head ? [1, 1.7, 1.35, 1.1][head[1].length] : code ? 0.82 : 1;
    const chars = [...(code ? raw : plainLine(raw))].length + (/^\s*([-*+]|\d+[.)])\s/.test(raw) ? 3 : 0);
    const rows = Math.max(1, Math.ceil((chars * scale) / perLine));
    h += rows * px * 1.45 * scale + (head ? px * 0.6 : px * 0.15);
  }
  // 5 % more than the sum: a guess that is too tall leaves a gap until the canvas measures; one
  // that is too short lets the next row land on the note.
  return Math.max(MIN_H, Math.round(h * 1.05));
}

/** A text node's name when none is given: its first line, without the Markdown marks. */
const textTitle = (text: string) => plainLine(text.split("\n").find((l) => plainLine(l)) ?? text).slice(0, 60) || "Note";

function defaultTitle(src: string): string {
  try {
    if (/^https?:\/\//i.test(src)) return new URL(src).hostname;
  } catch {
    /* fall through */
  }
  return path.basename(src).replace(/\.html?$/i, "");
}

function getPage(board: Board, id: unknown): Page {
  const p = board.pages.find((x) => x.id === id);
  if (!p) throw new BoardError(`no page ${JSON.stringify(id)} (pages: ${board.pages.map((x) => x.id).join(", ")})`, 2);
  return p;
}
function getNode(board: Board, id: unknown): BoardNode {
  const n = board.nodes.find((x) => x.id === id);
  if (!n) throw new BoardError(`no node with id ${id}`, 2);
  return n;
}

/** Refuses writes from a linked git worktree. */
export function checkWritable(root: string): void {
  refuseWorktreeCopy(root);
}


/**
 * Only initBoard makes a board: a git action can take board.json away while the server runs (a branch
 * without .board/), and the next change then saved a new board with one node in its place.
 */
function refuseMissing(root: string, version: number | null): void {
  if (version === null) throw new BoardError(`${boardPaths(root).file} is missing (another git branch?), so nothing was saved: bring it back, or run \`freym init\` for a new board`, 3);
}

/** Applies one op under the lock. Returns the new board and what the op touched. */
export async function apply(root: string, operation: Op | ((board: Board) => Op), copySource?: CopySource): Promise<Applied> {
  checkWritable(root);
  return withLock(root, () => {
    const { board, version } = readFile(root);
    refuseMissing(root, version);
    refuseNewer(boardPaths(root).file, version, BOARD_FORMAT);
    const op = typeof operation === "function" ? operation(board) : operation;
    if (op.op === "restore") return restoreNode(root, board, op.id);
    const index = op.op === "rm" ? board.nodes.findIndex((n) => n.id === op.id) : -1;
    // A removed node's wires wait in the trash with it (restore puts them back).
    const wires = op.op === "rm" ? readEdges(board).filter((e) => e.source === op.id || e.target === op.id) : [];
    const onCover = op.op === "rm" ? readCover(board).find((c) => c.id === op.id) : undefined; // and its place on the cover
    const { files, sketches, ...touched } = applyTo(board, op, root, copySource);
    if (op.op === "rm" && touched.node) toTrash(root, touched.node, index, wires, onCover);
    // A removed node (rm, page-rm --nodes) takes its edges. A move to another page takes the wired
    // partner along (set, move), so no wire is split by them; one split otherwise is dropped here.
    if (board.edges) {
      board.edges = readEdges(board);
      if (!board.edges.length) delete board.edges;
    }
    // A removed node (rm, page-rm --nodes) leaves the cover.
    if (board.cover) {
      board.cover = readCover(board);
      if (!board.cover.length) delete board.cover;
    }
    const p = boardPaths(root);
    if (version !== null && version < 2 && !fs.existsSync(p.backup)) {
      fs.copyFileSync(p.file, p.backup);
      ensureIgnores(root); // an old board's .gitignore does not know the backup yet
    }
    // A sketch's picture is drawn here, from its strokes, before the board names it.
    if (touched.sketch && touched.node) {
      fs.mkdirSync(sketchesDir(root), { recursive: true });
      fs.writeFileSync(sketchFile(root, touched.node.id), sketchSvg(touched.sketch, touched.node.w, touched.node.h));
    }
    const made = files?.length || sketches?.length ? copyNodeFiles(root, files ?? [], sketches ?? [], copySource?.root) : [];
    try {
      if (touched.pushed) pushCanvasComments(root, touched.pushed);
      writeBoard(root, board);
    } catch (e) {
      for (const f of made) fs.rmSync(f, { force: true }); // no node names them
      throw e;
    }
    if (op.op === "rm" && touched.node?.kind === "sketch") {
      // The picture waits in the trash with its node (the .png is made again from it).
      const svg = sketchFile(root, touched.node.id);
      if (safeId(touched.node.id) && fs.existsSync(svg)) fs.renameSync(svg, trashFile(root, touched.node.id, ".svg"));
      for (const ext of [".svg", ".png"]) fs.rmSync(sketchFile(root, touched.node.id, ext), { force: true });
    }
    // A placeholder that is ready, failed or removed has no progress any more.
    if (touched.node && (op.op === "rm" || touched.node.state !== "pending")) clearProgress(root, touched.node.id);
    return { board, ...touched };
  });
}

// ---- the trash: removed nodes for ⌘Z on the canvas (.board/trash/, runtime, never committed)

export const trashDir = (root: string) => path.join(boardPaths(root).dir, "trash");
const trashFile = (root: string, id: string, ext = ".json") => path.join(trashDir(root), `${id}${ext}`);
export const TRASH_KEEP = 50;
const TRASH_KEEP_MS = 24 * 3600_000;
/** The end in any case: a script that adds and removes nodes in a loop would fill the disk within its day. */
const TRASH_MAX = 10_000;
/** When a full trash was last cleaned: each age is a file read, and 2,000 removals in a row took 36 s, now 5. */
const trashCleaned = new Map<string, number>();
/** An id goes into a file name: letters, digits, _ and - only. */
const safeId = (id: string) => /^[A-Za-z0-9_-]{1,64}$/.test(id);
type Trashed = { node: BoardNode; index: number; at: string; edges?: Edge[]; cover?: CoverEntry };

function toTrash(root: string, node: BoardNode, index: number, edges: Edge[] = [], cover?: CoverEntry): void {
  if (!safeId(node.id)) return;
  const dir = trashDir(root);
  fs.mkdirSync(dir, { recursive: true });
  ensureIgnores(root); // an older board's .gitignore does not know trash/ yet
  const rec: Trashed = { node, index, at: new Date().toISOString(), ...(edges.length ? { edges } : {}), ...(cover ? { cover } : {}) };
  fs.writeFileSync(trashFile(root, node.id), JSON.stringify(rec));
  const now = Date.now();
  if (now - (trashCleaned.get(dir) ?? 0) < 60_000) return;
  const kept = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => ({ id: f.slice(0, -5), t: fs.statSync(path.join(dir, f)).mtimeMs }))
    // A sketch's record and drawing stay (its .svg next to the record says it is one).
    .filter((r) => !fs.existsSync(trashFile(root, r.id, ".svg")))
    .sort((a, b) => b.t - a.t);
  if (kept.length > 200) trashCleaned.set(dir, now);
  const day = now - TRASH_KEEP_MS;
  for (const [i, old] of kept.entries()) if (i >= TRASH_MAX || (i >= TRASH_KEEP && old.t < day)) fs.rmSync(trashFile(root, old.id), { force: true });
}

/** Op "restore": the node from the trash, back where it was (under the board lock). */
function restoreNode(root: string, board: Board, id: string): Applied {
  if (typeof id !== "string" || !safeId(id)) throw new BoardError(`no removed node with id ${id}`, 2);
  let rec: Trashed;
  try {
    rec = JSON.parse(fs.readFileSync(trashFile(root, id), "utf8")) as Trashed;
  } catch {
    throw new BoardError(`no removed node with id ${id} (the trash keeps the last ${TRASH_KEEP}, and all of the last day)`, 2);
  }
  if (rec?.node?.id !== id) throw new BoardError(`no removed node with id ${id}`, 2);
  if (board.nodes.some((n) => n.id === id)) throw new BoardError(`node ${id} is on the board`, 1);
  if (!board.pages.some((p) => p.id === rec.node.page)) throw new BoardError(`the page of node ${id} is gone`, 1);
  const node = rec.node;
  board.nodes.splice(Math.max(0, Math.min(board.nodes.length, Number(rec.index) || 0)), 0, node);
  // Its wires, when the other end is still there and free (a settings node may have several, a page one).
  if (Array.isArray(rec.edges)) {
    const edges = readEdges(board);
    for (const e of rec.edges) {
      if (!e || typeof e.id !== "string" || edges.some((x) => x.id === e.id || (x.source === e.source && x.target === e.target))) continue;
      // One settings node per page.
      const kindOf = (x: Edge) => edgeKind(board.nodes.find((n) => n.id === x.source), board.nodes.find((n) => n.id === x.target));
      if (edges.some((x) => x.target === e.target && kindOf(x) === kindOf(e))) continue;
      edges.push({ id: e.id, source: e.source, target: e.target, page: node.page });
    }
    board.edges = readEdges({ ...board, edges });
    if (!board.edges.length) delete board.edges;
  }
  // On the cover again, in its place, when no other took it.
  const cover = readCover(board);
  if (typeof rec.cover?.at === "string" && cover.length < MAX_COVER) board.cover = [...cover, { id, at: rec.cover.at }].sort((a, b) => a.at.localeCompare(b.at));
  if (node.kind === "sketch" && fs.existsSync(trashFile(root, id, ".svg"))) {
    fs.mkdirSync(sketchesDir(root), { recursive: true });
    fs.renameSync(trashFile(root, id, ".svg"), sketchFile(root, id));
  }
  writeBoard(root, board);
  fs.rmSync(trashFile(root, id), { force: true });
  return { board, node };
}

/**
 * The files of a copy (op "copy"): never over a file that exists (a clone on APFS: no extra
 * disk). One that fails takes the ones made before it back, and nothing is written to the board.
 */
function copyNodeFiles(root: string, files: [string, string][], sketches: [string, string][], sketchRoot = root): string[] {
  const made: string[] = [];
  try {
    for (const [from, to] of files) {
      fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
      made.push(to);
    }
    for (const [from, to] of sketches) {
      for (const ext of [".svg", ".png"]) {
        const f = sketchFile(sketchRoot, from, ext);
        if (!fs.existsSync(f)) continue;
        fs.mkdirSync(sketchesDir(root), { recursive: true });
        fs.copyFileSync(f, sketchFile(root, to, ext), fs.constants.COPYFILE_EXCL);
        made.push(sketchFile(root, to, ext));
      }
    }
  } catch (e) {
    for (const f of made) fs.rmSync(f, { force: true });
    throw new BoardError(`the copy failed: ${(e as Error).message}`, 3);
  }
  // freym made these files (storage plan §7): a later clean may move them, never the originals.
  for (const [, to] of files) recordOwned(root, "copy", to);
  return made;
}

/**
 * Build output directories (Vite, Next, webpack, etc.) are commonly wiped on rebuild (`emptyOutDir: true`).
 * Copying a node from inside one into a sibling `<name>-2.html` guarantees silent deletion on the next
 * build, so canvas duplicates of build artifacts share the original `src` instead.
 */
export function isBuildOutputSrc(src: string, nodeRoot?: string): boolean {
  const rel = nodeRoot && path.isAbsolute(src) ? path.relative(nodeRoot, src) : src;
  return /(?:^|\/)(?:dist|build|out|\.next|\.output|\.nuxt|\.svelte-kit)\//i.test(rel.replace(/\\/g, "/"));
}

/**
 * The new file for a copy of a local node: the next free "<name>-N" next to the original
 * (landing.html → landing-2.html, landing-2.html → landing-3.html). Null = no file to copy: a
 * URL, a build output file, a folder or a file that is gone (the copy shows the same src).
 */
function copyTarget(root: string, board: Board, n: BoardNode, taken: Set<string>): { src: string; from: string; to: string } | null {
  if (!n.src || /^https?:\/\//i.test(n.src) || isBuildOutputSrc(n.src, n.root)) return null;
  const from = path.isAbsolute(n.src) ? n.src : path.join(root, n.src);
  try {
    if (!fs.statSync(from).isFile()) return null;
  } catch {
    return null;
  }
  const ext = path.extname(n.src);
  const stem = n.src.slice(0, n.src.length - ext.length);
  // A counter has one or two digits: "shot-1280.png" is a size, not a copy (→ shot-1280-2.png).
  const m = /^(.*)-(\d{1,2})$/.exec(stem);
  const base = m && !m[1].endsWith("/") ? m[1] : stem;
  const used = new Set(board.nodes.map((x) => x.src));
  for (let i = m ? Number(m[2]) + 1 : 2; ; i++) {
    const src = `${base}-${i}${ext}`;
    const to = path.isAbsolute(src) ? src : path.join(root, src);
    if (used.has(src) || taken.has(to) || fs.existsSync(to)) continue;
    checkSrc(src, n.root);
    taken.add(to);
    return { src, from, to };
  }
}

/** Moves the nodes of a Push (indexes into `onPage`) down; their movedAt says so (a later online move wins). */
function pushDown(onPage: BoardNode[], push: Push, page: string): NonNullable<Touched["pushed"]> {
  const now = new Date().toISOString();
  const moved = push.moves.map((i) => onPage[i]);
  for (const n of moved) {
    n.y += push.dy;
    n.movedAt = now;
  }
  return { page, dy: push.dy, at: push.at, ids: moved.map((n) => n.id) };
}

/** The pages that comments on the empty canvas name, also pages that are gone. */
function commentedPages(root?: string): Set<string> {
  try {
    const { comments } = JSON.parse(fs.readFileSync(path.join(boardPaths(root!).dir, "comments.json"), "utf8")) as { comments?: { nodeId?: string; page?: string }[] };
    return new Set((comments ?? []).flatMap((c) => (!c.nodeId && c.page ? [c.page] : [])));
  } catch {
    return new Set(); // no comments yet, or a file that the comments code reports itself
  }
}

/**
 * A comment on the empty canvas (board px) under a pushed row moves with the nodes: its pin and its
 * drawing. Written here, under the board lock that apply() holds (comments.json has the same lock).
 */
function pushCanvasComments(root: string, pushed: NonNullable<Touched["pushed"]>): void {
  const file = path.join(boardPaths(root).dir, "comments.json");
  let data: { version?: number; comments?: { nodeId?: string; page?: string; pin?: { in: string; y: number }; marks?: Stroke[] }[] };
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return; // no comments yet (or a file the comments code will refuse itself)
  }
  if (typeof data.version === "number" && data.version > COMMENTS_FORMAT) return;
  let dirty = false;
  for (const c of data.comments ?? []) {
    if (c.nodeId || c.page !== pushed.page) continue;
    const ys = c.pin?.in === "canvas" ? [c.pin.y] : (c.marks ?? []).flatMap((s) => s.points.map((p) => p[1]));
    if (!ys.length || Math.min(...ys) <= pushed.at) continue;
    if (c.pin?.in === "canvas") c.pin.y += pushed.dy;
    for (const s of c.marks ?? []) for (const p of s.points) p[1] += pushed.dy;
    dirty = true;
  }
  if (dirty) writeJsonAtomic(file, data);
}

function applyTo(board: Board, op: Op, root?: string, copySource?: CopySource): Touched {
  switch (op?.op) {
    case "add": {
      let sketch: Stroke[] | undefined;
      const isText = op.kind === "text";
      const isSketch = op.kind === "sketch";
      const isSettings = op.kind === "settings";
      if (op.kind !== undefined && !isText && !isSketch && !isSettings) throw new BoardError('kind must be "text", "sketch" or "settings"', 1);
      if (isSettings) return addSettings(board, op);
      const pending = op.state === "pending";
      if (op.state !== undefined && !pending) throw new BoardError('a new node can only be in state "pending"', 1);
      if ((isText || isSketch) && pending) throw new BoardError(`a ${op.kind} node cannot be a placeholder`, 1);
      const near = op.near !== undefined ? getNode(board, op.near) : undefined;
      const below = op.under !== undefined ? getNode(board, op.under) : undefined;
      if (below && (near || op.x !== undefined || op.y !== undefined)) throw new BoardError("--under places the node itself: pass no --x/--y", 1);
      if (below && op.page !== undefined && op.page !== null && getPage(board, op.page).id !== below.page) {
        throw new BoardError(`--under ${below.id} is on page "${below.page}", not "${op.page}"`, 1);
      }
      const page =
          op.page !== undefined && op.page !== null ? getPage(board, op.page).id : (below?.page ?? near?.page ?? firstActive(board).id);

      const node: BoardNode = { id: newId(board), page, title: "", x: 0, y: 0, w: 0, h: 0, createdAt: new Date().toISOString() };
      let w0 = 1280;
      let h0 = 800;
      if (isText) {
        if (op.src !== undefined) throw new BoardError("a text node has no src", 1);
        const style = op.style ?? "title";
        if (style !== "title" && style !== "note") throw new BoardError('style must be "title" or "note"', 1);
        const text = str(op.text, "text", style === "note" ? MAX.note : MAX.text);
        if (!text) throw new BoardError("the text is empty", 1);
        Object.assign(node, { kind: "text", text, style });
        node.title = str(op.title, "title", MAX.title) || textTitle(text);
        if (op.size !== undefined) {
          if (style !== "title") throw new BoardError("only a title has a size (a note has a box: --w/--h)", 1);
          node.size = textSize(op.size);
          if (node.size === "m") delete node.size;
        }
        const nw = Math.max(MIN_W, num(op.w, "w") ?? (style === "note" ? noteWidth(text) : NOTE_W));
        [w0, h0] = style === "title" ? [0, 0] : [nw, noteHeight(text, nw)];
      } else if (isSketch) {
        if (op.src !== undefined) throw new BoardError("a sketch has no src: the board draws it from its strokes", 1);
        sketch = cleanStrokes(op.strokes, "free");
        if (!sketch.length) throw new BoardError("a sketch needs strokes", 1);
        const b = strokesBox(sketch)!;
        node.kind = "sketch";
        node.title = str(op.title, "title", MAX.title) || "Sketch";
        [w0, h0] = [Math.max(40, Math.ceil(b.x1 + 8)), Math.max(40, Math.ceil(b.y1 + 8))];
      } else if (pending) {
        if (op.src !== undefined) throw new BoardError("a placeholder has no src yet: set it with `freym set <id> --src` when the file exists", 1);
        node.state = "pending";
        node.title = str(op.title, "title", MAX.title) || "Placeholder";
      } else {
        checkSrc(op.src, op.root);
        node.src = op.src;
        if (op.root) node.root = op.root;
        node.title = str(op.title, "title", MAX.title) || defaultTitle(op.src!);
        if (!op.own) node.readyAt = node.createdAt;
      }
      const brief = str(op.brief, "brief", MAX.brief);
      const agent = str(op.agent, "agent", MAX.agent);
      if (brief) node.brief = brief;
      if (agent) node.agent = agent;
      if (op.meta !== undefined) node.meta = checkMeta(op.meta);
      if (op.preset !== undefined) {
        if (isText || isSketch) throw new BoardError("only a page has a preset", 1);
        const preset = checkValues(op.preset);
        if (Object.keys(preset).length) node.preset = preset;
      }
      const caption = str(op.caption, "caption", MAX.caption);
      if (caption) {
        if (isText || isSketch) throw new BoardError(`a ${op.kind} node has no caption (a note is text itself)`, 1);
        node.caption = caption;
      }

      // A page or placeholder with no size: the size of the page it goes beside (an option of it), else 1280 × 800.
      if (!isText && !isSketch && op.w === undefined && op.h === undefined && isPageLike(node)) {
        const like = sizeSource(board.nodes.filter((n) => n.page === page), below ?? (near && near.page === page ? near : undefined));
        if (like) [w0, h0] = [like.w, like.h];
      }
      // A title sizes itself to its text: no w/h of its own.
      const box = isTitle(node) ? titleBox(node.text!, node.size) : undefined;
      node.w = box?.w ?? Math.max(MIN_W, num(op.w, "w") ?? w0);
      node.h = box?.h ?? Math.max(MIN_H, num(op.h, "h") ?? h0);
      let x = num(op.x, "x");
      let y = num(op.y, "y");
      let pushed: Touched["pushed"];
      if (x === undefined || y === undefined) {
        const onPage = board.nodes.filter((n) => n.page === page);
        const tall = node.h + footOf(node); // its caption (a placeholder: its words) needs room too
        const title = isText && node.style === "title";
        // A node the user puts on the canvas has its x/y; one with none comes from an agent, and
        // a round it adds inside a card makes room there (push) instead of going to the end.
        const slot: Slot = below
          ? slotUnder(onPage, below, tall, title)
            : ((near && near.page === page ? slotNear(onPage, near, node.w, tall) : null) ?? nextSlot(onPage, node.w, tall, title, true));
        pushed = slot.push && pushDown(onPage, slot.push, page);
        x ??= slot.x;
        y ??= slot.y;
      }
      node.x = x;
      node.y = y;
      board.nodes.push(node);
      return { node, ...(sketch ? { sketch } : {}), ...(pushed ? { pushed } : {}) };
    }

    case "set": {
      const node = getNode(board, op.id);
      const isText = node.kind === "text";
      // A placeholder (or a node with no file) that gets its result now is "new" again.
      const waited = !node.src || node.state !== undefined;
      const isSettings = node.kind === "settings";
      if (isSettings && (op.src !== undefined || op.state !== undefined || op.caption !== undefined)) throw new BoardError("a settings node has no src, state or caption", 1);
      if (op.values !== undefined) {
        if (!isSettings) throw new BoardError("only a settings node has values", 1);
        const values = checkValues(op.values);
        if (Object.keys(values).length) node.values = values;
        else delete node.values;
      }
      if (op.preset !== undefined) {
        if (node.kind) throw new BoardError("only a page has settings of its own (a preset)", 1);
        const preset = checkValues(op.preset);
        if (Object.keys(preset).length) node.preset = preset;
        else delete node.preset;
      }
      if (op.src !== undefined) {
        if (isText) throw new BoardError("a text node has no src", 1);
        checkSrc(op.src, op.root);
        node.src = op.src;
        if (op.root) node.root = op.root;
        else delete node.root;
        // The file is here: the placeholder is ready (unless the op sets a state itself).
        if (op.state === undefined) {
          delete node.state;
          delete node.error;
        }
      }
      if (op.state !== undefined) {
        if (isText) throw new BoardError("a text node cannot be a placeholder", 1);
        if (op.state === null) {
          if (!node.src) throw new BoardError("a placeholder needs a src before it stops being one: pass --src", 1);
          delete node.state;
          delete node.error;
        } else if (op.state === "failed") {
          node.state = "failed";
          node.error = str(op.error, "error", MAX.error) || "failed";
        } else if (op.state === "pending") {
          node.state = "pending";
          delete node.error;
        } else throw new BoardError('state must be "pending", "failed" or none', 1);
      }
      if (op.title !== undefined) node.title = str(op.title, "title", MAX.title) || node.title;
      if (op.meta !== undefined) node.meta = { ...node.meta, ...checkMeta(op.meta) };
      const wasTitle = isTitle(node);
      if (op.text !== undefined) {
        if (!isText) throw new BoardError("only a text node has text", 1);
        const note = op.style === "note" || (op.style === undefined && node.style === "note");
        const text = str(op.text, "text", note ? MAX.note : MAX.text);
        if (!text) throw new BoardError("the text is empty", 1);
        // A name made from the old text follows the new one; a name someone gave stays.
        if (op.title === undefined && node.title === textTitle(node.text ?? "")) node.title = textTitle(text);
        node.text = text;
      }
      if (op.caption !== undefined) {
        if (isText || node.kind === "sketch") throw new BoardError(`a ${node.kind} node has no caption (a note is text itself)`, 1);
        const caption = str(op.caption, "caption", MAX.caption);
        if (caption) node.caption = caption;
        else delete node.caption;
      }
      if (op.style !== undefined) {
        if (!isText) throw new BoardError("only a text node has a style", 1);
        if (op.style !== "title" && op.style !== "note") throw new BoardError('style must be "title" or "note"', 1);
        node.style = op.style;
      }
      if (op.size !== undefined) {
        if (!isTitle(node)) throw new BoardError("only a title has a size (s…xxl); a page or an image takes --size desktop|tablet|mobile|WxH", 1);
        node.size = textSize(op.size);
        if (node.size === "m") delete node.size;
      }
      if (wasTitle && !isTitle(node)) {
        delete node.size;
        node.w = noteWidth(node.text ?? ""); // a title that becomes a note gets a note's width
      }
      if (op.brief !== undefined) node.brief = str(op.brief, "brief", MAX.brief) || undefined;
      if (op.agent !== undefined) node.agent = str(op.agent, "agent", MAX.agent) || undefined;
      if (!node.brief) delete node.brief;
      if (!node.agent) delete node.agent;

      // A wired pair stays on one page: the partner goes too, at its own place. With
      // several pages on one settings node, all of them.
      let partners: BoardNode[] = [];
      if (op.page !== undefined) {
        const to = getPage(board, op.page).id;
        partners = to === node.page ? [] : partnersOf(board, node);
        node.page = to;
        for (const p of partners) p.page = to;
      }
      const x = num(op.x, "x");
      const y = num(op.y, "y");
      const w = num(op.w, "w");
      const h = num(op.h, "h");
      if (x !== undefined) node.x = x;
      if (y !== undefined) node.y = y;
      if (w !== undefined) node.w = Math.max(MIN_W, w);
      if (h !== undefined) node.h = Math.max(MIN_H, h);
      // A note's measured height (an h alone, from the canvas) is not a move: an earlier move made
      // online with the owner link must still win over it.
      const measured = (isNote(node) || node.kind === "settings") && h !== undefined && x === undefined && y === undefined && w === undefined;
      if (!measured && (x !== undefined || y !== undefined || w !== undefined || h !== undefined)) {
        node.movedAt = new Date().toISOString();
      }
      if (isTitle(node)) Object.assign(node, titleBox(node.text ?? "", node.size));
      // A note's height follows its text and width; the canvas writes the measured one (an h alone).
      else if (isNote(node) && h === undefined && (op.text !== undefined || w !== undefined || (wasTitle && op.style === "note")))
        node.h = noteHeight(node.text ?? "", node.w);
      if (waited && node.src && node.state === undefined && (op.src !== undefined || op.state === null)) node.readyAt = new Date().toISOString();
      return { node, ...(partners.length ? { partner: partners[0], partners } : {}) };
    }

    case "copy": {
      if (!root) throw new BoardError("a copy needs the project folder", 1);
      if (!Array.isArray(op.items) || !op.items.length || op.items.length > MAX_COPY) throw new BoardError(`copy takes 1 to ${MAX_COPY} nodes`, 1);
      const page = op.page !== undefined && op.page !== null ? getPage(board, op.page).id : undefined;
      const same = Boolean(op.same && !copySource);
      const now = new Date().toISOString();
      const origNodes = [...(copySource?.board ?? board).nodes];
      const origEdges = readEdges(copySource?.board ?? board);
      const nodes: BoardNode[] = [];
      const edges: Edge[] = [];
      const files: [string, string][] = [];
      const sketches: [string, string][] = [];
      const taken = new Set<string>();
      // Explicit settings items keep their exact pasted coordinates regardless of selection order.
      const explicitSettings = new Map<string, Extract<Op, { op: "copy" }>["items"][number]>();
      for (const item of op.items) {
        const from = origNodes.find((n) => n.id === item?.id);
        if (from?.kind === "settings" && !explicitSettings.has(from.id)) explicitSettings.set(from.id, item);
      }
      const copiedPairs: { origTarget: BoardNode; newTarget: BoardNode; explicitPos: boolean }[] = [];
      for (let i = 0; i < op.items.length; i++) {
        const item = op.items[i];
        // A node removed since the ⌘C, or a placeholder (it waits for an agent's file): skipped.
        const from = origNodes.find((n) => n.id === item?.id);
        // Settings nodes are copied in the second pass alongside their wired page copy.
        if (!from || from.state !== undefined || from.kind === "settings") continue;
        // One page at another width: the same file, so an edit shows in every width; only file nodes.
        if (same && !from.src) continue;
        const node: BoardNode = { id: newId(board), page: page ?? (copySource ? board.pages[0].id : from.page), title: from.title, x: 0, y: 0, w: from.w, h: from.h, createdAt: now };
        for (const k of ["kind", "src", "root", "text", "style", "caption", "size"] as const) if (from[k] !== undefined) Object.assign(node, { [k]: from[k] });
        if (from.meta !== undefined) node.meta = structuredClone(from.meta);
        // A settings clone's own values go with it (a copy at another width, ⌘C ⌘V): it keeps its look.
        if (from.preset !== undefined) node.preset = { ...from.preset };
        if (same) {
          node.w = Math.min(4000, Math.max(MIN_W, num(item.w, "w") ?? from.w));
          node.h = Math.min(4000, Math.max(MIN_H, num(item.h, "h") ?? from.h));
          node.title = `${from.title.replace(/ · \d+$/, "")} · ${node.w}`;
        }
        if (item.preset !== undefined) {
          if (from.kind) throw new BoardError("only a page has settings of its own (a preset)", 1);
          const preset = checkValues(item.preset);
          if (Object.keys(preset).length) node.preset = preset;
          else delete node.preset;
        }
        if (item.title !== undefined) node.title = str(item.title, "title", MAX.title) || node.title;
        if (item.caption !== undefined) {
          const caption = str(item.caption, "caption", MAX.caption);
          if (caption) node.caption = caption;
          else delete node.caption;
        }
        if (copySource) {
          if (from.src && !/^https?:\/\//i.test(from.src)) {
            const staged = copySource.srcByItem.get(i);
            if (!staged) continue;
            checkSrc(staged);
            node.src = staged;
            delete node.root;
          }
        } else {
          const file = same ? null : copyTarget(root, board, from, taken);
          if (file) {
            // A name the board made from the file follows the new file; a name the user gave stays.
            if (from.title === defaultTitle(from.src!) && item.title === undefined) node.title = defaultTitle(file.src);
            node.src = file.src;
            files.push([file.from, file.to]);
          }
        }
        if (from.kind === "sketch") sketches.push([from.id, node.id]);
        let x = num(item.x, "x");
        let y = num(item.y, "y");
        const explicitPos = x !== undefined && y !== undefined;
        if (x === undefined || y === undefined) {
          const onPage = board.nodes.filter((n) => n.page === node.page);
          const near = copySource || from.page !== node.page ? null : same ? (slotBeside(onPage, from, node.w, node.h) ?? slotNear(onPage, from, node.w, node.h)) : slotNear(onPage, from, node.w, node.h);
          const slot = near ?? nextSlot(onPage, node.w, node.h, false);
          x ??= slot.x;
          y ??= slot.y;
        }
        node.x = x;
        node.y = y;
        board.nodes.push(node);
        nodes.push(node);
        if (!same && canWireSettings(node)) copiedPairs.push({ origTarget: from, newTarget: node, explicitPos });
      }
      // Copy wired settings nodes along with their copied HTML pages (both when copied together
      // and when copying a wired page alone, on the same page or across pages; never on `same: true` clones).
      // Pages that share a settings node share its copy too; a page copied twice at once gets one for each.
      const shared = new Map<string, { node: BoardNode; pages: Set<string> }>();
      for (const { origTarget, newTarget, explicitPos } of copiedPairs) {
        const origEdge = origEdges.find((e) => e.target === origTarget.id && origNodes.some((n) => n.id === e.source && n.kind === "settings"));
        if (!origEdge) continue;
        const origSettings = origNodes.find((n) => n.id === origEdge.source);
        if (!origSettings) continue;
        const had = shared.get(origSettings.id);
        if (had && had.node.page === newTarget.page && !had.pages.has(origTarget.id)) {
          had.pages.add(origTarget.id);
          edges.push(wire(board, had.node, newTarget));
          continue;
        }
        const explicit = explicitSettings.get(origSettings.id);
        if (explicit) explicitSettings.delete(origSettings.id);
        const sNode: BoardNode = {
          id: newId(board),
          page: newTarget.page,
          kind: "settings",
          title: origSettings.title,
          x: 0,
          y: 0,
          w: origSettings.w,
          h: origSettings.h,
          createdAt: now,
        };
        if (origSettings.values && Object.keys(origSettings.values).length) sNode.values = { ...origSettings.values };
        if (origSettings.meta !== undefined) sNode.meta = structuredClone(origSettings.meta);
        let sx = explicit ? num(explicit.x, "x") : undefined;
        let sy = explicit ? num(explicit.y, "y") : undefined;
        if (sx === undefined || sy === undefined) {
          const relX = newTarget.x + (origSettings.x - origTarget.x);
          const relY = newTarget.y + (origSettings.y - origTarget.y);
          if (explicitPos) {
            sx ??= relX;
            sy ??= relY;
          } else {
            const onPage = board.nodes.filter((n) => n.page === newTarget.page);
            const hits = (cx: number, cy: number) =>
              onPage.some((n) => n.x < cx + sNode.w + GAP && cx < n.x + n.w + GAP && n.y < cy + sNode.h + GAP && cy - 40 < n.y + n.h + GAP);
            if (!hits(relX, relY)) {
              sx ??= relX;
              sy ??= relY;
            } else {
              const left = { x: newTarget.x - sNode.w - GAP * 2, y: newTarget.y };
              const slot = hits(left.x, left.y) ? slotUnder(onPage, newTarget, sNode.h, false) : left;
              sx ??= slot.x;
              sy ??= slot.y;
            }
          }
        }
        sNode.x = sx;
        sNode.y = sy;
        board.nodes.push(sNode);
        nodes.push(sNode);
        shared.set(origSettings.id, { node: sNode, pages: new Set([origTarget.id]) });
        edges.push(wire(board, sNode, newTarget));
      }
      if (!nodes.length) throw new BoardError("nothing to copy: the nodes were removed, are placeholders that wait for their file, or are settings nodes without their wired page", 1);
      return { nodes, ...(edges.length ? { edges } : {}), files, sketches };
    }

    case "move": {
      if (!Array.isArray(op.ids) || !op.ids.length || op.ids.length > MAX_COPY) throw new BoardError(`move takes 1–${MAX_COPY} node ids`, 1);
      if (new Set(op.ids).size !== op.ids.length) throw new BoardError("a node id is given twice", 1);
      const ref = getNode(board, op.under);
      if (op.ids.includes(ref.id)) throw new BoardError(`${ref.id} cannot go under itself`, 1);
      // To another page, the wired nodes left out go in the row too: a settings node left of its pages.
      const moving: BoardNode[] = [];
      for (const n of op.ids.map((id) => getNode(board, id))) {
        const along = n.page === ref.page ? [] : partnersOf(board, n).filter((p) => p.id !== ref.id && !op.ids.includes(p.id) && !moving.includes(p));
        moving.push(...along.filter((p) => goesFirst(p, n)), n, ...along.filter((p) => !goesFirst(p, n)));
      }
      if (moving.length > MAX_COPY) throw new BoardError(`move takes 1–${MAX_COPY} nodes, their wired nodes too`, 1);
      const rest = board.nodes.filter((n) => n.page === ref.page && !moving.includes(n));
      const tall = (n: BoardNode) => n.h + footOf(n);
      // One row, in lines when it would pass MAX_ROW_W (a line under a line: one gap, as nextSlot).
      const lines = wrapLines(moving);
      const lineH = lines.map((l) => Math.max(...l.map(tall)));
      const blockH = lineH.reduce((a, h) => a + h, 0) + GAP * (lines.length - 1);
      const slot = slotUnder(rest, ref, blockH, moving.every(isTitle));
      const pushed = slot.push && pushDown(rest, slot.push, ref.page);
      const now = new Date().toISOString();
      let y = slot.y;
      lines.forEach((l, i) => {
        let x = slot.x;
        for (const n of l) {
          Object.assign(n, { page: ref.page, x, y, movedAt: now });
          x += n.w + GAP;
        }
        y += lineH[i] + GAP;
      });
      return { nodes: moving, ...(pushed ? { pushed } : {}) };
    }

    case "move-page": {
      if (!Array.isArray(op.ids) || !op.ids.length || op.ids.length > MAX_COPY) throw new BoardError(`move-page takes 1–${MAX_COPY} node ids`, 1);
      if (new Set(op.ids).size !== op.ids.length) throw new BoardError("a node id is given twice", 1);
      const to = getPage(board, op.page).id;
      const moving: BoardNode[] = [];
      for (const n of op.ids.map((id) => getNode(board, id))) {
        if (n.page === to) continue;
        const along = partnersOf(board, n).filter((p) => p.page !== to && !op.ids.includes(p.id) && !moving.includes(p));
        moving.push(...along.filter((p) => goesFirst(p, n)));
        if (!moving.includes(n)) moving.push(n);
        moving.push(...along.filter((p) => !goesFirst(p, n)));
      }
      if (!moving.length) throw new BoardError("nothing to move to that page", 1);
      if (moving.length > MAX_COPY) throw new BoardError(`move-page takes 1–${MAX_COPY} nodes, their wired nodes too`, 1);
      const rest = board.nodes.filter((n) => n.page === to && !moving.includes(n));
      const tall = (n: BoardNode) => n.h + footOf(n);
      const minX = Math.min(...moving.map((n) => n.x));
      const minY = Math.min(...moving.map((n) => n.y));
      const maxX = Math.max(...moving.map((n) => n.x + n.w));
      const maxY = Math.max(...moving.map((n) => n.y + tall(n)));
      const groupW = maxX - minX;
      const groupH = maxY - minY;
      const now = new Date().toISOString();
      const moved: NonNullable<Applied["moved"]> = [];
      if (moving.length === 1 || groupW <= MAX_ROW_W) {
        const slot = nextSlot(rest, groupW, groupH, moving.length === 1 && isTitle(moving[0]), false);
        for (const n of moving) {
          const from = { page: n.page, x: n.x, y: n.y };
          const x = Math.round(slot.x + (n.x - minX));
          const y = Math.round(slot.y + (n.y - minY));
          Object.assign(n, { page: to, x, y, movedAt: now });
          moved.push({ id: n.id, from, to: { page: to, x, y } });
        }
      } else {
        const lines = wrapLines(moving);
        const lineH = lines.map((l) => Math.max(...l.map(tall)));
        const blockW = Math.max(...lines.map((l) => l.reduce((a, n) => a + n.w, 0) + GAP * (l.length - 1)));
        const blockH = lineH.reduce((a, h) => a + h, 0) + GAP * (lines.length - 1);
        const slot = nextSlot(rest, blockW, blockH, moving.every(isTitle), false);
        let y = slot.y;
        lines.forEach((l, i) => {
          let x = slot.x;
          for (const n of l) {
            const from = { page: n.page, x: n.x, y: n.y };
            const rx = Math.round(x);
            const ry = Math.round(y);
            Object.assign(n, { page: to, x: rx, y: ry, movedAt: now });
            moved.push({ id: n.id, from, to: { page: to, x: rx, y: ry } });
            x += n.w + GAP;
          }
          y += lineH[i] + GAP;
        });
      }
      // Move to the end of board.nodes so sequential drops chain neatly in nextSlot and show on top of the folder preview.
      const set = new Set(moving);
      board.nodes = [...board.nodes.filter((n) => !set.has(n)), ...moving];
      return { nodes: moving, moved };
    }

    case "rm": {
      const i = board.nodes.findIndex((n) => n.id === op.id);
      if (i < 0) throw new BoardError(`no node with id ${op.id}`, 2);
      return { node: board.nodes.splice(i, 1)[0] };
    }

    case "cover-add": {
      const node = getNode(board, op.id);
      if (node.kind === "text" || node.kind === "settings") throw new BoardError("a title, a note or a settings node has no picture: a cover is a page, an image, a video or a sketch", 1);
      if (node.state !== undefined) throw new BoardError(`node ${node.id} is a placeholder: it has no picture yet`, 1);
      // Added again = the newest again (no second entry).
      const cover = readCover(board).filter((c) => c.id !== node.id);
      cover.push({ id: node.id, at: new Date().toISOString() });
      const dropped = cover.splice(0, Math.max(0, cover.length - MAX_COVER)).map((c) => c.id);
      board.cover = cover;
      return { node, cover, ...(dropped.length ? { dropped } : {}) };
    }

    case "cover-rm": {
      const was = readCover(board);
      if (!was.some((c) => c.id === op.id)) throw new BoardError(`node ${op.id} is not on the cover`, 2);
      const cover = was.filter((c) => c.id !== op.id);
      if (cover.length) board.cover = cover;
      else delete board.cover;
      return { cover, node: board.nodes.find((n) => n.id === op.id) };
    }

    case "page-add": {
      const title = str(op.title, "title", MAX.pageTitle);
      if (!title) throw new BoardError("the page title is empty", 1);
      let id: string;
      if (op.id !== undefined) {
        if (typeof op.id !== "string" || !PAGE_ID.test(op.id)) throw new BoardError("a page id is a-z, 0-9 and -, up to 40 characters", 1);
        if (board.pages.some((p) => p.id === op.id)) throw new BoardError(`page ${op.id} exists`, 1);
        id = op.id;
      } else {
        // A title with no Latin letters (Cyrillic, for example) gives an empty slug: use a random id.
        const base = slug(title) || "p-" + crypto.randomBytes(3).toString("hex");
        // A removed page leaves its canvas comments: a new page with its title is another page, so it gets another id
        //.
        const taken = commentedPages(root);
        id = base;
        for (let i = 2; board.pages.some((p) => p.id === id) || taken.has(id); i++) id = `${base}-${i}`;
      }
      const page: Page = { id, title };
      if (op.folder !== undefined && op.folder !== "") {
        if (!(board.folders ?? []).some((f) => f.id === op.folder)) throw new BoardError(`no folder with id ${op.folder}`, 2);
        page.folder = op.folder;
      }
      board.pages.push(page);
      if (board.folders?.length && board.pageOrder) {
        if (!page.folder) {
          board.pageOrder = [...board.pageOrder, pageKey(page.id)];
        } else {
          const synced = applyTopOrderToLists(board.pages, board.folders, board.pageOrder);
          board.pages = synced.pages;
          board.folders = synced.folders;
        }
      }
      return { page };
    }

    case "page-set": {
      const page = getPage(board, op.id);
      const hasFolders = Boolean(board.folders?.length);
      const prevOrder = hasFolders ? (normalizePageOrder(board.pages, board.folders!, board.pageOrder) ?? defaultTopOrder(board.pages, board.folders!)) : null;
      const wasFolder = page.folder;
      const wasArchived = Boolean(page.archived);
      if (op.title !== undefined) {
        page.title = str(op.title, "title", MAX.pageTitle) || page.title;
      }
      const index = num(op.index, "index");
      if (index !== undefined) {
        board.pages.splice(board.pages.indexOf(page), 1);
        board.pages.splice(Math.max(0, Math.min(board.pages.length, index)), 0, page);
      }
      if (op.archived !== undefined) {
        if (typeof op.archived !== "boolean") throw new BoardError("archived must be true or false", 1);
        if (op.archived && !page.archived && !board.pages.some((p) => p !== page && !p.archived))
          throw new BoardError("the last page that is not archived cannot be archived", 1);
        if (op.archived) page.archived = true;
        else delete page.archived;
      }
      if (op.folder !== undefined) {
        if (op.folder === null || op.folder === "") {
          delete page.folder;
        } else {
          if (typeof op.folder !== "string" || !(board.folders ?? []).some((f) => f.id === op.folder)) {
            throw new BoardError(`no folder with id ${op.folder}`, 2);
          }
          page.folder = op.folder;
        }
      }
      const topIndex = num(op.topIndex, "topIndex");
      if (hasFolders && prevOrder) {
        const key = pageKey(page.id);
        if (topIndex !== undefined && !page.folder && !page.archived) {
          const cur = prevOrder.indexOf(key);
          if (cur >= 0) prevOrder.splice(cur, 1);
          prevOrder.splice(Math.max(0, Math.min(prevOrder.length, topIndex)), 0, key);
          board.pageOrder = prevOrder;
          const synced = applyTopOrderToLists(board.pages, board.folders!, prevOrder);
          board.pages = synced.pages;
          board.folders = synced.folders;
        } else if (op.folder !== undefined) {
          if (page.folder) {
            const cur = prevOrder.indexOf(key);
            if (cur >= 0) prevOrder.splice(cur, 1);
            board.pageOrder = prevOrder;
            const synced = applyTopOrderToLists(board.pages, board.folders!, prevOrder);
            board.pages = synced.pages;
            board.folders = synced.folders;
          } else if (wasFolder && !page.archived) {
            const cur = prevOrder.indexOf(key);
            if (cur >= 0) prevOrder.splice(cur, 1);
            const fAt = prevOrder.indexOf(folderKey(wasFolder));
            if (fAt >= 0) prevOrder.splice(fAt + 1, 0, key);
            else prevOrder.push(key);
            board.pageOrder = prevOrder;
            const synced = applyTopOrderToLists(board.pages, board.folders!, prevOrder);
            board.pages = synced.pages;
            board.folders = synced.folders;
          }
        } else if (op.archived !== undefined) {
          if (page.archived && !wasArchived) {
            const cur = prevOrder.indexOf(key);
            if (cur >= 0) prevOrder.splice(cur, 1);
            if (board.pageOrder || (wasFolder && !board.pages.some((p) => !p.archived && p.folder === wasFolder))) {
              board.pageOrder = prevOrder;
            }
          } else if (!page.archived && wasArchived && board.pageOrder && !page.folder) {
            if (!prevOrder.includes(key)) prevOrder.push(key);
            board.pageOrder = prevOrder;
          }
        } else if (index !== undefined && !page.folder && !page.archived && board.pageOrder) {
          const cur = prevOrder.indexOf(key);
          if (cur >= 0) prevOrder.splice(cur, 1);
          const pos = board.pages.indexOf(page);
          let beforeKey: string | null = null;
          for (let i = pos + 1; i < board.pages.length; i++) {
            const next = board.pages[i];
            if (next.archived) continue;
            beforeKey = next.folder ? folderKey(next.folder) : pageKey(next.id);
            break;
          }
          const at = beforeKey ? prevOrder.indexOf(beforeKey) : -1;
          if (at >= 0) prevOrder.splice(at, 0, key);
          else prevOrder.push(key);
          board.pageOrder = prevOrder;
        }
      }
      return { page };
    }

    case "folder-add": {
      const name = str(op.name, "name", MAX.pageTitle);
      if (!name) throw new BoardError("the folder name is empty", 1);
      const list = board.folders ?? [];
      let id: string;
      if (op.id !== undefined) {
        if (typeof op.id !== "string" || !PAGE_ID.test(op.id)) throw new BoardError("a folder id is a-z, 0-9 and -, up to 40 characters", 1);
        if (list.some((f) => f.id === op.id)) throw new BoardError(`folder ${op.id} exists`, 1);
        id = op.id;
      } else {
        const base = `f-${slug(name) || crypto.randomBytes(3).toString("hex")}`.slice(0, 36);
        id = base;
        for (let i = 2; list.some((f) => f.id === id); i++) id = `${base}-${i}`;
      }
      const folder: PageFolder = { id, name };
      board.folders = [...list, folder];
      if (board.pageOrder) board.pageOrder = [...board.pageOrder, folderKey(folder.id)];
      return { folder };
    }

    case "folder-set": {
      const list = board.folders ?? [];
      const folder = list.find((f) => f.id === op.id);
      if (!folder) throw new BoardError(`no folder with id ${op.id}`, 2);
      if (op.name !== undefined) {
        folder.name = str(op.name, "name", MAX.pageTitle) || folder.name;
      }
      const topIndex = num(op.topIndex, "topIndex");
      if (topIndex !== undefined) {
        const order = normalizePageOrder(board.pages, list, board.pageOrder) ?? defaultTopOrder(board.pages, list);
        const key = folderKey(folder.id);
        const cur = order.indexOf(key);
        if (cur >= 0) order.splice(cur, 1);
        order.splice(Math.max(0, Math.min(order.length, topIndex)), 0, key);
        board.pageOrder = order;
        const synced = applyTopOrderToLists(board.pages, list, order);
        board.pages = synced.pages;
        board.folders = synced.folders;
        return { folder };
      }
      const index = num(op.index, "index");
      if (index !== undefined) {
        list.splice(list.indexOf(folder), 1);
        list.splice(Math.max(0, Math.min(list.length, index)), 0, folder);
      }
      const pageIndex = num(op.pageIndex, "pageIndex");
      if (pageIndex !== undefined) {
        const kids = board.pages.filter((p) => p.folder === folder.id);
        if (kids.length) {
          const rest = board.pages.filter((p) => p.folder !== folder.id);
          const clamped = Math.max(0, Math.min(rest.length, pageIndex));
          rest.splice(clamped, 0, ...kids);
          board.pages = rest;
        }
        if (board.pageOrder || !kids.length) {
          const order = normalizePageOrder(board.pages, list, board.pageOrder) ?? defaultTopOrder(board.pages, list);
          const key = folderKey(folder.id);
          const cur = order.indexOf(key);
          if (cur >= 0) order.splice(cur, 1);
          const restPages = board.pages.filter((p) => p.folder !== folder.id);
          const clamped = Math.max(0, Math.min(restPages.length, pageIndex));
          let beforeKey: string | null = null;
          for (let i = clamped; i < restPages.length; i++) {
            const next = restPages[i];
            if (next.archived) continue;
            beforeKey = next.folder ? folderKey(next.folder) : pageKey(next.id);
            break;
          }
          const at = beforeKey ? order.indexOf(beforeKey) : -1;
          if (at >= 0) order.splice(at, 0, key);
          else order.push(key);
          board.pageOrder = order;
        }
      }
      return { folder };
    }

    case "folder-rm": {
      const list = board.folders ?? [];
      const idx = list.findIndex((f) => f.id === op.id);
      if (idx < 0) throw new BoardError(`no folder with id ${op.id}`, 2);
      const activeKids = board.pages.filter((p) => !p.archived && p.folder === op.id).map((p) => pageKey(p.id));
      const [folder] = list.splice(idx, 1);
      if (!list.length) {
        delete board.folders;
        delete board.pageOrder;
      } else if (board.pageOrder) {
        const key = folderKey(folder.id);
        const at = board.pageOrder.indexOf(key);
        if (at >= 0) board.pageOrder.splice(at, 1, ...activeKids);
        else board.pageOrder.push(...activeKids);
      }
      for (const p of board.pages) {
        if (p.folder === folder.id) delete p.folder;
      }
      return { folder };
    }

    case "page-rm": {
      const page = getPage(board, op.id);
      if (board.pages.length === 1) throw new BoardError("the last page cannot be removed", 1);
      if (!page.archived && !board.pages.some((p) => p !== page && !p.archived))
        throw new BoardError("the last page that is not archived cannot be removed", 1);
      const n = board.nodes.filter((x) => x.page === page.id).length;
      if (n && op.nodes !== true) throw new BoardError(`page "${page.title}" has ${n} nodes: move or remove them first, or remove them with it (--nodes)`, 1);
      const hasFolders = Boolean(board.folders?.length);
      const prevOrder = hasFolders ? (normalizePageOrder(board.pages, board.folders!, board.pageOrder) ?? defaultTopOrder(board.pages, board.folders!)) : null;
      const wasFolder = page.folder;
      // As a node rm does, per node: the entries go; the files, comments and sketches stay on disk.
      for (let i = board.nodes.length - 1; i >= 0; i--) {
        if (board.nodes[i].page === page.id) board.nodes.splice(i, 1);
      }
      board.pages.splice(board.pages.indexOf(page), 1);
      if (hasFolders && prevOrder) {
        const cur = prevOrder.indexOf(pageKey(page.id));
        if (cur >= 0) prevOrder.splice(cur, 1);
        if (board.pageOrder || (wasFolder && !board.pages.some((p) => !p.archived && p.folder === wasFolder))) {
          board.pageOrder = prevOrder;
        }
      }
      return { page };
    }

    case "edge-add": {
      const source = getNode(board, op.source);
      const edges = wireAll(board, source, op.target);
      return { edge: edges[0], edges, node: source };
    }

    case "edge-rm": {
      const edges = readEdges(board);
      const edge = edges.find((e) => e.id === op.id);
      if (!edge) throw new BoardError(`no edge with id ${op.id}`, 2);
      board.edges = edges.filter((e) => e !== edge);
      return { edge };
    }

    default:
      throw new BoardError(`unknown op: ${(op as { op?: string })?.op}`, 1);
  }
}

// ---- the settings node (src/settings.ts) ----

export const SETTINGS_W = 288;
/** A local HTML file: the classic target a settings node can change (its frame gets the script). */
export const isHtmlNode = (n: BoardNode) => !n.kind && n.state === undefined && !!n.src && !/^https?:\/\//i.test(n.src) && /\.html?$/i.test(n.src);
const canWireSettings = (n: BoardNode) => isHtmlNode(n);

/** Why source → target cannot be a wire, or null when it can. */
function noWire(board: Board, source: BoardNode, target: BoardNode): string | null {
  const kind = edgeKind(source, target);
  if (kind !== "settings") return `${source.id} is not a settings node: no wire starts there`;
  if (!canWireSettings(target)) return `${target.id} is not a local HTML page: a settings node changes an HTML page only (never a picture, a URL, a note or a sketch)`;
  if (source.id === target.id) return `${source.id} cannot be wired to itself`;
  if (source.page !== target.page) return `${source.id} and ${target.id} are on different pages`;
  const all = edgesOf(board, kind);
  if (all.some((e) => e.source === source.id && e.target === target.id)) return `${target.id} is wired to ${source.id} already`;
  if (all.filter((e) => e.source === source.id).length >= MAX_WIRES) return `a settings node takes at most ${MAX_WIRES} pages`;
  const other = all.find((e) => e.target === target.id);
  if (other) return `${target.id} has a settings node already (${other.source}): one per page`;
  return null;
}

/** The wire source → target (checked); it goes into board.edges. */
function wire(board: Board, source: BoardNode, target: BoardNode): Edge {
  const why = noWire(board, source, target);
  if (why) throw new BoardError(why, 1);
  const edges = readEdges(board);
  let id: string;
  do id = "e_" + crypto.randomBytes(3).toString("hex");
  while (edges.some((e) => e.id === id));
  const edge = { id, source: source.id, target: target.id, page: source.page };
  board.edges = [...edges, edge];
  return edge;
}

/** At most this many pages on one settings node: all of them run live while a control moves. */
const MAX_WIRES = 12;

/** The wires source → each target. An error leaves the board as it was: apply() writes nothing. */
function wireAll(board: Board, source: BoardNode, target: unknown): Edge[] {
  const ids = Array.isArray(target) ? target : [target];
  if (!ids.length || ids.some((id) => typeof id !== "string")) throw new BoardError("a wire needs the id of the page (target)", 1);
  if (new Set(ids).size !== ids.length) throw new BoardError("a node id is given twice", 1);
  return ids.map((id) => wire(board, source, getNode(board, id)));
}

/**
 * Op add, kind "settings": the node left of its page (else a row under it) and its wire, in one write.
 * `target` may be several pages: the node goes next to the first.
 */
function addSettings(board: Board, op: Extract<Op, { op: "add" }>): Touched {
  if (op.target === undefined) throw new BoardError("a settings node needs the HTML node it changes (target)", 1);
  if (op.src !== undefined || op.text !== undefined || op.state !== undefined || op.caption !== undefined) throw new BoardError("a settings node has no src, text, state or caption", 1);
  const target = getNode(board, Array.isArray(op.target) ? op.target[0] : op.target);
  if (!canWireSettings(target)) throw new BoardError(`${target.id} is not a local HTML page: a settings node changes an HTML page only`, 1);
  if (settingsOf(board, target.id)) throw new BoardError(`${target.id} has a settings node already: one per page`, 1);
  const node: BoardNode = {
    id: newId(board),
    page: target.page,
    kind: "settings",
    title: str(op.title, "title", MAX.title) || "Settings",
    x: 0,
    y: 0,
    w: Math.max(MIN_W, num(op.w, "w") ?? SETTINGS_W),
    h: Math.max(MIN_H, num(op.h, "h") ?? 300),
    createdAt: new Date().toISOString(),
  };
  if (op.meta !== undefined) node.meta = checkMeta(op.meta);
  let x = num(op.x, "x");
  let y = num(op.y, "y");
  let pushed: Touched["pushed"];
  if (x === undefined || y === undefined) {
    const onPage = board.nodes.filter((n) => n.page === target.page);
    // Left of its page, the middles level (the wire is straight); a row under it when that is taken.
    const left = { x: target.x - node.w - GAP * 2, y: target.y };
    const box = { x: left.x, y: left.y - 40, w: node.w, h: node.h + 40 };
    const taken = onPage.some((n) => n.x < box.x + box.w + GAP && box.x < n.x + n.w + GAP && n.y < box.y + box.h + GAP && box.y < n.y + n.h + GAP);
    const slot: Slot = taken ? slotUnder(onPage, target, node.h, false) : left;
    pushed = slot.push && pushDown(onPage, slot.push, target.page);
    x ??= slot.x;
    y ??= slot.y;
  }
  node.x = x;
  node.y = y;
  board.nodes.push(node);
  const edges = wireAll(board, node, op.target);
  return { node, edge: edges[0], edges, ...(pushed ? { pushed } : {}) };
}

/** At most this many values (and so controls) on one settings node. */
export const MAX_VALUES = 40;
/** A settings node's values from the canvas: a small object of names → number, short text or yes/no. */
function checkValues(v: unknown): NonNullable<BoardNode["values"]> {
  if (v === null) return {};
  if (typeof v !== "object" || Array.isArray(v)) throw new BoardError("values must be an object", 1);
  const out: NonNullable<BoardNode["values"]> = {};
  const entries = Object.entries(v as Record<string, unknown>);
  if (entries.length > MAX_VALUES) throw new BoardError(`at most ${MAX_VALUES} values`, 1);
  for (const [k, x] of entries) {
    if (!/^[A-Za-z][\w-]{0,40}$/.test(k)) throw new BoardError(`value name ${JSON.stringify(k).slice(0, 50)} is not a param name`, 1);
    if (typeof x === "boolean" || (typeof x === "number" && Number.isFinite(x)) || (typeof x === "string" && x.length <= 64 && !x.includes("\0"))) out[k] = x;
    else throw new BoardError(`value ${k} must be a number, a short text or true/false`, 1);
  }
  return out;
}

/**
 * One board per repo: copy another board — its pages,
 * nodes, sketches and comments — into this one as new pages. Node ids are new; a project file
 * keeps pointing at the same file (its path is made relative to this project, or absolute when
 * it is outside). The other board is not changed: remove it yourself when you no longer need it.
 */
export async function importBoard(root: string, from: string, title?: string): Promise<{ pages: Page[]; nodes: number; comments: number }> {
  checkWritable(root);
  const src = path.resolve(from);
  if (path.resolve(root) === src) throw new BoardError("a board cannot import itself", 1);
  if (!fs.existsSync(boardPaths(src).file)) throw new BoardError(`no board in ${src}`, 2);
  const other = readBoard(src);
  const name = (title ?? path.basename(src)).trim().slice(0, MAX.pageTitle) || "Imported";
  return withLock(root, () => {
    const { board, version } = readFile(root);
    const bp = boardPaths(root);
    refuseMissing(root, version);
    refuseNewer(bp.file, version, BOARD_FORMAT);
    if (version !== null && version < 2 && !fs.existsSync(bp.backup)) {
      fs.copyFileSync(bp.file, bp.backup);
      ensureIgnores(root);
    }
    const pageMap = new Map<string, string>();
    const pages: Page[] = [];
    for (const p of other.pages) {
      const t = (other.pages.length === 1 ? name : `${name} · ${p.title}`).slice(0, MAX.pageTitle);
      const base = slug(t) || "p-" + crypto.randomBytes(3).toString("hex");
      let id = base;
      for (let i = 2; board.pages.some((x) => x.id === id); i++) id = `${base}-${i}`;
      const page: Page = { id, title: t, ...(p.archived ? { archived: true } : {}) };
      board.pages.push(page);
      pages.push(page);
      pageMap.set(p.id, id);
    }
    const idMap = new Map<string, string>();
    for (const n of other.nodes) {
      const id = newId(board);
      idMap.set(n.id, id);
      const copy: BoardNode = { ...n, id, page: pageMap.get(n.page) ?? pages[0].id };
      if (n.src && !/^https?:\/\//i.test(n.src) && !path.isAbsolute(n.src)) {
        const abs = path.join(src, n.src);
        const rel = path.relative(root, abs);
        copy.src = rel.startsWith("..") ? abs : rel.split(path.sep).join("/");
        if (rel.startsWith("..")) copy.root = n.root ?? src;
      }
      if (n.kind === "sketch") {
        for (const ext of [".svg", ".png"]) {
          const f = sketchFile(src, n.id, ext);
          if (fs.existsSync(f)) {
            fs.mkdirSync(sketchesDir(root), { recursive: true });
            fs.copyFileSync(f, sketchFile(root, id, ext));
          }
        }
      }
      board.nodes.push(copy);
    }
    // Their wires, with the new ids.
    for (const e of readEdges(other)) {
      const source = idMap.get(e.source);
      const target = idMap.get(e.target);
      if (!source || !target) continue;
      const page = board.nodes.find((n) => n.id === source)!.page;
      board.edges = [...(board.edges ?? []), { id: "e_" + crypto.randomBytes(3).toString("hex"), source, target, page }];
    }
    // Comments go with their nodes (same lock: every file in .board/ shares it).
    let comments = 0;
    const theirs = path.join(boardPaths(src).dir, "comments.json");
    if (fs.existsSync(theirs)) {
      type Row = { id: string; nodeId?: string; page?: string; kind?: string; nodes?: string[]; pictures?: string[]; files?: string[] };
      const data = JSON.parse(fs.readFileSync(theirs, "utf8")) as { comments?: Row[] };
      const mine = path.join(boardPaths(root).dir, "comments.json");
      const cur = fs.existsSync(mine) ? (JSON.parse(fs.readFileSync(mine, "utf8")) as { version: number; comments: Row[] }) : { version: 1, comments: [] };
      refuseNewer(mine, typeof cur.version === "number" ? cur.version : 1, COMMENTS_FORMAT);
      const taken = new Set(cur.comments.map((c) => c.id));
      for (const c of data.comments ?? []) {
        // On a node: its new id; on the canvas (src/comments.ts pins): its page's new id.
        const nodeId = c.nodeId ? idMap.get(c.nodeId) : undefined;
        const page = !c.nodeId && c.page ? pageMap.get(c.page) : undefined;
        if (!nodeId && !page) continue;
        let id = c.id;
        // A task (t_…) keeps its prefix; its nodes get their new ids (the ones not imported drop out).
        const prefix = c.kind === "task" ? "t_" : "c_";
        while (taken.has(id)) id = prefix + crypto.randomBytes(3).toString("hex");
        taken.add(id);
        const nodes = c.kind === "task" ? { nodes: (c.nodes ?? []).map((x) => idMap.get(x)).filter((x): x is string => Boolean(x)) } : {};
        // The pictures and files the user gave a task (src/taskpics.ts) are files: they go with it.
        const dirOf = (r: string, x: string) => path.join(boardPaths(r).dir, "context", x);
        const pics = [c.pictures, c.files].flatMap((l) => (Array.isArray(l) ? l : [])).filter((f) => /^(p_[0-9a-f]{12}\.\w+|f_[0-9a-f]{12}-[^/\\]+)$/.test(f) && fs.existsSync(path.join(dirOf(src, c.id), f)));
        if (pics.length) fs.mkdirSync(dirOf(root, id), { recursive: true });
        for (const f of pics) fs.copyFileSync(path.join(dirOf(src, c.id), f), path.join(dirOf(root, id), f));
        cur.comments.push(nodeId ? { ...c, id, nodeId } : { ...c, id, page, ...nodes });
        comments++;
      }
      if (comments) writeJsonAtomic(mine, cur);
    }
    writeBoard(root, board);
    return { pages, nodes: other.nodes.length, comments };
  });
}
