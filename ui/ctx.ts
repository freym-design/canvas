import { createContext } from "react";
import type { BoardNode, OpResult, TextSize } from "./api";
import type { SettingsInfo } from "./SettingsNode";
import type { Value } from "../src/settings";
import type { CopyLinkMode } from "../src/section-link";
import type { AgentCursorInfo } from "../src/agent-cursor";

export type Rect = { x: number; y: number; width: number; height: number };

/** Runtime progress of a placeholder (`freym progress`), never stored in the board file. */
export type Progress = { text: string; pct?: number; done?: number; total?: number; agent?: string; at: string };

export type NodeNotes = { open: number; working: number; unseen: number; star: boolean };


export type BoardCtxValue = {
  artifactBase: string;
  revs: Record<string, number>;
  /** Per node: the file events of its own hand edits, which its frame shows already (no reload). */
  ownRevs: Record<string, number>;
  /** node id → picture URL (see src/snaps.ts) */
  snaps: Record<string, string>;
  /** Nodes whose file is not on this Mac (src/storage.ts): a box that says so, never a live page. */
  missing: Set<string>;
  /** node id → the last progress line of a placeholder */
  progress: Record<string, Progress>;
  activeId: string | null;
  deactivate: () => void;
  reload: (src: string) => void;
  resizeStart: (id: string) => void;
  resizeEnd: (id: string, r: Rect) => void;
  /**
   * Per node: open comments the agent owes an answer (of them `working`: an agent has them now),
   * and answers the viewer has not read.
   */
  notes: Record<string, NodeNotes>;
  /** Results the agent added that this viewer has not clicked yet. */
  fresh: Set<string>;
  /** Nodes that blink for a moment (the corner pill showed them). */
  flash: Set<string>;
  openThread: (nodeId: string) => void;
  /** A text node that should open in edit mode (just made with the text tool). */
  editId: string | null;
  doneEditing: () => void;
  /** false = the board did not take the words (the note at the top says why): the editor opens again with them (ui/draft.ts). */
  setText: (id: string, text: string) => Promise<boolean>;
  setTitle: (id: string, title: string) => Promise<boolean>;
  /** A line in the note at the top of the canvas. */
  say: (text: string) => void;
  /** The one way to say that the board did not take an op («Not saved: …»); `back`: nodes to put back (ui/App.tsx). */
  notSaved: (r: OpResult, back?: string[], what?: string) => void;
  setSize: (id: string, size: TextSize) => void;
  /** A note measured on this canvas: write its real height (the CLI only guessed it). */
  setHeight: (id: string, h: number) => void;
  /** The picture of a sketch node. */
  sketchUrl: (id: string) => string;
  /** The Edit tool works on this page now (a local HTML page on the Mac, Edit not on yet). */
  canEdit: (id: string) => boolean;
  /** The «Edit» pill: the Edit tool on this page. */
  startEdit: (id: string) => void;
  /** A phone's «…» → Delete on a selected node (to the trash, with an Undo for a few seconds). */
  removeNode: (id: string) => void;
  /** Copy a deep link to these node(s)/section (or the active selection/view when omitted). */
  copyLink: (ids?: string[], mode?: CopyLinkMode) => void;
  /** The nodes on the project's cover (board.cover; the hub's folder and freym.design/projects show them). */
  covered: Set<string>;
  /** The Mac's «…» → «Add to project cover» / «Remove from cover». */
  setCover: (id: string, on: boolean) => void;
  /** The Mac's «…» → «Clone at width»: the same page beside the node at w × h. */
  cloneAt: (id: string, w: number, h: number) => void;
  /** Nodes a task or comment in work names → who works on them (a soft grey ring, «◌ who» in the label). */
  busy: Map<string, string>;
  /** Actively working placeholders and screens → live AI agent cursor metadata (only shown while working). */
  agentCursors: Map<string, AgentCursorInfo>;
  // ---- the settings node (ui/SettingsNode.tsx) ----
  /** The pages a settings node is wired to (board.edges): one, or several that share it. */
  settingsTargets: (id: string) => BoardNode[];
  /** Current effective settings values (`preset` + wired settings node `values`) for synchronous pre-apply on frame load. */
  settingsValues: (targetId: string) => Record<string, Value> | undefined;
  /** What that page declares, read from its file by the server. */
  settingsInfo: (target: string) => Promise<SettingsInfo>;
  /** Pages whose settings node holds non-default values (run live once large enough on screen: KEPT_PX). */
  kept: Set<string>;
  /** Pages whose settings node is selected or actively being tweaked (run live immediately at any zoom). */
  keptNow: Set<string>;
  /** Wake a settings node's pages immediately when a viewer starts using its controls. */
  wakeSettings: (settingsId: string) => void;
  /**
   * The pages with no picture yet, or an old one (a resize, an edit), that may run live now: at most
   * NOPIC_LIVE, nearest the middle of the view (App.tsx). The others show a grey box with their title
   * until the picture comes (an old picture gives way to the box on the Mac's own canvas only).
   */
  nopicLive: Set<string>;
  /** Pages whose picture is old: their files or their size changed since (src/snaps.ts stale). */
  stale: Set<string>;
  /** HTML nodes with a settings node (they get the wire's in-port). */
  wired: Set<string>;
  /** The settings node's unsaved values on the board ({} = none). */
  setValues: (id: string, values: Record<string, Value>) => void;
  /** A settings clone's own values (its preset): «Make default» on the settings node wired to it. */
  setPreset: (id: string, preset: Record<string, Value>) => void;
  /** «Make default» of one page: `{ sha }` when its file took them; `{ stale: true }` on HTTP 409 so the settings
   *  node reloads its declaration (and retries once if the edited params did not change). */
  settingsSave: (target: string, sha: string, values: Record<string, Value>) => Promise<false | { sha: string } | { stale: true }>;
  /** After it, for all of its pages at once: no values left on the node, one undo step, and the comment to the agent.
   *  `partly`: a page after them did not take the values, so they stay on the node (and so does the note that says why). */
  settingsSaved: (settings: string, pages: string[], note: string, partly?: boolean) => Promise<{ sent: boolean }>;
  /** SSE connection is live (always true on static copies). */
  live: boolean;
  /** Incremented when SSE reconnects after a disconnect (daemon restart), so stuck iframes & Settings nodes recover. */
  reconnectEpoch: number;
  /** «Clone with these settings». */
  settingsClone: (pages: { node: string; sha: string }[], values: Record<string, Value>) => Promise<void>;
  /** Currently sticky-pinned settings node id (shown as a floating 1:1 viewport panel while viewing long pages). */
  pinnedSettingsId: string | null;
  /** Pin or unpin a settings node to the screen (optionally anchored near its current screen rect). */
  togglePinSettings: (id: string, anchor?: { x: number; y: number }) => void;
  /** GPU Canvas deep-zoom focus: visible readable HTML cards auto-promoted to crisp live DOM. */
  gpuFocusIds: ReadonlySet<string>;
  /** True when WebGL2 GPU Canvas renderer is active (enables warming GPU -> DOM handoff). */
  gpuMode: boolean;
  /** GPU Canvas DOM nodes that have painted and taken over visual ownership from WebGL2. */
  readyDomIds: ReadonlySet<string>;
  /** Signal that a warming DOM node has painted and GPU may cleanly release its card body. */
  markDomReady: (id: string) => void;
};

