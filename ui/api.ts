import type { Stroke } from "./ink";
import { shareEvents, type RawEvent } from "./eventShare";
import type { WatchState } from "../src/working";
import type { AgentRun, PlanStep, SubagentRun, WorkProgress } from "../src/progress-model";
import type { Stopped } from "../src/agent-stream";
import type { PreferenceOp } from "../src/preferences";
export type { AgentRun, PlanStep, SubagentRun, WorkProgress };
import type { FrameState } from "./frameScroll";
import { setPanFull } from "./pan";
import { setCanvasDots } from "./dots";
import { normalizePageOrder } from "../src/page-tree";

// The canvas talks to `freym serve`: one GET for the start state, POST /api/ops
// for drags/resizes/removes, and an SSE stream for changes from any writer.
/** archived: put away in the page list's "Archived" group (src/store.ts); it still opens. */
export type PageFolder = { id: string; name: string };
export type Page = { id: string; title: string; archived?: true; folder?: string };
/** The first page that is not archived (the page to open when nothing else says). */
export const firstActive = (b: { pages: Page[] }): Page => b.pages.find((p) => !p.archived) ?? b.pages[0];
export type TextSize = "s" | "m" | "l" | "xl" | "xxl";
export const TEXT_SIZES: TextSize[] = ["s", "m", "l", "xl", "xxl"];
/** Same shape as src/store.ts. No src = a text node (kind "text") or a placeholder (state). */
export type BoardNode = {
  id: string;
  page: string;
  /** "text" = a title or note; "sketch" = pen strokes on the canvas (sketch/<id>.svg); "settings" = a settings node. */
  kind?: "text" | "sketch" | "settings";
  /** A settings node's unsaved values (name → value). */
  values?: Record<string, number | string | boolean>;
  /** A settings clone's own values (src/store.ts): the canvas posts them to its frame, under a wired node's. */
  preset?: Record<string, number | string | boolean>;
  src?: string;
  root?: string;
  meta?: Record<string, unknown>;
  title: string;
  /** A title: plain text. A note: Markdown (ui/markdown.tsx draws it). */
  text?: string;
  style?: "title" | "note";
  /** A short line under a file node or a placeholder (inline Markdown). */
  caption?: string;
  /** Titles only; none = "m". */
  size?: TextSize;
  state?: "pending" | "failed";
  brief?: string;
  agent?: string;
  error?: string;
  x: number;
  y: number;
  w: number;
  h: number;
  createdAt: string;
  /** When the agent's result came (see src/store.ts); none for the user's uploads. */
  readyAt?: string;
  /** When it last moved (src/store.ts). */
  movedAt?: string;
};
/** The project's cover (src/store.ts): up to 3 nodes, newest last. */
export type CoverEntry = { id: string; at: string };
/** A wire (src/store.ts): a settings node → its page. */
export type Edge = { id: string; source: string; target: string; page: string };
export type Board = { version: 2; pages: Page[]; folders?: PageFolder[]; pageOrder?: string[]; nodes: BoardNode[]; cover?: CoverEntry[]; edges?: Edge[] };

/** A v1 board or one with old sections (a static copy) → v2 in memory, as src/store.ts reads it. */
export function normalize(b: { pages?: Page[]; folders?: unknown; pageOrder?: unknown; nodes: (BoardNode & { section?: unknown })[]; cover?: unknown; edges?: unknown }): Board {
  const pages = b.pages?.length ? b.pages : [{ id: "main", title: "Main" }];
  const ids = new Set(pages.map((p) => p.id));
  const folderIds = new Set<string>();
  const folders: PageFolder[] = [];
  if (Array.isArray(b.folders)) {
    for (const f of b.folders) {
      if (!f || typeof (f as PageFolder).id !== "string" || !(f as PageFolder).id) continue;
      if (folderIds.has((f as PageFolder).id)) continue;
      const name = typeof (f as PageFolder).name === "string" && (f as PageFolder).name.trim() ? (f as PageFolder).name.trim() : (f as PageFolder).id;
      folderIds.add((f as PageFolder).id);
      folders.push({ id: (f as PageFolder).id, name });
    }
  }
  const cleanPages = pages.map((p) => (p.folder && folderIds.has(p.folder) ? p : (({ folder: _drop, ...rest }) => rest)(p)));
  const pageOrder = normalizePageOrder(cleanPages, folders, b.pageOrder);
  const cover = Array.isArray(b.cover) ? (b.cover as CoverEntry[]).filter((c) => c && typeof c.id === "string" && typeof c.at === "string") : [];
  const edges = Array.isArray(b.edges) ? (b.edges as Edge[]).filter((e) => e && typeof e.id === "string" && typeof e.source === "string" && typeof e.target === "string") : [];
  return {
    version: 2,
    pages: cleanPages,
    ...(folders.length ? { folders } : {}),
    ...(pageOrder ? { pageOrder } : {}),
    nodes: b.nodes.map(({ section: _old, ...n }) => (ids.has(n.page) ? n : { ...n, page: cleanPages[0].id })),
    ...(cover.length ? { cover } : {}),
    ...(edges.length ? { edges } : {}),
  };
}
/**
 * snaps: node id → picture URL. `freym serve` sends them (and updates them over SSE);
 * `freym export --snapshots` inlines them. artifactBase is set only by `freym export`.
 */