export const BoardCtx = createContext<BoardCtxValue>({
  artifactBase: "",
  revs: {},
  ownRevs: {},
  snaps: {},
  missing: new Set(),
  progress: {},
  activeId: null,
  deactivate: () => {},
  reload: () => {},
  resizeStart: () => {},
  resizeEnd: () => {},
  notes: {},
  fresh: new Set(),
  flash: new Set(),
  openThread: () => {},
  editId: null,
  doneEditing: () => {},
  setText: async () => true,
  setTitle: async () => true,
  say: () => {},
  notSaved: () => {},
  setSize: () => {},
  setHeight: () => {},
  sketchUrl: (id) => `sketch/${id}.svg`,
  canEdit: () => false,
  startEdit: () => {},
  removeNode: () => {},
  copyLink: () => {},
  covered: new Set(),
  setCover: () => {},
  cloneAt: () => {},
  busy: new Map(),
  agentCursors: new Map(),
  settingsTargets: () => [],
  settingsValues: () => undefined,
  settingsInfo: () => Promise.reject(new Error("no board")),
  kept: new Set(),
  keptNow: new Set(),
  wakeSettings: () => {},
  nopicLive: new Set(),
  stale: new Set(),
  wired: new Set(),
  setValues: () => {},
  setPreset: () => {},
  settingsSave: async () => false,
  settingsSaved: async () => ({ sent: false }),
  live: true,
  reconnectEpoch: 0,
  settingsClone: async () => {},
  pinnedSettingsId: null,
  togglePinSettings: () => {},
  gpuFocusIds: new Set(),
  gpuMode: false,
  readyDomIds: new Set(),
  markDomReady: () => {},
});