export type State = {
  board: Board;
  artifactPort: number;
  project: string;
  /** The project's folder on the Mac, home as "~" (freym serve only; never in a copy). */
  folder?: string;
  /** The project's host name label on the one server (freym serve). */
  slug?: string;
  /** The page used last in any canvas of this project (.board/view.json): the start page. */
  view?: string;
  artifactBase?: string;
  snaps?: Record<string, string>;
  /** Nodes whose file is not on this Mac (freym serve; src/storage.ts missingNodes). */
  missing?: string[];
  /** Pages whose picture is old (a resize, an edit; src/snaps.ts stale): live until the new one comes. */
  stale?: string[];
  progress?: Record<string, { text: string; pct?: number; done?: number; total?: number; agent?: string; at: string }>;
  /** Live local agents & subagents detected for this project (src/agent-progress.ts). */
  agents?: AgentRun[];
};
export type Snaps = Record<string, string>;
/** Modes of the canvas that this version does not have. */
export const isStatic: boolean = false;
export const isSite: boolean = false;
export const remoteMode: boolean = false;
/**
 * A node with a picture shows it, and goes live when it is selected, double-clicked or large
 * on screen; a page also when it was used lately or its board page has few pages (src/livepages.ts). `?live=all` = every node live (no pictures); `?live=0` (static copy only) = pages
 */
const liveQ = new URLSearchParams(location.search).get("live");
export const allLive = liveQ === "all";
/** A node at least this wide on screen (CSS px) runs live even when it is not selected. */
export const LIVE_PX = 560;
/**
 * A page whose settings node holds unsaved values runs live only once it is at least this wide
 * on screen (CSS px), unless its settings node is selected or being interacted with.
 */
export const KEPT_PX = 180;
type Geo = { x?: number; y?: number; w?: number; h?: number };
/** The ops the canvas may send (the server's canvasOp() allows only these). */
export type CanvasOp =
  | ({ op: "set"; id: string; title?: string; text?: string; page?: string; size?: TextSize; values?: Record<string, number | string | boolean> | null; preset?: Record<string, number | string | boolean> | null } & Geo)
  | { op: "rm"; id: string }
  /** A node removed from the canvas comes back as it was (⌘Z; ui/history.ts). */
  | { op: "restore"; id: string }
  | ({ op: "add"; kind: "text"; text: string; style?: "title" | "note"; page: string } & Geo)
  | { op: "add"; kind: "sketch"; strokes: Stroke[]; page: string; x: number; y: number }
  | ({ op: "add"; state: "pending"; title?: string; page: string } & Geo)
  | { op: "move-page"; ids: string[]; page: string }
  | { op: "page-add"; title: string; folder?: string }
  | { op: "page-set"; id: string; title?: string; index?: number; topIndex?: number; archived?: boolean; folder?: string | null }
  | { op: "page-rm"; id: string; nodes?: boolean }
  | { op: "folder-add"; name: string }
  | { op: "folder-set"; id: string; name?: string; index?: number; pageIndex?: number; topIndex?: number }
  | { op: "folder-rm"; id: string }
  | { op: "copy"; items: { id: string; x: number; y: number }[]; page: string }
  /** «Clone at width» in a node's «…»: the same file beside it at w × h (no new file). */
  | { op: "copy"; items: { id: string; w: number; h: number }[]; page: string; same: true }
  /** The Mac's «…» on a node: the project's cover (a 4th drops the oldest). */
  | { op: "cover-add" | "cover-rm"; id: string };
export type OpResult = {
  ok: boolean;
  error?: string;
  /** No answer from the board (it is stopped, the Mac is away), or it could not write now (503): the op can go again (⌘Z keeps its step). */
  lost?: true;
  board?: Board;
  node?: BoardNode;
  nodes?: BoardNode[];
  edges?: Edge[];
  page?: Page;
  folder?: PageFolder;
  cover?: CoverEntry[];
  dropped?: string[];
  moved?: { id: string; from: { page: string; x: number; y: number }; to: { page: string; x: number; y: number } }[];
  skipped?: number;
};

export type BoardBackupInfo = {
  available: boolean;
  at: string | null;
  file: string;
  damagedFile: string;
};

export async function getState(): Promise<State> {
  const s: State = await fetch("/api/board").then(async (r) => {
    // `reason` & `backup`: the server's own diagnostics on the Mac only (02B corrupt board recovery).
    if (!r.ok) {
      const body = (await r.json().catch(() => null)) as { error?: string; problem?: string; corrupt?: boolean; file?: string; backup?: BoardBackupInfo } | null;
      throw Object.assign(new Error(`GET /api/board → ${r.status}`), {
        reason: body?.error,
        problem: body?.problem,
        corrupt: Boolean(body?.corrupt),
        file: body?.file,
        backup: body?.backup,
      });
    }
    return r.json();
  });
  return { ...s, board: normalize(s.board), snaps: allLive ? {} : s.snaps };
}

export async function restoreBoardBackup(): Promise<{ ok: boolean; restoredAt?: string; damagedFile?: string; error?: string }> {
  const r = await fetch("/api/board/restore", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }).catch(() => null);
  if (!r) return { ok: false, error: "Could not reach the local server." };
  return (await r.json().catch(() => ({ ok: false, error: "Invalid server response" }))) as { ok: boolean; restoredAt?: string; damagedFile?: string; error?: string };
}

export async function revealBoardFile(folder?: string): Promise<boolean> {
  const r = await fetch("/api/board/reveal", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }).catch(() => null);
  // Where there is no Finder the answer is 200 with `ok: false`.
  return Boolean(r?.ok && (await r.json().catch(() => null))?.ok);
}

/** Why the board gave no answer, in the words of a «Not saved: …» note. */
const noAnswer = (r: Response | null) => (r?.status === 503 ? "the board server is away" : "the board server did not answer");

/**
 * One change of the board. Never throws:
 * the caller shows the error and keeps the words. `leaving`: the tab closes now, the request outlives it.
 */
export async function sendOp(op: CanvasOp, leaving = false): Promise<OpResult> {
  const r = await fetch("/api/ops", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(op),
    ...(leaving ? { keepalive: true } : {}),
  }).catch(() => null);
  const res = ((await r?.json().catch(() => null)) ?? { ok: false, lost: true, error: noAnswer(r) }) as OpResult;
  if (!res.ok && r?.status === 503) res.lost = true; // the board's lock was taken, or board.json is away: nothing was saved
  if (!res.ok) console.warn("board: op failed", op, res.error);
  return res;
}


/** Files the image/video tools, a drop or ⌘V may send: images (+ iPhone HEIC) and videos (MP4, MOV, WebM, M4V). */
export const isImageFile = (f: File) => f.type.startsWith("image/") || /\.(heic|heif)$/i.test(f.name);
export const isVideoFile = (f: File) => f.type.startsWith("video/") || /\.(mp4|webm|mov|m4v)$/i.test(f.name);
export const isMediaFile = (f: File) => isImageFile(f) || isVideoFile(f);

/**
 * An image from this computer → uploads/ in the project + an image node (the server checks the
 * bytes and makes the file name). `at` is in flow coordinates; center = the node's centre goes there.
 */

export async function uploadImage(original: File, at: { page: string; x?: number; y?: number; center?: boolean }): Promise<OpResult> {
  const video = isVideoFile(original);
  const file = original;
  const q = new URLSearchParams({ page: at.page, name: file.name || (video ? "Pasted video" : "Pasted image") });
  if (at.x !== undefined && at.y !== undefined) {
    q.set("x", String(Math.round(at.x)));
    q.set("y", String(Math.round(at.y)));
  }
  if (at.center) q.set("center", "1");
  const contentType = file.type.startsWith("image/") || file.type.startsWith("video/") ? file.type : "application/octet-stream";
  const r = await fetch(`/api/upload?${q}`, {
    method: "POST",
    headers: { "Content-Type": contentType },
    body: file,
  }).catch(() => null);
  if (!r) return { ok: false, error: "the board server did not answer" };
  const res = (await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }))) as OpResult;
  if (!r.ok) console.warn("board: media upload failed", file.name, res.error);
  return res;
}

/** The files of a paste into the task field; none when the clipboard holds words (an app can copy a picture beside them). */
export function pastedFiles(data: DataTransfer | null): File[] {
  const files = Array.from(data?.files ?? []);
  const words = data?.getData("text/plain").trim() ?? "";
  // Finder gives a file's name as words, and a picture of its icon beside it.
  return words ? files.filter((f) => words.split(/[\r\n]+/).includes(f.name)) : files;
}

/** What a drop holds. Read it at once: the browser empties a drop after its event. A folder has no bytes to send. */
export function droppedFiles(data: DataTransfer): { files: File[]; folders: number } {
  const items = Array.from(data.items ?? []).filter((i) => i.kind === "file");
  if (!items.length) return { files: Array.from(data.files), folders: 0 };
  const own = items.filter((i) => !i.webkitGetAsEntry?.()?.isDirectory);
  return { files: own.flatMap((i) => i.getAsFile() ?? []), folders: items.length - own.length };
}

/** On one task, pictures and other files together (src/taskpics.ts TASK_PICS_MAX). */
export const TASK_PICS_MAX = 8;
/** The task field shows a small picture of it; of any other file its name. */
export const isTaskPicture = (f: File) => isImageFile(f) && f.type !== "image/svg+xml";
const MB = 1024 * 1024;

/**
 * A file for the task field: its bytes are read now, or why it cannot go. It can be gone before Send: macOS deletes a
 * screenshot dragged from the corner of the screen. A large one stays on the disk until then.
 */
export async function holdTaskFile(f: File): Promise<File | string> {
  const max = (isTaskPicture(f) ? 40 : 250) * MB;
  if (f.size > max) return `«${f.name}» is too large: at most ${max / MB} MB`;
  if (f.size > 40 * MB) return f;
  try {
    return new File([await f.arrayBuffer()], f.name, { type: f.type });
  } catch {
    return `«${f.name}» cannot be read`;
  }
}

/** Uploads one file for the task that comes next: its name on the server, which says if it is a picture. */
export async function uploadTaskFile(file: File): Promise<{ ok: true; picture?: string; file?: string } | { ok: false; error: string }> {
  const r = await fetch(`/api/upload?for=task&name=${encodeURIComponent(file.name)}`, {
    method: "POST",
    headers: { "Content-Type": file.type.startsWith("image/") ? file.type : "application/octet-stream" },
    body: file,
  }).catch(() => null);
  if (!r) return { ok: false, error: "the board server did not answer" };
  return (await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }))) as { ok: true; picture?: string; file?: string } | { ok: false; error: string };
}
export const taskPicSrc = (id: string, name: string) => `/api/comments/picture?id=${id}&name=${name}`;

/** Local Mac fallback: import media files currently copied in Finder when the browser omits them from clipboardData. */
export async function pasteClipboardMedia(at: { page: string; x?: number; y?: number; center?: boolean }): Promise<OpResult & { nodes?: BoardNode[] }> {
  const r = await fetch("/api/paste-clipboard", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      page: at.page,
      ...(at.x !== undefined && at.y !== undefined ? { x: Math.round(at.x), y: Math.round(at.y) } : {}),
      ...(at.center ? { center: true } : {}),
    }),
  }).catch(() => null);
  if (!r) return { ok: true, nodes: [] };
  return (await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }))) as OpResult & { nodes?: BoardNode[] };
}


/** Tell the server which page is open (new CLI nodes go there; its pictures come first). */
export function setView(page: string) {
  void fetch("/api/view", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ page }) }).catch(() => {});
}

/** The nodes in view that have no picture yet: the server makes theirs before the rest of the page's. */
export function setInView(page: string, ids: string[]) {
  void fetch("/api/view", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ page, inView: ids.slice(0, 200) }) }).catch(() => {});
}


export function subscribe(on: {
  board: (b: Board) => void;
  comments: (c: Comments) => void;
  file: (src: string, sha?: string) => void;
  snaps: (s: Snaps) => void;
  /** Nodes whose file is not on this Mac (src/storage.ts). */
  missing?: (ids: string[]) => void;
  /** Pages whose picture is old (src/snaps.ts stale). */
  stale?: (ids: string[]) => void;
  progress: (p: Record<string, { text: string; pct?: number; done?: number; total?: number; agent?: string; at: string }>) => void;
  /** Live local agents & subagents (src/agent-progress.ts). */
  agents?: (a: AgentRun[]) => void;
  /** Whether an agent takes comments now (src/watches.ts). */
  watch: (w: WatchState) => void;
  status: (live: boolean) => void;
}): () => void {
  // Every tab reads each event itself, from its own stream or from the tab that holds it
  // (ui/eventShare.ts): `?live=all`, its own writes (`file`) and the cursors stay per tab.
  const dispatch = ({ type, data }: RawEvent) => {
    let d: any;
    try {
      d = JSON.parse(data);
    } catch {
      return;
    }
    if (type === "snaps") !allLive && on.snaps(d);
    else if (type === "missing") on.missing?.(Array.isArray(d) ? d.filter((x: unknown): x is string => typeof x === "string") : []);
    else if (type === "stale") !allLive && on.stale?.(Array.isArray(d) ? d.filter((x: unknown): x is string => typeof x === "string") : []);
    else if (type === "progress") on.progress(d);
    else if (type === "comments") on.comments(d);
    else if (type === "board") on.board(normalize(d));
    else if (type === "file") on.file(d.src, typeof d.sha === "string" ? d.sha : undefined);
    else if (type === "agents") on.agents?.(Array.isArray(d) ? (d as AgentRun[]) : []);
    else if (type === "watch")
      on.watch({
        all: d?.all === true,
        pages: Array.isArray(d?.pages) ? d.pages.filter((p: unknown) => typeof p === "string") : [],
        ...(typeof d?.agent === "string" && d.agent ? { agent: d.agent } : {}),
      });
  };
  // One stream for all tabs of this project: a browser opens at most 6 connections to a host over plain http.
  const shared = location.protocol === "http:";
  return shareEvents(
    `freym-events:${location.host}`,
    {
      locks: shared ? (navigator.locks ?? null) : null,
      Channel: shared && typeof BroadcastChannel === "function" ? BroadcastChannel : null,
      open: () => new EventSource("/events"),
    },
    { event: dispatch, status: on.status },
  );
}


export type Reply = { text: string; by: string; at: string };
/**
 * Where a comment sits (same shape as src/comments.ts). `in`: "canvas" = board px (no node);
 * "page" = px of the whole HTML page (its scroll added) + the element under it; "node" = 0–1 of the box.
 */
export type Pin = {
  in: "canvas" | "page" | "node";
  x: number;
  y: number;
  el?: { sel: string; fx: number; fy: number; tag?: string; text?: string };
  /** A pin on a settings node: the row and the part under it (ui/SettingsNode.tsx settingAt; src/comments.ts PinSetting). */
  setting?: { group?: string; row?: string; key?: string; part?: string };
};
export type Comment = {
  id: string;
  /** None: the comment is on the empty canvas (`page` and `pin` say where), or a task. */
  nodeId?: string;
  page?: string;
  /** A task from the task field (SPEC §11): `page`, the `nodes` it names, no node and no pin. */
  kind?: "task";
  targetProvider?: "claude" | "codex" | "antigravity";
  nodes?: string[];
  /** Pictures pasted into the task field (src/taskpics.ts): `taskPicSrc` shows one. */
  pictures?: string[];
  /** Other files given to it: `f_<id>-<the user's name>`. */
  files?: string[];
  /** None on older comments, notes and a client's: they belong to the whole node. */
  pin?: Pin;
  text: string;
  by: string;
  at: string;
  status: "open" | "done";
  replies: Reply[];
  /** In the queue: not sent to the agent yet, it waits for "Send N comments". */
  draft?: boolean;
  batch?: string;
  sentAt?: string;
  /** Pen marks on the node, in node space (0–1). */
  marks?: Stroke[];
  markTime?: number;
  markScroll?: { x: number; y: number };
  /** The prototype's state under it, by node id (src/pagestate.ts PageState): address, settings, clicks, DOM file. */
  state?: Record<string, CommentState>;
  /** Legacy pickup time: older watches stamped this without an acknowledgement. */
  pickedAt?: string;
  /** Explicit acceptance by hold/progress/next. */
  acceptedAt?: string;
  /** Live server projection: a recent acknowledgement and no known dead owner. */
  workActive?: boolean;
  /** The agent's last progress line and optional completion meter/checklist on it. */
  work?: { text: string; at: string; pct?: number; done?: number; total?: number; steps?: PlanStep[] };
  /** Who has it: a lead's subagent (`freym hold --as logo`), a board worker ("claude-2"), or "lead". */
  agent?: string;
  /** The agent's session that holds it. */
  lead?: { session?: string; pid?: number };
  reopenedAt?: string;
  /** Its last steps, the oldest first (src/comments.ts; none on older comments). */
  steps?: Step[];
};
/** Same shape as src/comments.ts. */
export type Step = { kind: "sent" | "picked" | "held" | "progress" | "asked" | "replied"; text?: string; by?: string; at: string };
export type Job = {
  id: string;
  title: string;
  page?: string;
  by: string;
  startedAt: string;
  at: string;
  lines: { text: string; at: string }[];
  progress?: WorkProgress;
  doneAt?: string;
};
export type Comments = { version: 1; comments: Comment[] };


const COMMENT_TIMEOUT_MS = 15_000;

async function fetchWithTimeout(url: string, init: RequestInit, ms = COMMENT_TIMEOUT_MS): Promise<{ ok: true; res: Response } | { ok: false; timedOut: boolean }> {
  const ac = typeof AbortController === "function" ? new AbortController() : null;
  let timedOut = false;
  const timer = ac
    ? setTimeout(() => {
        timedOut = true;
        ac.abort();
      }, ms)
    : undefined;
  try {
    const res = await fetch(url, ac ? { ...init, signal: ac.signal } : init);
    return { ok: true, res };
  } catch {
    return { ok: false, timedOut };
  } finally {
    clearTimeout(timer);
  }
}

function networkError(timedOut: boolean, target = "the board"): string {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return "No internet connection. Try again when back online.";
  if (timedOut) return "Timed out — check your connection and try again.";
  return `Could not reach ${target}. Check your connection and try again.`;
}

/** One node's state under a comment, as the server keeps it (src/pagestate.ts PageState). */
export type CommentState = {
  at?: string;
  settings?: Record<string, number | string | boolean>;
  settingsNode?: string;
  preset?: Record<string, number | string | boolean>;
  clicks?: { kind?: "change"; sel: string; text?: string; value?: string; on?: string }[];
  more?: number;
  dom?: string;
  domSkipped?: number;
};
export type AddOp = {
  op: "add";
  nodeId?: string;
  page?: string;
  /** A task (the task field): `page` and the `nodes` it names; marks in board px. */
  kind?: "task";
  nodes?: string[];
  /** Names from `uploadTaskFile`. */
  pictures?: string[];
  files?: string[];
  pin?: { x: number; y: number; el?: Pin["el"] };
  text: string;
  marks?: Stroke[];
  markTime?: number;
  markScroll?: { x: number; y: number };
  /** The live pages' state (ui/frameScroll.ts captureState), by node id: the server checks it. */
  state?: Record<string, FrameState>;
  send?: boolean;
  /** Explicit managed provider target so external `freym watch` does not steal tasks meant for another agent. */
  targetProvider?: AgentProviderId;
};
export type CommentOp =
  | AddOp
  | { op: "send"; page?: string; nodeIds?: string[] }
  | { op: "answer"; id: string; text: string }
  | { op: "close" | "reopen" | "rm"; id: string };

export type AddCommentResult = { ok: true; comment: Comment } | { ok: false; error: string };

/** Adds a comment; returns the saved comment or a user-facing failure reason (never throws). */
export async function postComment(op: AddOp): Promise<AddCommentResult> {
  const send = (body: AddOp) =>
    fetchWithTimeout("/api/comments", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  let res = await send(op);
  const doms = op.state && Object.values(op.state).some((s) => s.dom);
  if (res.ok && res.res.status === 413 && doms) {
    const state = Object.fromEntries(Object.entries(op.state!).map(([id, s]) => [id, { ...s, dom: undefined, bytes: s.bytes ?? (s.dom ? new Blob([s.dom]).size : undefined) }]));
    res = await send({ ...op, state });
  }
  if (!res.ok) {
    console.warn("board: comment failed (network)", op, res.timedOut ? "timeout" : "offline");
    return { ok: false, error: networkError(res.timedOut) };
  }
  const r = res.res;
  if (!r.ok) {
    const text = await r.text().catch(() => "");
    console.warn("board: comment failed", op, r.status, text);
    let msg = "";
    try {
      const j = JSON.parse(text) as { error?: unknown };
      if (typeof j.error === "string") msg = j.error;
    } catch {
      /* non-JSON body */
    }
    return { ok: false, error: msg || `Not sent (HTTP ${r.status}). Try again.` };
  }
  const j = (await r.json().catch(() => ({}))) as { comment?: Comment };
  return j.comment ? { ok: true, comment: j.comment } : { ok: false, error: "Unexpected response from the board. Try again." };
}

/** Adds a comment; returns it as the board saved it (null: it failed). */
export async function addComment(op: AddOp): Promise<Comment | null> {
  const r = await postComment(op);
  return r.ok ? r.comment : null;
}

/** A pin dragged to another place: its comments (ids) go to the node or canvas point; drawings by comment id. */
export type MoveOp = {
  op: "move";
  ids: string[];
  nodeId?: string;
  page?: string;
  pin: { x: number; y: number; el?: Pin["el"] };
  marks?: Record<string, Stroke[]>;
  markScroll?: { x: number; y: number };
};
/** Moves the comments of a pin; returns them as the board saved them (null: it failed). */
export async function moveComments(op: MoveOp): Promise<Comment[] | null> {
  const r = await fetch("/api/comments", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(op) }).catch(() => null);
  if (!r?.ok) {
    console.warn("board: the pin did not move", op, await r?.text());
    return null;
  }
  return ((await r.json().catch(() => ({}))) as { comments?: Comment[] }).comments ?? null;
}

/** Hide a stuck local agent row from the working panel until that session logs newer activity (Mac canvas only). */
export async function dismissAgent(id: string, at?: string): Promise<AgentRun[] | null> {
  const r = await fetch("/api/agents/dismiss", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id, ...(at ? { at } : {}) }),
  }).catch(() => null);
  if (!r || !r.ok) return null;
  const j = (await r.json().catch(() => null)) as { ok?: boolean; agents?: AgentRun[] } | null;
  return Array.isArray(j?.agents) ? j.agents : null;
}


/** Answer an agent's question back in the same thread (works for tasks and pinned comments, Mac + phone). */
export async function answerComment(id: string, text: string): Promise<{ ok: true; comment?: Comment } | { ok: false; error: string }> {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, error: "Reply text is empty." };
  const res = await fetchWithTimeout("/api/comments", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ op: "answer", id, text: trimmed }),
  });
  if (!res.ok) return { ok: false, error: networkError(res.timedOut) };
  const r = res.res;
  const j = (await r.json().catch(() => ({}))) as { ok?: boolean; comment?: Comment; error?: string };
  if (!r.ok) {
    return { ok: false, error: j.error ?? `Not sent (HTTP ${r.status}). Try again.` };
  }
  return { ok: true, comment: j.comment };
}


export async function sendComment(op: CommentOp): Promise<boolean> {
  const res = await fetchWithTimeout("/api/comments", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(op),
  });
  if (!res.ok) {
    console.warn("board: comment failed (network)", op, res.timedOut ? "timeout" : "offline");
    return false;
  }
  if (!res.res.ok) console.warn("board: comment failed", op, await res.res.text().catch(() => ""));
  return res.res.ok;
}

// A settings node saves into its page's file (src/settingssave.ts).
// --- The Edit tool: a hand edit is a `style` attribute on one element of a node's
// file, or words typed in it (src/handedit.ts). The element is named by its source stamp and the
// sha of the text shown. `moves`: how the stamps after it move ([from, delta] runs; null = reload).
export type EditDone = {
  ok: true;
  sha: string;
  at: number;
  moves: [number, number][] | null;
  style: string | null;
  text?: string[];
  nothing?: boolean;
  /** A pasted or deleted block; `gone`: it is out of the page now. */
  kind?: "paste" | "delete";
  gone?: boolean;
  /** A paste: the stamps of the new block's elements (its root first). */
  stamps?: number[];
};
export type EditFail = { ok: false; status: number; error: string };
async function handEdit<T = EditDone>(body: object): Promise<T | EditFail> {
  try {
    const r = await fetch("/api/edit", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const j = (await r.json().catch(() => ({}))) as T & { error?: string };
    return r.ok ? j : { ok: false, status: r.status, error: j.error ?? `HTTP ${r.status}` };
  } catch (e) {
    return { ok: false, status: 0, error: (e as Error).message };
  }
}
export const editStyle = (b: { node: string; at: number; tag: string; sha: string; set: Record<string, string | null> }) => handEdit({ op: "style", ...b });
export const editStep = (node: string, op: "undo" | "redo", kind?: "settings") => handEdit({ op, node, ...(kind ? { kind } : {}) });
/** A settings node's page (src/settingssave.ts): what it declares, «Make default», «Clone with these settings». */

export async function settingsInfo(node: string): Promise<{ decl: import("../src/settings").Decl | null; sha: string }> {
  const r = await fetch(`/api/settings?node=${encodeURIComponent(node)}`);
  const j = (await r.json().catch(() => ({}))) as { decl?: import("../src/settings").Decl | null; sha?: string; error?: string };
  if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
  return { decl: j.decl ?? null, sha: j.sha ?? "" };
}
export const settingsSave = (b: { node: string; sha: string; values: Record<string, unknown> }) => handEdit<{ ok: true; sha: string; changed: string[] }>({ op: "settings-save", ...b });
export const settingsClone = (b: ({ node: string; sha: string } | { nodes: { node: string; sha: string }[] }) & { values: Record<string, unknown> }) => handEdit<{ ok: true; node?: BoardNode; nodes?: BoardNode[]; board?: Board }>({ op: "settings-clone", ...b });
/** The words of a block's text nodes, old (as shown) and new (typed). `check`: only test that they map. */
export const editWords = (b: { node: string; at: number; tag: string; sha: string; old: string[]; new: string[]; check?: boolean }) => handEdit({ op: "text", ...b });
/** A copied block: which element of which page, at which sha (src/handpaste.ts). */
export type BlockFrom = { node: string; at: number; tag: string; sha: string };
/** The copy of a block as it would go into the page of node `to` (for the preview in that page). */
export const editClip = (from: BlockFrom, to: string) => handEdit<{ ok: true; html: string; tags: number; root: string }>({ op: "clip", from, to });
/** Paste: the copy goes into `into` (a block of the page, or the body: at null) with its place in `css`. */
export const editPaste = (b: { node: string; sha: string; into: { at: number | null; tag: string }; from: BlockFrom; css: Record<string, string> }) =>
  handEdit({ op: "paste", ...b });
export const editDelete = (b: { node: string; at: number; tag: string; sha: string }) => handEdit({ op: "delete", ...b });


// ---------------------------------------------------------------- managed local agents (Mac canvas only)

export type AgentProviderId = "claude" | "codex" | "antigravity";
export type AgentPermissionMode = "bypass" | "ask";

export type AgentModelOption = {
  id: string;
  label: string;
  efforts: string[];
  defaultEffort?: string;
  recommendedLabel?: string;
};

export type AgentProviderStatus = {
  id: AgentProviderId;
  label: string;
  installed: boolean;
  bin?: string;
  version?: string;
  auth: "signed_in" | "signed_out" | "unknown";
  plan?: string;
  rateLimit?: { remainingPct?: number; resetsAt?: string; summary?: string };
  models?: AgentModelOption[];
  selectedModel?: string;
  selectedEffort?: string;
  effortByModel?: Record<string, string>;
  login?: { inProgress: boolean; authUrl?: string; userCode?: string; needsCode?: boolean; error?: string; startedAt?: string };
  install?: { inProgress: boolean; log: string[]; error?: string; done?: boolean; startedAt?: string };
  /** True when a managed session for this provider is actively running a turn on this project. */
  working?: boolean;
  /** The board's session of this provider hit a limit or crashed: it is off until its next turn. */
  stopped?: Stopped;
};

/** Match a leading `@claude`, `@codex`, `@agy`, or `@antigravity` mention on a board comment or task. */
export function parseProviderMention(text: string): AgentProviderId | undefined {
  const m = text.trim().match(/^@(claude|codex|agy|antigravity)(?=[\s,:;.!?-]|$)/i);
  if (!m) return undefined;
  const k = m[1].toLowerCase();
  return k === "claude" ? "claude" : k === "codex" ? "codex" : "antigravity";
}

export type AgentMentionOption = {
  id: AgentProviderId;
  handle: "claude" | "codex" | "agy";
  label: string;
  meta: string;
  ready: boolean;
  working: boolean;
  stopped?: Stopped;
};

/** If the cursor is inside a leading `@...` mention at the start of the text, return the typed prefix ("" after "@"). */
export function leadingAgentMentionQuery(beforeCaret: string): string | null {
  const m = beforeCaret.match(/^\s*@([a-z]*)$/i);
  return m ? m[1].toLowerCase() : null;
}

const AGENT_HANDLES: { id: AgentProviderId; handle: "claude" | "codex" | "agy"; label: string }[] = [
  { id: "claude", handle: "claude", label: "Claude Code" },
  { id: "codex", handle: "codex", label: "Codex" },
  { id: "antigravity", handle: "agy", label: "Antigravity" },
];

/** How well what was typed names an agent: 0 = the start of its handle or id, 1 = of a word of its name, 2 = not this one.
 *  Never the middle of a word: «co» is in «Claude Code» too, and Enter takes the first. */
const mentionRank = (h: (typeof AGENT_HANDLES)[number], q: string): 0 | 1 | 2 =>
  h.handle.startsWith(q) || h.id.startsWith(q) ? 0 : h.label.toLowerCase().split(" ").some((w) => w.startsWith(q)) ? 1 : 2;

/** Filter available agent `@` mentions (`@claude`, `@codex`, `@agy`) for autocomplete, the best match first.
 *  Only shown when at least 2 providers are connected (with a single subscription, everything goes straight to it). */
export function agentMentionHits(providers: AgentProviderStatus[] | undefined, query: string | null): AgentMentionOption[] {
  if (query === null || !providers?.length) return [];
  const readyCount = providers.filter((p) => p.installed && p.auth === "signed_in").length;
  if (readyCount <= 1) return [];
  const q = query.toLowerCase();
  const out: AgentMentionOption[] = [];
  const named = AGENT_HANDLES.map((h) => ({ h, rank: mentionRank(h, q) })).filter((x) => x.rank < 2);
  for (const { h } of named.sort((a, b) => a.rank - b.rank)) {
    const p = providers.find((x) => x.id === h.id);
    if (!p) continue;
    const ready = p.installed && p.auth === "signed_in";
    const meta = !p.installed
      ? "not installed"
      : p.auth !== "signed_in"
        ? "sign in"
        : [p.plan, p.rateLimit?.summary].filter(Boolean).join(" · ") || h.label;
    out.push({ id: h.id, handle: h.handle, label: h.label, meta, ready, working: Boolean(p.working), ...(p.stopped ? { stopped: p.stopped } : {}) });
  }
  return out;
}

export type AgentPendingApproval = {
  id: string;
  sessionId: string;
  provider: AgentProviderId;
  tool: string;
  summary: string;
  detail?: string;
  allowSession?: boolean;
  createdAt: string;
};

export type AgentPendingQuestion = {
  id: string;
  sessionId: string;
  provider: AgentProviderId;
  questions: { q: string; options: string[] }[];
  createdAt: string;
};

export type AgentProvidersResponse = {
  ok: true;
  providers: AgentProviderStatus[];
  trusted: boolean;
  permissionMode: AgentPermissionMode;
  externalWatch: boolean;
  externalWorking?: boolean;
  pending: { approvals: AgentPendingApproval[]; questions: AgentPendingQuestion[] };
};

export type AgentDispatchResult =
  | { ok: true; sessionId: string; provider: AgentProviderId; held: string[]; role?: "board" | "task" }
  | { ok: false; needsTrust?: true; needsInstall?: true; needsLogin?: true; provider?: AgentProviderId; error: string };

export type AgentCreateSessionResult =
  | { ok: true; session: { id: string; title?: string; at: string; state: "busy" | "idle" | "waiting" | "ended"; managed: true; provider: AgentProviderId; role: "task" } }
  | { ok: false; needsTrust?: true; needsInstall?: true; needsLogin?: true; provider?: AgentProviderId; error: string };


export async function fetchAgentProviders(refresh = false): Promise<AgentProvidersResponse | null> {
  try {
    const r = await fetch(`/api/agents/providers${refresh ? "?refresh=1" : ""}`);
    if (!r.ok) return null;
    const j = (await r.json()) as AgentProvidersResponse;
    return j?.ok ? j : null;
  } catch {
    return null;
  }
}

/** `first`: this is the first agent that this Mac connects (src/agent-trust.ts). Said one time. */
export async function trustAgentProject(permissionMode: AgentPermissionMode = "bypass", modeOnly = false): Promise<{ ok: boolean; permissionMode?: AgentPermissionMode; first?: boolean }> {
  try {
    const r = await fetch("/api/agents/trust", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ permissionMode, ...(modeOnly ? { modeOnly: true } : {}) }),
    });
    return (await r.json()) as { ok: boolean; permissionMode?: AgentPermissionMode; first?: boolean };
  } catch {
    return { ok: false };
  }
}

export async function loginAgentProvider(provider: AgentProviderId, cancel = false, code?: string): Promise<{ ok: boolean; login?: AgentProviderStatus["login"]; error?: string }> {
  try {
    const r = await fetch("/api/agents/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider, ...(cancel ? { cancel: true } : {}), ...(code !== undefined ? { code } : {}) }),
    });
    return (await r.json()) as { ok: boolean; login?: AgentProviderStatus["login"]; error?: string };
  } catch {
    return { ok: false, error: "Could not start sign-in" };
  }
}

export async function installAgentProvider(provider: AgentProviderId): Promise<{ ok: boolean; install?: AgentProviderStatus["install"]; error?: string }> {
  try {
    const r = await fetch("/api/agents/install", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider }),
    });
    return (await r.json()) as { ok: boolean; install?: AgentProviderStatus["install"]; error?: string };
  } catch {
    return { ok: false, error: "Could not start install" };
  }
}

export async function dispatchAgent(opts: {
  provider: AgentProviderId;
  sessionId?: string;
  commentIds?: string[];
  text?: string;
  page?: string;
  nodes?: string[];
  pictures?: string[];
  files?: string[];
  permissionMode?: AgentPermissionMode;
}): Promise<AgentDispatchResult> {
  try {
    const r = await fetch("/api/agents/dispatch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(opts),
    });
    return (await r.json()) as AgentDispatchResult;
  } catch {
    return { ok: false, error: "Could not reach the board server" };
  }
}

export async function createAgentTaskSession(opts: {
  provider: AgentProviderId;
  title?: string;
  permissionMode?: AgentPermissionMode;
}): Promise<AgentCreateSessionResult> {
  try {
    const r = await fetch("/api/agents/sessions/new", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(opts),
    });
    return (await r.json()) as AgentCreateSessionResult;
  } catch {
    return { ok: false, error: "Could not create task session" };
  }
}

export async function closeAgentSession(sessionId: string): Promise<boolean> {
  try {
    const r = await fetch("/api/agents/sessions/close", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId }),
    });
    return r.ok;
  } catch {
    return false;
  }
}

export async function setAgentPrefs(opts: {
  provider: AgentProviderId;
  model?: string;
  effort?: string;
}): Promise<{ ok: boolean; model?: string; effort?: string; effortByModel?: Record<string, string>; error?: string }> {
  try {
    const r = await fetch("/api/agents/prefs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(opts),
    });
    return (await r.json()) as { ok: boolean; model?: string; effort?: string; effortByModel?: Record<string, string>; error?: string };
  } catch {
    return { ok: false, error: "Could not save agent settings" };
  }
}

export async function approveAgent(approvalId: string, decision: "allow" | "allow_session" | "deny", reason?: string): Promise<boolean> {
  try {
    const r = await fetch("/api/agents/approve", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ approvalId, decision, ...(reason ? { reason } : {}) }),
    });
    return r.ok;
  } catch {
    return false;
  }
}

export async function stopAgent(sessionId: string): Promise<boolean> {
  try {
    const r = await fetch("/api/agents/stop", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId }),
    });
    return r.ok;
  } catch {
    return false;
  }
}

