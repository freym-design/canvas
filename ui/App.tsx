import { canvasW, setSide, SIDE_WINDOW, sideWidth } from "./side";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import {
  ReactFlow,
  ReactFlowProvider,
  PanOnScrollMode,
  applyNodeChanges,
  getViewportForBounds,
  useReactFlow,
  useStore,
  useStoreApi,
  type NodeChange,
  type NodeMouseHandler,
  type Viewport,
  type XYPosition,
} from "@xyflow/react";
import {
  getState,
  restoreBoardBackup,
  revealBoardFile,
  type BoardBackupInfo,
  isStatic,
  remoteMode,
  sendComment,
  answerComment as answerCommentApi,
  addComment,
  parseProviderMention,
  postComment,
  moveComments,
  dismissAgent as dismissAgentApi,
  sendOp,
  type OpResult,
  settingsInfo,
  settingsSave,
  settingsClone,
  setView,
  subscribe,
  uploadImage,
  uploadTaskFile,
  holdTaskFile,
  droppedFiles,
  isTaskPicture,
  TASK_PICS_MAX,
  type AddCommentResult,
  pasteClipboardMedia,
  isImageFile,
  isVideoFile,
  isMediaFile,
  type Board,
  type BoardNode,
  type Comment,
  type Job,
  type Snaps,
  normalize,
  firstActive,
  allLive,
  setInView,
  fetchAgentProviders,
  setAgentPrefs,
  createAgentTaskSession,
  closeAgentSession,
  trustAgentProject,
  loginAgentProvider,
  installAgentProvider,
  dispatchAgent,
  approveAgent,
  stopAgent,
  type AgentPendingApproval,
  type AgentPermissionMode,
  type AgentProviderId,
  type AgentProviderStatus,
} from "./api";
import emptyBoard from "./empty-board.png";
import tornPaper from "./torn.png";
import { CopyMark, useCopyMark } from "./CopyMark";
import { MARK_COLOR, SKETCH_COLOR, SKETCH_SIZE, strokeD, type Stroke } from "./ink";
import { PenLayer } from "./Pen";
import { askAnchor, captureState, frameLive, frameScroll, frameShowPin, listenFrameScroll, nodeOfWindow, onFrameChange, onFrameInteract, onFrameMessage, postFrame } from "./frameScroll";
import { BoxLayer } from "./Box";
import { NoteIcon } from "./icons/NoteIcon";
import { textAddOp } from "./noteTool";
import { SketchNode, type SketchNodeType } from "./SketchNode";
import { PinnedSettingsPanel, SettingsNode, changedOf, settingAt, valuesWaiting, type SettingsNodeType } from "./SettingsNode";
import { WireEdge, type WireEdgeType } from "./WireEdge";
import { LinkContext, ownBoard, type LinkWorld } from "./LinkedText";
import { AgentPanel as AgentPanelBase, type AgentActionGate } from "./AgentPanel";
import { useAgentConnections, isProviderSignedIn, agentPlan, noAgentConnected, type SetupScreen } from "./AgentSetup";
import { RecoveryCard } from "./RecoveryCard";
import { SettingsButton, SettingsModal } from "./SettingsModal";
import { CommentPanel as CommentPanelBase, type CommentTarget } from "./CommentPanel";
import { CommentLayer } from "./CommentLayer";
import { EditLayer } from "./edit/EditLayer";
import { ownWriter } from "./edit/frameEdit";
import { Pins, PIN_PX, type ShownPin } from "./Pins";
import { groupPins, inkToBoard, isPageNode, nodeKey, pinKey, pinLook, type Ink, type Off, type PinGroup, type Rect as PinRect } from "./pinModel";
import { BoardCtx, type BoardCtxValue, type Progress, type Rect } from "./ctx";
import { HtmlNode, artifactUrl, mediaKind, type HtmlNodeType } from "./HtmlNode";
import { touchPage } from "./recentPages";
import { TextNode, textAt, type TextNodeType } from "./TextNode";
import { PagePanel as PagePanelBase, type PageNotes } from "./PagePanel";
import { TaskField, type MentionNode, type TaskNode, type TaskRow } from "./TaskField";
import { Activity as ActivityBase, type NewItem } from "./Activity";
import { useFingerPan, usePanSpeed, wheelPan } from "./pan";
import { usePinchZoom, pinchedSince, setCanvasMoving, MAX_ZOOM, MIN_ZOOM } from "./pinch";
import { viewportShowsAny } from "./viewport";
import { keyLetter } from "./keys";
import { History, runStep, type Dir, type Step } from "./history";
import { gpuCanvasOn, setGpuCanvas, useGpuCanvas, useGpuZoomFreeze } from "./gpuCanvas";
import { buildGpuNodeItems, type GpuEdgeItem } from "./gpuEngine";
import { GpuCanvasLayer } from "./GpuCanvasLayer";
import { commentState, isFresh, STALE_MS, type Checked } from "./status";
import { ViewLive } from "./ViewLive";
import { PHONE } from "./phone";
import { isOffScreen, useKeptPages } from "./parkedPages";
import { listenWeights, loadWeights, setWeightPictures } from "./pageWeight";
import type { Stopped } from "../src/agent-stream";
import { answerRow, asksNow, blockRows, leadName, doneToday, newRows, replyRows, takesPage, waitRows, type WatchState } from "../src/working";
import { draftNodes, madeFor, workNow } from "../src/drafts";
import { isMobileOversizedFrame, pickNopicIds } from "../src/livepages";
import { isAgentRunning, meterLabel, type AgentRun } from "../src/progress-model";
import { canvasWorkArea, detectAgentBrand, matchNodesByFiles, resolveAgentCursor, type AgentCursorInfo } from "../src/agent-cursor";
import { CanvasAgentCursors, type CanvasAgentCursorItem } from "./AgentCursor";
import {
  isTitleNode,
  parseBoardHash,
  resolveBoardLink,
  sectionNodes,
  type BoardLinkTarget,
} from "../src/section-link";
import { copyText } from "./clip";
import type { WaitItem } from "./WaitingPanel";
import { flyTask } from "./fly";
import { genie } from "./genie";
import { allowFrameFocus } from "./focusGuard";
import { askPreferences } from "./preferences";
const AgentPanel = AgentPanelBase;
const CommentPanel = CommentPanelBase;
const PagePanel = PagePanelBase;
const Activity = ActivityBase;
import type { NodeNotes } from "./ctx";
import { ArrowUndo, Comment as CommentIcon, Cursor, Image as ImageIcon, Send as SendIcon, Terminal, Text as TextIcon } from "./icons";
import { HandIcon } from "./HandIcon";
import { Loop } from "./icons/Loop";
import { HandLayer } from "./HandLayer";
import { ZoomVars } from "./zoomVars";
import { CanvasDots } from "./dots";
import { Button } from "./parts";

const nodeTypes = { html: HtmlNode, text: TextNode, sketch: SketchNode, settings: SettingsNode };
const edgeTypes = { wire: WireEdge };
const PRO_OPTIONS = { hideAttribution: true };
const DELETE_KEYS = ["Backspace", "Delete"];
const EMPTY_GPU_FOCUS_IDS: ReadonlySet<string> = new Set();
type FlowNode = HtmlNodeType | TextNodeType | SketchNodeType | SettingsNodeType;
type Tool = "move" | "hand" | "text" | "note" | "pen" | "comment" | "edit";
/** A pin being written: not on the board yet (key "draft"), with where its comment goes. */
type Draft = { group: PinGroup; target: CommentTarget; title: string };
const DRAFT = "draft";
const NO_JOBS: Job[] = [];
/** At most this many pages with no picture yet run live at once (ui/HtmlNode.tsx `waits`). */
const NOPIC_LIVE = 4;
/** A node's box on the canvas now (also while it is dragged; a title or a note as measured). */
const flowRect = (n: FlowNode): PinRect => ({
  x: n.position.x,
  y: n.position.y,
  w: n.measured?.width ?? n.width ?? (n.data as BoardNode).w,
  h: n.measured?.height ?? n.height ?? (n.data as BoardNode).h,
});
/** The thread box next to its pin; none on a phone (it sits on the keyboard there) or off screen. */
function besidePin(at: { x: number; y: number } | null) {
  if (!at || window.innerWidth <= 720) return undefined;
  const W = 440;
  let left = at.x + PIN_PX + 10;
  if (left + W > canvasW() - 12) left = at.x - W - 10;
  left = Math.max(12, Math.min(canvasW() - W - 12, left));
  const top = Math.max(12, Math.min(window.innerHeight - 320, at.y - PIN_PX));
  return { left, top, maxHeight: window.innerHeight - top - 16 };
}
/** The task field in the middle of the canvas, and the sidebar's. */
const MID_FIELD = ".bd-task:not(.bd-ag *)";
const SIDE_FIELD = ".bd-ag .bd-task";
/** The caret goes into the task field, when it is on the screen again (the bars come back, or the sidebar opens). */
function writeSoon(tries = 20) {
  requestAnimationFrame(() => {
    const field = document.querySelector<HTMLTextAreaElement>(`${SIDE_FIELD} textarea`) ?? document.querySelector<HTMLTextAreaElement>(`${MID_FIELD} textarea`);
    field?.focus();
    if (tries && (!field || document.activeElement !== field)) writeSoon(tries - 1);
  });
}
/** Where files are dropped: the agent's sidebar, the field in the middle, the canvas; "none": a sidebar with no field yet. */
type DropPlace = "canvas" | "mid" | "side" | "none";
/** The field that a draft of freym's comes to: the one at the bottom, or the panel's while that one is not there. */
const draftField = () => document.querySelector<HTMLTextAreaElement>(`${MID_FIELD} textarea`) ?? document.querySelector<HTMLTextAreaElement>(`${SIDE_FIELD} textarea`);
/** Where the caret stands in a field, counted from the end of its words (they join others there). null: it is not in it. */
const caretFromEnd = (field: string): number | null => {
  const el = document.activeElement;
  return el instanceof HTMLTextAreaElement && el.closest(field) ? el.value.length - el.selectionEnd : null;
};
const midBox = () => document.querySelector(`${MID_FIELD} textarea`)?.closest(".bd-task")?.getBoundingClientRect();
function dropPlace(x: number, y: number): DropPlace {
  if (x >= canvasW()) return document.querySelector(`${SIDE_FIELD} textarea`) ? "side" : "none";
  const r = midBox();
  return r && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom ? "mid" : "canvas";
}
function dropBox(place: DropPlace): { left: number; top: number; width: number; height: number } {
  const r = place === "mid" ? midBox() : undefined;
  if (r) return { left: r.left, top: r.top, width: r.width, height: r.height };
  const w = canvasW();
  return place === "side" ? { left: w, top: 0, width: window.innerWidth - w, height: window.innerHeight } : { left: 0, top: 0, width: w, height: window.innerHeight };
}
/** ⌘C on nodes: the clipboard type that says which nodes of which board, and how they lie. */
const NODE_CLIP = "application/x-freym-nodes";
type NodeClip = { project: string; slug?: string; items: { id: string; dx: number; dy: number }[]; w: number; h: number };
type SavedClip = { clip: NodeClip; text: string; at: number };

/** "Fit" keeps clear of the page list on the left and the toolbar on top. */
const WIDE_PAD = { top: "84px", right: "48px", bottom: "64px", left: "240px" } as const;
/** "Fit the page": room for the page list on the left, but not on a phone (it would push the page off screen). */
const NARROW_PAD = { top: "72px", right: "16px", bottom: "96px", left: "16px" } as const;
const fitPad = () => (window.innerWidth < 760 ? NARROW_PAD : WIDE_PAD);
/**
 * The view that `fitView` ends on, from the boxes of the board: known before React Flow has measured a node
 *. The nodes of a page come with it; before, they came at zoom 1 or at the last page's zoom, and
 * each one asked for its sharp picture before the fit. The fit after the measure stays: it puts right the
 * guessed width of a title and height of a note.
 */
function fitBoxes(ns: BoardNode[], padding: typeof WIDE_PAD | typeof NARROW_PAD = fitPad(), most = 1): Viewport | null {
  const on = ns.filter((n) => [n.x, n.y, n.w, n.h].every(Number.isFinite));
  if (!on.length) return null;
  const x = Math.min(...on.map((n) => n.x));
  const y = Math.min(...on.map((n) => n.y));
  const box = { x, y, width: Math.max(...on.map((n) => n.x + n.w)) - x, height: Math.max(...on.map((n) => n.y + n.h)) - y };
  return getViewportForBounds(box, canvasW(), window.innerHeight, MIN_ZOOM, most, padding);
}



/**
 * A title sizes itself to its text (React Flow measures it); every other node has a box.
 * A title keeps its last measure while its text and size stay the same: without it React
 * Flow hides the title for a frame on every board update, until it measures it again.
 */
const isTitle = (n: BoardNode) => n.kind === "text" && (n.style ?? "title") === "title";
const isNote = (n: BoardNode) => n.kind === "text" && n.style === "note";
const sameLook = (a: BoardNode, b: BoardNode) => a.text === b.text && a.size === b.size && a.style === b.style;
/** A note has its width; its height is its text's (measured; until then the board's guess). */
const noteDims = (n: BoardNode, prev?: FlowNode) =>
  prev?.measured && sameLook(prev.data as BoardNode, n) && (prev.data as BoardNode).w === n.w
    ? { width: n.w, initialHeight: n.h, measured: prev.measured }
    : { width: n.w, initialHeight: n.h };
/** The settings node of a page: its prompt can be wired to it too. */
const settingsOn = (b: Board, target: string) => (b.edges ?? []).flatMap((e) => (e.target === target ? b.nodes.find((n) => n.id === e.source && n.kind === "settings") ?? [] : []))[0] as BoardNode | undefined;
/** Two states of one node with nothing different in them. */
const sameNode = (a: BoardNode, b: BoardNode) => a === b || JSON.stringify(a) === JSON.stringify(b);
/**
 * Every other node has a box: it keeps its last measure while that box, its src and its kind stay the same
 *. Without `measured` React Flow forgets a node's handles, and it mounts every node of the page
 * to measure them again: each board event, also one of another page, mounted the nodes out of view and took
 * them out again (their pictures were asked for again, their pages loaded again).
 */
const boxDims = (n: BoardNode, prev?: FlowNode) => {
  const was = prev?.data as BoardNode | undefined;
  return prev?.measured && prev.width === n.w && prev.height === n.h && was?.src === n.src && was?.kind === n.kind
    ? { width: n.w, height: n.h, measured: prev.measured }
    : { width: n.w, height: n.h };
};
const nodeToFlow = (n: BoardNode, prev?: FlowNode): FlowNode =>
  ({
    id: n.id,
    type: n.kind === "text" ? "text" : n.kind === "sketch" ? "sketch" : n.kind === "settings" ? "settings" : "html",
    position: { x: n.x, y: n.y },
    ...(isTitle(n)
      ? prev?.measured && sameLook(prev.data as BoardNode, n)
        ? { measured: prev.measured }
        : {}
      : isNote(n) || n.kind === "settings"
        ? noteDims(n, prev)
        : boxDims(n, prev)),
    // Sketches act as annotations/guidance over pages: keep them above both unselected (0) and
    // React Flow-elevated selected (1000) nodes; selected sketches rise to 2100.
    ...(n.kind === "sketch" ? { zIndex: 1100 } : {}),
    data: n,
    selected: prev?.selected,
  }) as FlowNode;

/** The flow nodes of one page. Busy nodes keep their local state. */
function flowFor(board: Board, page: string, prev: FlowNode[], busy: Set<string>): FlowNode[] {
  const byId = new Map(prev.map((n) => [n.id, n]));
  const out: FlowNode[] = [];
  for (const n of board.nodes) {
    if (n.page !== page) continue;
    const p = byId.get(n.id);
    out.push(p && busy.has(n.id) ? p : nodeToFlow(n, p));
  }
  return out;
}


const IS_COARSE = typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;

/** Zoom level; a click fits the whole page (same as Shift+1). Updates text directly via store.subscribe (0 React renders during zoom). */
function ZoomPillBase({ onFit }: { onFit?: () => void }) {
  const rf = useReactFlow();
  const store = useStoreApi();
  const btnRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    let lastPct = -1;
    const write = (z: number) => {
      const pct = Math.round(z * 100);
      if (pct === lastPct) return;
      lastPct = pct;
      if (btnRef.current) btnRef.current.textContent = `${pct}%`;
    };
    write(store.getState().transform[2]);
    return store.subscribe((s) => write(s.transform[2]));
  }, [store]);
  return (
    <button
      ref={btnRef}
      className="bd-zoom bd-panel"
      title="Fit the page (Shift+1) · 100% (Shift+0)"
      onClick={() => (onFit ? onFit() : void rf.fitView({ padding: fitPad(), maxZoom: 1, duration: 250 }))}
    >
      100%
    </button>
  );
}

const TOOL_TIPS = {
  move: { name: "Move", key: "V", help: "Drag a node to move it. Drag the empty canvas to move the view." },
  hand: { name: "Hand", key: "H", help: "Drag anywhere to move the view. The nodes stay in place." },
  text: { name: "Text", key: "T", help: "Click to add a title. Drag a box to add a note." },
  note: { name: "Note", key: "N", help: "Click to add a note in Markdown. Drag to set its width." },
  pen: { name: "Pen", key: "P", help: "Draw on the canvas. Press Esc to finish the drawing." },
  image: { name: "Image & video", key: "I", help: "Add images or videos. You can also drop them or paste with ⌘V." },
  comment: { name: "Comment", key: "C", help: "Click a page or the canvas, then write what the agent should change." },
  agent: { name: "Agent", key: "A", help: "Open the task field. Its — corner puts it back here." },
} as const;
type TipId = keyof typeof TOOL_TIPS;
/** The task field's tool that always stands there says what a press does now. */
const taskTip = ({ shown, draft, panel }: TaskTool) => ({
  name: shown ? "Hide the task field" : "Show the task field",
  key: "A",
  help: panel
    ? shown ? "Your words go to the field in the panel." : "It stays beside the panel."
    : shown ? "It goes into this button. Your draft stays." : draft ? "Your draft is in it." : "Write a task for the agent.",
});
const TASK_TOOL_STAYS = true;
/** `shown`: the field is open; none = the tool is there only while the field is away. `panel`: the agent's panel has a field too. */
type TaskTool = { draft: boolean; shown?: boolean; panel: boolean; press: () => void };
/** The first label waits this long; the next tool's label (the pointer still on the bar) comes at once. */
const TIP_DELAY_MS = 400;
/**
 * The comment tool and the pen say how they work once, by their button, when they are turned on
 *: 3 s, then it fades (200 ms,
 * styles.css); a press anywhere hides it at once.
 */
const INTRO_MS = 3000;
/** How long the note after a phone's delete (with its Undo) stays. */
const REMOVED_MS = 6000;
/** An arrow key's move is saved this long after the last press. */
const NUDGE_MS = 400;
/** A finger that moves a selected node less than this (screen px) made a tap, not a move (a phone). */
const FINGER_DRAG_PX = 6;
const HINTS: Partial<Record<TipId, { key: string; mac: string; finger: string; side: "left" | "right"; dx: number; dy: number }>> = {
  text: { key: "T", mac: "titles and notes", finger: "a title or a note", side: "left", dx: 52, dy: 52 },
  pen: { key: "P", mac: "draw", finger: "draw", side: "left", dx: 46, dy: 100 },
  image: { key: "I", mac: "images or videos, or drop them", finger: "add a photo", side: "right", dx: 64, dy: 146 },
  comment: { key: "C", mac: "tell the agent what to change", finger: "ask for a change", side: "right", dx: 52, dy: 52 },
};

const INTRO: Partial<Record<TipId, { phone: string; mac: string }>> = {
  comment: { phone: "Tap anywhere · drag to move", mac: "Click anywhere · drag to move · Esc to leave" },
  pen: { phone: "Draw on the canvas", mac: "Draw on the canvas · Esc to finish" },
};

/** One empty-page hint: its words beside the tool and a pencil leader from the tool's foot to them. */
function ToolHint({ h, finger }: { h: NonNullable<(typeof HINTS)[TipId]>; finger: boolean }) {
  const words = finger ? h.finger : h.mac;
  const left = h.side === "left";
  const ex = 16 + (left ? -h.dx : h.dx);
  const ey = 32 + h.dy;
  return (
    <>
      <svg className="bd-tool-lead" aria-hidden="true">
        <path d={`M16 42 C16 72, ${ex + (left ? 30 : -30)} ${ey}, ${ex} ${ey}`} />
      </svg>
      <span className="bd-tool-hint" aria-hidden="true" style={{ top: `calc(100% + ${h.dy - 10}px)`, ...(left ? { right: `calc(50% + ${h.dx + 8}px)` } : { left: `calc(50% + ${h.dx + 8}px)` }) }}>
        {finger ? words : `${h.key} ${words}`}
      </span>
    </>
  );
}

function ToolbarBase({ tool, setTool, onImage, onUndo, hints, agent }: { tool: Tool; setTool: (t: Tool) => void; onImage?: () => void; onUndo?: () => void; hints?: "agent"; agent?: TaskTool }) {
  // A phone (remote) has every tool too; it moves a selected node with a finger and
  // removes one by its label's «…», and never resizes. The box
  // tool (B: a "Task" placeholder) was removed; placeholders made before still show and take comments.
  const items: ({ id: TipId; icon: JSX.Element; act: () => void } | "sep")[] = [
    { id: "move", icon: <Cursor size={18} variant="outline" animate="none" />, act: () => setTool("move") },
    ...[
          // no Hand on a phone: a finger moves the view already
          ...(IS_COARSE ? [] : [{ id: "hand" as const, icon: <HandIcon size={18} />, act: () => setTool("hand") }]),
          { id: "text" as const, icon: <TextIcon size={18} variant="outline" animate="none" />, act: () => setTool("text") },
          { id: "note" as const, icon: <NoteIcon size={18} variant="outline" animate="none" />, act: () => setTool("note") },
          { id: "pen" as const, icon: <Loop size={18} animate="none" />, act: () => setTool("pen") },
          ...(onImage ? [{ id: "image" as const, icon: <ImageIcon size={18} variant="outline" animate="none" />, act: onImage }] : []),
          ],
    "sep",
    { id: "comment", icon: <CommentIcon size={18} variant="outline" animate="none" />, act: () => setTool("comment") },
    ...(agent ? [{ id: "agent" as const, icon: agent.shown === undefined ? <SendIcon size={18} variant="outline" animate="none" /> : <Terminal size={18} variant="outline" animate="none" />, act: agent.press }] : []),
  ];
  // Never no tool on: a tool with no button here (Edit) shows Move on; Move takes it back to plain moving.
  const toolShown = items.some((it) => it !== "sep" && it.id === tool);
  const [tip, setTip] = useState<TipId | null>(null);
  const warm = useRef(false); // a label was shown and the pointer is still on the bar
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const hush = useRef<TipId | null>(null); // the tool just pressed: no label until the pointer leaves it
  useEffect(() => () => clearTimeout(timer.current), []);
  // The label of a tool just turned on (INTRO): by its button for 3 s. A phone taps, a Mac clicks.
  const finger = PHONE;
  const [intro, setIntro] = useState<TipId | null>(null);
  const lastTool = useRef(tool);
  useEffect(() => {
    const was = lastTool.current;
    lastTool.current = tool;
    if (tool === was) return;
    if (!(tool in INTRO)) return setIntro(null);
    setIntro(tool as TipId);
    const end = setTimeout(() => setIntro(null), INTRO_MS);
    // The press that turned the tool on came before this: the next one, anywhere, hides it.
    const hide = () => setIntro(null);
    window.addEventListener("pointerdown", hide, true);
    return () => {
      clearTimeout(end);
      window.removeEventListener("pointerdown", hide, true);
    };
  }, [tool]);
  const enter = (id: TipId, e: ReactPointerEvent) => {
    if (e.pointerType !== "mouse") return; // a finger or a pen has no hover
    clearTimeout(timer.current);
    if (hush.current === id) return;
    if (warm.current) return setTip(id);
    timer.current = setTimeout(() => {
      warm.current = true;
      setTip(id);
    }, TIP_DELAY_MS);
  };
  const leave = (id: TipId) => {
    clearTimeout(timer.current);
    if (hush.current === id) hush.current = null;
    setTip((t) => (t === id ? null : t));
  };
  return (
    <div
      className="bd-toolbar bd-panel"
      onPointerLeave={() => {
        clearTimeout(timer.current);
        warm.current = false;
        setTip(null);
      }}
    >
      {items.map((it) => {
        if (it === "sep") return <span key="sep" className="bd-tool-sep" aria-hidden="true" />;
        const t = it.id === "agent" && agent?.shown !== undefined ? taskTip(agent) : TOOL_TIPS[it.id];
        return (
          <span key={it.id} className="bd-tool-slot">
            <button
              className={`bd-tool${(it.id === "move" ? tool === "move" || !toolShown : tool === it.id) ? " on" : ""}${it.id === "agent" && agent?.draft && !agent.shown ? " has" : ""}`}
              data-tool={it.id}
              aria-label={`${t.name} (${t.key})`}
              aria-pressed={it.id === "agent" ? agent?.shown : undefined}
              onPointerEnter={(e) => enter(it.id, e)}
              onPointerLeave={() => leave(it.id)}
              onClick={() => {
                clearTimeout(timer.current);
                hush.current = it.id;
                setTip(null);
                it.act();
              }}
            >
              {it.icon}
            </button>
            {tip === it.id && (
              <span className="bd-tip" role="tooltip">
                <span className="bd-tip-head">
                  <span>{t.name}</span>
                  <span className="bd-tip-key">{t.key}</span>
                </span>
                <span className="bd-tip-sub">{t.help}</span>
              </span>
            )}
            {hints && !tip && !intro && HINTS[it.id] && <ToolHint h={HINTS[it.id]!} finger={finger} />}
            {intro === it.id && tip !== it.id && INTRO[it.id] && (
              <span className="bd-tip intro" role="status">
                <span className="bd-tip-head">{t.name}</span>
                <span className="bd-tip-sub">{finger ? INTRO[it.id]!.phone : INTRO[it.id]!.mac}</span>
              </span>
            )}
          </span>
        );
      })}
      {/* ↶: one undo, the same as ⌘Z; only while this
          page has a step to undo. No redo button (⌘⇧Z). */}
      {onUndo && (
        <>
          <span className="bd-tool-sep" aria-hidden="true" />
          <button className="bd-tool bd-undo-tool" title="Undo (⌘Z)" aria-label="Undo (⌘Z)" onClick={onUndo}>
            <ArrowUndo size={18} variant="outline" animate="none" />
          </button>
        </>
      )}
    </div>
  );
}

/** While a drag or resize runs, iframes must not swallow the pointer. */
const setBusyCursor = (on: boolean) => document.body.classList.toggle("bd-busy", on);

/**
 * Shift while dragging keeps the move on one straight line (as in Figma): across or up and
 * down, whichever way the node has gone further from where the drag started. Each node's
 * body has the class `nokey`: without it React Flow turns a press on a node with Shift held
 * into a selection box (Shift is its selection key), and the node never moves.
 */
const straight = (from: XYPosition | undefined, p: XYPosition, shift: boolean): XYPosition =>
  !from || !shift ? p : Math.abs(p.x - from.x) >= Math.abs(p.y - from.y) ? { x: p.x, y: from.y } : { x: from.x, y: p.y };

const readJson = <T,>(key: string): T | null => {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null") as T | null;
  } catch {
    return null;
  }
};
const writeJson = (key: string, v: unknown) => {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {
    /* private mode */
  }
};
const removeJson = (key: string) => {
  try {
    localStorage.removeItem(key);
  } catch {
    /* private mode */
  }
};

/**
 * The hub with every project: <project>.localhost:<port> → localhost:<port>. None on a phone
 * (remote: the hub is never served there) and in a read-only copy.
 */
const hubUrl = () =>
  !isStatic && !remoteMode && /^[^.]+\.localhost$/.test(location.hostname)
    ? `${location.protocol}//localhost${location.port ? `:${location.port}` : ""}/`
    : null;
/** «All projects»: the list of projects. */
const homeUrl = () => hubUrl();
const pageState = (ids: string[]) => captureState(ids, 3_000_000, 6_000_000);

/**
 * The owner link on a copy: what happens to a move. A failure stays on screen: the promise is
 * that a move made here reaches the board, so it must never fail without a word.
 */
const ZoomPill = ZoomPillBase;
const Toolbar = ToolbarBase;

/** #page=<id>&node=<id>, #page=<id>&nodes=<a,b>, or #page=<id>&v=<x,y,z>. */
const parseHash = () => parseBoardHash(location.hash);

function Canvas({
  project,
  slug,
  folder,
  artifactBase,
  initial,
  initialSnaps,
  initialMissing,
  initialStale,
  initialProgress,
  initialAgents = [],
  initialView,
}: {
  project: string;
  /** The project's unique host slug on the local daemon (used for cross-project copy/paste). */
  slug?: string;
  /** The project's folder on the Mac, home as "~": where the «waiting» panel says to start an agent. */
  folder?: string;
  artifactBase: string;
  initial: Board;
  initialSnaps: Snaps;
  /** Nodes whose file is not on this Mac (src/storage.ts). */
  initialMissing: string[];
  /** Pages whose picture is old (src/snaps.ts stale). */
  initialStale?: string[];
  initialProgress: Record<string, Progress>;
  initialAgents?: AgentRun[];
  initialView?: string;
}) {
  const rf = useReactFlow();
  const flowStore = useStoreApi();
  const gpuEnabled = useGpuCanvas();
  const gpuZoomFreeze = useGpuZoomFreeze();
  const [gpuFailed, setGpuFailed] = useState(false);
  const gpuMode = gpuEnabled && !gpuFailed && !PHONE && !allLive;
  const gpuModeRef = useRef(gpuMode);
  gpuModeRef.current = gpuMode;
  const [hoverInteractiveId, setHoverInteractiveId] = useState<string | null>(null);
  const [deepFocusIds, setDeepFocusIds] = useState<string[]>([]);
  const gpuFocusIds = useMemo(() => new Set(deepFocusIds), [deepFocusIds]);
  const [visibleWidgetIds, setVisibleWidgetIds] = useState<string[]>([]);
  const [readyDomIds, setReadyDomIds] = useState<Set<string>>(() => new Set());
  const markDomReady = useCallback((id: string) => {
    if (!gpuModeRef.current) return;
    setReadyDomIds((prev) => {
      if (prev.has(id)) return prev;
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  }, []);
  useEffect(() => {
    if (!gpuMode) {
      setDeepFocusIds((prev) => (prev.length ? [] : prev));
      setVisibleWidgetIds((prev) => (prev.length ? [] : prev));
      setReadyDomIds((prev) => (prev.size ? new Set() : prev));
    }
  }, [gpuMode]);
  const pageKey = `board:page:${project}`;
  const vpKey = (page: string) => `board:viewport:${project}:${page}`;

  const [board, setBoard] = useState<Board>(initial);
  const boardRef = useRef(initial);
  const [page, setPage] = useState<string>(() => {
    const h = parseHash();
    const firstTarget = h.node ?? h.nodes?.[0];
    const nodePage = firstTarget ? initial.nodes.find((n) => n.id === firstTarget)?.page : undefined;
    const stored = readJson<string>(pageKey);
    const ok = (p?: string | null) => (p && initial.pages.some((x) => x.id === p) ? p : undefined);
    // On a paired phone/remote device, remember this device's own last page before falling back to the Mac's view.
    // On the Mac, prefer the server's saved viewPage across tabs/windows.
    return ok(nodePage) ?? ok(h.page) ?? (remoteMode ? (ok(stored) ?? ok(initialView)) : (ok(initialView) ?? ok(stored))) ?? firstActive(initial).id;
  });
  const pageRef = useRef(page);
  // Nodes that the user moves or resizes now: board updates skip them until the op lands.
  const busy = useRef(new Set<string>());
  // Nodes that this tab deletes now: an editor that closes with its node saves nothing (setText).
  const removing = useRef(new Set<string>());
  /** The writes of settings nodes' values: done when the board has answered them all. */
  const valuesSent = useRef<Promise<void>>(Promise.resolve());
  const [nodes, setNodes] = useState<FlowNode[]>(() => flowFor(initial, page, [], busy.current));
  const nodesRef = useRef<FlowNode[]>(nodes);
  nodesRef.current = nodes;
  const [revs, setRevs] = useState<Record<string, number>>({});
  // Per node: the file events of its own hand edits (its frame shows them already: `rev` minus these).
  const [ownRevs, setOwnRevs] = useState<Record<string, number>>({});
  const [snaps, setSnaps] = useState<Snaps>(initialSnaps);
  // Nodes whose file is not on this Mac: a box that says so, never a live page.
  const [missing, setMissing] = useState<Set<string>>(() => new Set(initialMissing));
  const [sketchRevs, setSketchRevs] = useState<Record<string, string>>({});
  // Pages whose picture is old: after a resize or an edit the server makes a new picture in a second or three, and the
  // node showed the old layout until then. Now such a page takes a live slot (NOPIC_LIVE, as a page with
  // no picture) and shows its HTML until the new picture comes; past the slots it waits as a box with its title on the
  // Mac's own canvas, and keeps the old picture elsewhere.
  const [stale, setStale] = useState<Set<string>>(() => new Set(initialStale));
  // The pages with no picture yet that may run live: on a new install `freym serve` has made no
  // pictures yet, and every page of a big board ran live at once, in one Chrome process, until it ran out
  // of memory. Now only the NOPIC_LIVE pages nearest the middle of the view run live; the rest wait as a
  // grey box, and the server makes the pictures of what is in view first (/api/view inView).
  const [nopicLive, setNopicLive] = useState<Set<string>>(() => new Set());
  const [progress, setProgress] = useState<Record<string, Progress>>(initialProgress);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [live, setLive] = useState(false);
  const [reconnectEpoch, setReconnectEpoch] = useState(0);
  const hadDisconnect = useRef(false);
  const onStatus = useCallback((up: boolean) => {
    setLive((was) => {
      if (!up) {
        hadDisconnect.current = true;
      } else if (!was && hadDisconnect.current) {
        hadDisconnect.current = false;
        setReconnectEpoch((e) => e + 1);
      }
      return up;
    });
  }, []);
  // task field's place says it, and the tools go until it is back. A tool in use keeps its place until it ends.
  const [comments, setComments] = useState<Comment[]>([]);
  const jobs: Job[] = NO_JOBS;
  // Live local agents & subagents detected for this project (Claude Code, Codex, Antigravity).
  const [agents, setAgents] = useState<AgentRun[]>(initialAgents);
  // Whether an agent takes comments now (its watch runs, src/watches.ts); null until the server says.
  const [watch, setWatch] = useState<WatchState | null>(null);
  // The open thread: a pin's key (ui/pinModel.ts), or DRAFT for the pin being written.
  const [threadKey, setThreadKey] = useState<string | null>(null);
  const threadKeyRef = useRef(threadKey);
  threadKeyRef.current = threadKey;
  const [draft, setDraft] = useState<Draft | null>(null);
  const closeThread = useCallback(() => {
    setThreadKey(null);
    setDraft(null);
  }, []);
  const [tool, setToolRaw] = useState<Tool>("move");
  const [editId, setEditId] = useState<string | null>(null);
  // The comment's drawing (the pen in the comment box), for the open thread only: node space on a
  // node, board px on the canvas; on a page the scroll it was drawn at, on a video the frame's time.
  const [ink, setInk] = useState<{ strokes: Stroke[]; scroll?: { x: number; y: number }; time?: number }>({ strokes: [] });
  const [inkOn, setInkOn] = useState(false);
  const inkOnRef = useRef(false);
  inkOnRef.current = inkOn;
  // The agent's sidebar: this Mac's canvas, on a window with room for it.
  const [roomy, setRoomy] = useState(() => window.innerWidth >= SIDE_WINDOW);
  useEffect(() => {
    const on = () => setRoomy(window.innerWidth >= SIDE_WINDOW);
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  const canManaged = !isStatic;
  const canAgent = canManaged;
  const agentKey = `board:agent-panel:${project}`;
  const pagesFoldedKey = `board:pages-folded:${project}`;
  const [pagesFolded, setPagesFolded] = useState(() => {
    try {
      return localStorage.getItem(pagesFoldedKey) === "1";
    } catch {
      return false;
    }
  });
  const setFoldedPages = useCallback(
    (on: boolean) => {
      setPagesFolded(on);
      try {
        if (on) localStorage.setItem(pagesFoldedKey, "1");
        else localStorage.removeItem(pagesFoldedKey);
      } catch {
        /* private mode */
      }
    },
    [pagesFoldedKey],
  );
  const [agentWant, setAgentWant] = useState(() => {
    try {
      return location.hash === "#agent" || (window.innerWidth >= SIDE_WINDOW && localStorage.getItem(agentKey) === "1");
    } catch {
      return false;
    }
  });
  // If a docked desktop sidebar is open and the window shrinks below SIDE_WINDOW, collapse it
  // instead of ambushing the user with a full-screen mobile sheet over the canvas.
  const prevRoomyRef = useRef(roomy);
  useEffect(() => {
    if (prevRoomyRef.current && !roomy && agentWant) setAgentWant(false);
    prevRoomyRef.current = roomy;
  }, [roomy, agentWant]);
  const agentOpen = canAgent && agentWant;
  const sideDocked = agentOpen && roomy;
  const [providers, setProviders] = useState<AgentProviderStatus[]>([]);
  const [externalWorking, setExternalWorking] = useState(false);
  const [projectTrusted, setProjectTrusted] = useState(false);
  const [permMode, setPermMode] = useState<AgentPermissionMode>("bypass");
  const [pendingApprovals, setPendingApprovals] = useState<AgentPendingApproval[]>([]);
  const [actionGate, setActionGate] = useState<AgentActionGate | null>(null);
  const [focusSession, setFocusSession] = useState<{ id: string; seq: number } | null>(null);
  const [activeTaskTab, setActiveTaskTab] = useState<{ id: string; provider: AgentProviderId; title: string; stopped?: Stopped } | null>(null);
  const activeTaskTabRef = useRef(activeTaskTab);
  activeTaskTabRef.current = activeTaskTab;
  useEffect(() => {
    if (!agentOpen) setActiveTaskTab(null);
  }, [agentOpen]);
  const [providerPick, setProviderPick] = useState<AgentProviderId | "external" | null>(() => {
    try {
      const v = localStorage.getItem("board:agent-provider");
      return v === "claude" || v === "codex" || v === "antigravity" || v === "external" ? v : null;
    } catch {
      return null;
    }
  });
  const refreshProviders = useCallback(async (force = false) => {
    if (!canManaged) return null;
    const res = await fetchAgentProviders(force);
    if (!res) return null;
    setProviders(res.providers);
    setExternalWorking(Boolean(res.externalWorking));
    setProjectTrusted(res.trusted);
    setPermMode(res.permissionMode);
    setPendingApprovals(res.pending.approvals);
    return res;
  }, [canManaged]);
  const fastPoll = Boolean(
    pendingApprovals.length > 0 ||
    actionGate !== null ||
    externalWorking ||
    providers.some((p) => p.working || p.login?.inProgress || p.install?.inProgress),
  );
  useEffect(() => {
    if (!canManaged) return;
    let on = true;
    const tick = () => {
      if (!on || document.hidden) return;
      void refreshProviders(false);
    };
    const onVis = () => {
      if (!on || document.hidden) return;
      // Returning from an OAuth tab (especially mobile Safari): force-refresh auth status immediately.
      void refreshProviders(fastPoll);
    };
    tick();
    const t = setInterval(tick, fastPoll ? 1500 : 5000);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      on = false;
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [canManaged, fastPoll, refreshProviders]);
  const chooseProvider = useCallback((p: AgentProviderId | "external") => {
    setProviderPick(p);
    try { localStorage.setItem("board:agent-provider", p); } catch { /* ignore */ }
  }, []);
  const handleAgentPrefs = useCallback(
    (provider: AgentProviderId, patch: { model?: string; effort?: string }) => {
      // Optimistically apply locally so switching model or effort feels instant.
      setProviders((prev) =>
        prev.map((p) => {
          if (p.id !== provider) return p;
          const nextModel = patch.model ?? p.selectedModel ?? "auto";
          const nextMap = { ...(p.effortByModel ?? {}) };
          if (patch.effort !== undefined) nextMap[nextModel] = patch.effort;
          const opt = p.models?.find((m) => m.id === nextModel) ?? p.models?.[0];
          const supported = opt?.efforts ?? [];
          const candidate = patch.effort ?? nextMap[nextModel] ?? p.selectedEffort ?? opt?.defaultEffort;
          const nextEffort = !supported.length
            ? undefined
            : candidate && supported.includes(candidate)
              ? candidate
              : (opt?.defaultEffort && supported.includes(opt.defaultEffort) ? opt.defaultEffort : supported[0]);
          return {
            ...p,
            selectedModel: nextModel,
            selectedEffort: nextEffort,
            effortByModel: nextMap,
          };
        }),
      );
      void setAgentPrefs({ provider, ...patch }).then((res) => {
        if (!res.ok) return;
        setProviders((prev) =>
          prev.map((p) =>
            p.id !== provider
              ? p
              : {
                  ...p,
                  ...(res.model ? { selectedModel: res.model } : {}),
                  selectedEffort: res.effort,
                  ...(res.effortByModel ? { effortByModel: res.effortByModel } : {}),
                },
          ),
        );
      });
    },
    [],
  );
  const activeManagedProvider: AgentProviderId = useMemo(() => {
    if (providerPick && providerPick !== "external") return providerPick;
    const ready = providers.find((p) => p.installed && p.auth === "signed_in");
    if (ready) return ready.id;
    const installed = providers.find((p) => p.installed);
    return installed?.id ?? "claude";
  }, [providerPick, providers]);
  const externalWatching = Boolean(watch && takesPage(watch, page));
  const selectedProvider: AgentProviderId | "external" =
    providerPick === "external" && externalWatching
      ? "external"
      : providerPick && providerPick !== "external"
        ? providerPick
        : externalWatching
          ? "external"
          : activeManagedProvider;
  const activeProvObj = providers.find((p) => p.id === activeManagedProvider);
  const waitAgentLabel = activeProvObj?.label;
  // The first view (below) needs the canvas's width before anything is drawn.
  useState(() => setSide(sideDocked ? sideWidth() : 0));
  // The task field (SPEC §1–9): its words (kept while a thread is open), its drawing (board px: one
  // drawing may cross several nodes), its pen, the row that is unfolded, «done today» shown.
  const [taskText, setTaskText] = useState("");
  const draftsByPageRef = useRef<Map<string, string>>(new Map());
  const prevPageDraftRef = useRef(page);
  const taskTextLatestRef = useRef(taskText);
  taskTextLatestRef.current = taskText;
  // Save & restore per-page task drafts cleanly on page switch (02A).
  useEffect(() => {
    const prev = prevPageDraftRef.current;
    if (prev !== page) {
      draftsByPageRef.current.set(prev, taskTextLatestRef.current);
      prevPageDraftRef.current = page;
      setTaskText(draftsByPageRef.current.get(page) ?? "");
    }
  }, [page]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  // the saved preferences of this Mac, once at the start
  useEffect(() => void askPreferences(), []);
  const [archivedRow, setArchivedRow] = useState<{ n: number; on: boolean; toggle: () => void }>();
  const [taskInkOn, setTaskInkOn] = useState(false);
  // Two fields: with both on the screen each has its own words and its own drawing.
  // `inkSide`: whose pen draws (the last one pressed).
  const [sideText, setSideText] = useState("");
  const [inkSide, setInkSide] = useState(false);
  const inkSideRef = useRef(inkSide);
  inkSideRef.current = inkSide;
  const [taskInks, setTaskInks] = useState<{ mid: Stroke[]; side: Stroke[] }>({ mid: [], side: [] });
  const taskInk = inkSide ? taskInks.side : taskInks.mid;
  const setTaskInk = useCallback((next: (k: Stroke[]) => Stroke[], side = inkSideRef.current) => {
    setTaskInks((m) => (side ? { ...m, side: next(m.side) } : { ...m, mid: next(m.mid) }));
  }, []);
  // The pictures and files given to each field: files of this tab until the task goes.
  const [taskPics, setTaskPics] = useState<{ mid: File[]; side: File[] }>({ mid: [], side: [] });
  const taskPicsRef = useRef(taskPics);
  taskPicsRef.current = taskPics;
  const taskInkOnRef = useRef(false);
  taskInkOnRef.current = taskInkOn;
  const [unfold, setUnfold] = useState<string | null>(null);
  const [setupScreen, setSetupScreen] = useState<SetupScreen>("chat");
  const inPanel = TASK_TOOL_STAYS && agentOpen && setupScreen === "chat";
  const taskShownKey = `board:task-shown:${project}`;
  const [taskShown, setTaskShown] = useState<{ closed: boolean; open: boolean }>(() => {
    // Before, one answer stood for both. true = put away: with the panel closed it stays so.
    const old = `board:task-min:${project}`;
    if (readJson(old) === true && !readJson(taskShownKey)) writeJson(taskShownKey, { closed: false });
    removeJson(old);
    return { closed: true, open: false, ...readJson<{ closed?: boolean; open?: boolean }>(taskShownKey) };
  });
  const midShown = inPanel ? roomy && taskShown.open : taskShown.closed; // nothing stands beside a panel that takes the whole window
  const midShownRef = useRef(midShown);
  midShownRef.current = midShown;
  /** A draft that freym writes needs a field on the screen: for this visit, the person's answer stays as it is. */
  const showForDraft = () => setTaskShown((s) => ({ ...s, closed: true }));
  // The motion that runs now.
  const [taskGenie, setTaskGenie] = useState<"in" | "out" | null>(null);
  const taskGenieRef = useRef(taskGenie);
  taskGenieRef.current = taskGenie;
  /** The toolbar's button, the field's line and A. The answer is kept at the press: the panel can open or close during the motion. */
  const toggleTask = useCallback(() => {
    if (taskGenieRef.current || (inPanel && !roomy)) return;
    const answer = { [inPanel ? "open" : "closed"]: !midShownRef.current };
    setTaskShown((s) => ({ ...s, ...answer }));
    writeJson(taskShownKey, { ...readJson<object>(taskShownKey), ...answer });
    if (midShownRef.current) setTaskInkOn(false);
    setTaskGenie(midShownRef.current ? "in" : "out");
  }, [inPanel, roomy, taskShownKey]);
  // the motion, once the field and its button are both on screen
  useLayoutEffect(() => {
    if (!taskGenie) return;
    const field = document.querySelector<HTMLElement>(MID_FIELD);
    const btn = document.querySelector<HTMLElement>('.bd-toolbar [data-tool="agent"]');
    const end = () => {
      if (taskGenie === "out" && midShownRef.current) document.querySelector<HTMLTextAreaElement>(`${MID_FIELD} textarea`)?.focus();
      setTaskGenie(null);
    };
    if (!field || !btn) return end();
    let live = true;
    void genie(field, btn.getBoundingClientRect(), taskGenie).then(() => live && end());
    return () => {
      live = false;
    };
  }, [taskGenie]);
  // What is written stands in a field that is there (`gone` = the one that is not): it joins the words of the other one, never in
  // place of them. By what is in the field, not by the press: a file that is read, a send that fails and a page's own draft come later.
  const gone = inPanel && !midShown ? "mid" : inPanel || (agentOpen && !TASK_TOOL_STAYS) ? null : "side";
  useLayoutEffect(() => {
    if (!gone) return;
    const to = gone === "mid" ? "side" : "mid";
    const words = gone === "mid" ? taskText : sideText;
    if (words) {
      (gone === "mid" ? setSideText : setTaskText)((t) => (t.trim() ? `${t.trimEnd()}\n${words}` : words));
      (gone === "mid" ? setTaskText : setSideText)("");
    }
    if (taskInks[gone].length) setTaskInks((m) => ({ mid: [], side: [], [to]: [...m.mid, ...m.side] }));
    if (taskPics[gone].length) {
      setTaskPics((m) => ({ mid: [], side: [], [to]: [...m.mid, ...m.side].slice(0, TASK_PICS_MAX) }));
      if (taskPics.mid.length + taskPics.side.length > TASK_PICS_MAX) showToast(`A task takes at most ${TASK_PICS_MAX} files`, 4000);
    }
  }, [gone, taskText, sideText, taskInks, taskPics]);
  // Its caret and its pen go with it. The panel can open by itself while the person writes: without the caret the next letters are
  // the canvas's keys (V, T, Delete). Read here, before the field goes. On a phone it would bring the keyboard up.
  const caret = TASK_TOOL_STAYS && gone ? caretFromEnd(gone === "mid" ? MID_FIELD : SIDE_FIELD) : null;
  useLayoutEffect(() => {
    if (!gone) return;
    setPicked(null);
    if (gone === "mid") setInkSide(true);
    else if (inkSideRef.current) {
      setTaskInkOn(false); // the pen ends with the panel
      setInkSide(false);
    }
    if (caret === null) return;
    const el = document.querySelector<HTMLTextAreaElement>(`${gone === "mid" ? SIDE_FIELD : MID_FIELD} textarea`);
    el?.focus();
    requestAnimationFrame(() => el?.setSelectionRange(el.value.length - caret, el.value.length - caret)); // its words are in it now
  }, [gone]);
  /** A stroke picked by hand while a pen is on (SPEC §4): Delete removes it; `chip` = a phone's «Delete». */
  const [picked, setPicked] = useState<{ ink: "task" | "comment"; i: number; chip?: { x: number; y: number } } | null>(null);
  const pickedRef = useRef(picked);
  pickedRef.current = picked;
  const [showDone, setShowDone] = useState(false);
  /** Take the picked stroke out of its drawing (the task's, or the open comment's). */
  const removePicked = useCallback(() => {
    const p = pickedRef.current;
    if (!p) return;
    if (p.ink === "task") setTaskInk((k) => k.filter((_, i) => i !== p.i));
    else setInk((k) => ({ ...k, strokes: k.strokes.filter((_, i) => i !== p.i) }));
    setPicked(null);
  }, []);
  // A pen that stops drawing lets its pick go.
  useEffect(() => {
    setPicked((p) => (p && ((p.ink === "task" && !taskInkOn) || (p.ink === "comment" && !inkOn)) ? null : p));
  }, [taskInkOn, inkOn]);
  /** Tasks sent from this tab that the comments event has not brought yet: rows at once (SPEC §9). */
  const [pendingTasks, setPendingTasks] = useState<{ key: string; id?: string; text: string; nodes: string[]; at: number; queued: boolean; targetProvider?: AgentProviderId }[]>([]);
  /** Sent tasks still dropping out of the field (ui/fly.ts): their pill counts them when the drop ends. */
  const [inFlight, setInFlight] = useState<string[]>([]);
  /** Their comments, once the board server answered: out of the pills' counts and «Send N» until then. */
  const heldIds = useMemo(() => new Set(pendingTasks.flatMap((p) => (p.id && inFlight.includes(p.key) ? [p.id] : []))), [pendingTasks, inFlight]);
  useEffect(() => listenFrameScroll(artifactBase), [artifactBase]);
  useEffect(() => {
    if (isStatic) return;
  }, []);
  const scrollSpeed = usePanSpeed();
  useFingerPan(rf); // a finger on a Mac's screen: the canvas stays under it
  usePinchZoom(rf); // a pinch anywhere (a panel, the comment box, a live page) zooms the canvas
  // Two fingers over a tool's layer (Edit, Hand, Text, Pen) pan the canvas as the pane does: the layer lies over the nodes and took the wheel.
  // The comment tool's layer pans by itself (ui/CommentLayer.tsx); a pinch is zoomed by ui/pinch.ts first.
  useEffect(() => {
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey || e.defaultPrevented) return;
      if (!(e.target instanceof Element) || !e.target.closest(".bd-draw:not(.comment)")) return;
      e.preventDefault();
      wheelPan(rf, e);
    };
    window.addEventListener("wheel", onWheel, { passive: false });
    return () => window.removeEventListener("wheel", onWheel);
  }, [rf]);
  // ⌘Z / ⌘⇧Z (ui/history.ts): what this tab did to nodes, recorded once the board took it. The ↶
  // button shows while this page has a step: each change re-renders.
  const [, setHistoryRev] = useState(0);
  const history = useRef(null as unknown as History);
  history.current ??= new History(() => setHistoryRev((v) => v + 1));
  const undoOn = !isStatic;
  const record = useCallback((s: Step) => undoOn && history.current.push(s), [undoOn]);
  // The pen tool: the strokes of this use of the tool (board px), one sketch when the tool is left.
  const [pendingSketch, setPendingSketch] = useState<Stroke[]>([]);
  const sketchRef = useRef<Stroke[]>([]);
  /** Drawings the board did not take: the last one, and those of a page that was left, by page. */
  const unsaved = useRef<{ last: Stroke[]; pages: Map<string, Stroke[]> }>({ last: [], pages: new Map() });

  /** A node made just now (a sketch): selected as soon as the board shows it. */
  const selectNext = useRef<string | null>(null);
  const pickNext = useCallback((ns: FlowNode[]): FlowNode[] => {
    const id = selectNext.current;
    if (!id || !ns.some((n) => n.id === id)) return ns;
    selectNext.current = null;
    return ns.map((n) => (n.selected === (n.id === id) ? n : { ...n, selected: n.id === id }));
  }, []);

  /**
   * Save the strokes of this use of the pen tool as ONE sketch node: one op per drawing, never one per stroke. It is
   * selected when the board shows it, so it can be moved, resized or removed at once.
   */
  const commitSketch = useCallback(() => {
    const strokes = sketchRef.current;
    if (!strokes.length) return;
    sketchRef.current = [];
    const page = pageRef.current;
    const pts = strokes.flatMap((s) => s.points);
    const x0 = Math.min(...pts.map((p) => p[0])) - 8;
    const y0 = Math.min(...pts.map((p) => p[1])) - 8;
    const local = strokes.map((s) => ({ ...s, points: s.points.map(([x, y, p]) => [x - x0, y - y0, p] as [number, number, number]) }));
    void sendOp({ op: "add", kind: "sketch", strokes: local, page: pageRef.current, x: Math.round(x0), y: Math.round(y0) }).then((r) => {
      if (!r.ok) {
        notSaved(r, [], "The drawing was not saved");
        const again = strokes.every((s) => unsaved.current.last.includes(s));
        unsaved.current.last = strokes;
        if (pageRef.current === page) {
          // The strokes wait in the pen: the next end of the tool saves them. The first failure opens the
          // pen again; the same drawing a second time does not (a stopped server would hold the tool on).
          sketchRef.current = [...strokes, ...sketchRef.current];
          if (!again && toolRef.current === "move") setToolRaw((toolRef.current = "pen"));
          return;
        }
        unsaved.current.pages.set(page, [...(unsaved.current.pages.get(page) ?? []), ...strokes]);
      }
      // Keep the strokes on screen until the board shows the sketch node.
      setPendingSketch((cur) => cur.filter((s) => !strokes.includes(s)));
      if (r.ok && r.node) {
        record({ kind: "add", page, ids: [r.node.id] });
        selectNext.current = r.node.id;
        setNodes(pickNext);
      }
    });
  }, [pickNext, record]); // eslint-disable-line react-hooks/exhaustive-deps
  const toolRef = useRef<Tool>("move");
  const setTool = useCallback(
    (t: Tool) => {
      if (t !== "pen") commitSketch();
      if (t === "edit") setActiveId(null);
      toolRef.current = t;
      setToolRaw(t);
    },
    [commitSketch],
  );

  // ---- images and videos from this computer: the Image tool (I), a drop from Finder, ⌘V/Ctrl+V
  const canAddImages = !isStatic;
  const fileRef = useRef<HTMLInputElement>(null);
  const [dropping, setDropping] = useState<DropPlace | null>(null);
  const [imageNote, setImageNote] = useState<string | null>(null);
  const noteTimer = useRef<ReturnType<typeof setTimeout>>();
  /** A line in the note at the top, for a while. */
  const say = useCallback((text: string, ms = 6000) => {
    clearTimeout(noteTimer.current);
    setImageNote(text);
    noteTimer.current = setTimeout(() => setImageNote(null), ms);
  }, []);
  const notSaved = useCallback(
    (r: OpResult, back: string[] = [], what = "Not saved") => {
      if (!isStatic) say(`${what}: ${r.error ?? "the board did not take it"}`);
      if (!back.length) return;
      setNodes((ns) => {
        const have = new Map(ns.map((n) => [n.id, n]));
        return boardRef.current.nodes.flatMap((n) => {
          const cur = have.get(n.id);
          if (n.page !== pageRef.current) return [];
          return back.includes(n.id) && !busy.current.has(n.id) ? [nodeToFlow(n, cur)] : cur ? [cur] : [];
        });
      });
    },
    [say],
  );
  /** Uploads images and videos one by one: the first at `at` (else the middle of the view), the rest in a row. */
  const addImages = useCallback(
    async (files: File[], at?: { x: number; y: number }) => {
      const media = files.filter(isMediaFile);
      clearTimeout(noteTimer.current);
      if (!media.length) {
        if (files.length) {
          setImageNote("Not an image or video: PNG, JPEG, GIF, WebP, AVIF, HEIC, MP4, MOV or WebM");
          noteTimer.current = setTimeout(() => setImageNote(null), 4000);
        }
        return;
      }
      setTool("move");
      const start = at ?? rf.screenToFlowPosition({ x: canvasW() / 2, y: window.innerHeight / 2 });
      let next: { x: number; y: number; center: boolean } = { ...start, center: true };
      let error: string | undefined;
      const allVideos = media.every(isVideoFile);
      const allImages = media.every(isImageFile);
      const noun = allVideos ? "video" : allImages ? "image" : "file";
      setImageNote(media.length > 1 ? `Adding ${media.length} ${noun}s…` : `Adding the ${noun}…`);
      const page = pageRef.current;
      const added: string[] = [];
      for (const f of media) {
        const r = await uploadImage(f, { page, ...next });
        if (!r.ok || !r.node) {
          error = r.error ?? "the upload failed";
          continue;
        }
        added.push(r.node.id);
        next = { x: r.node.x + r.node.w + 60, y: r.node.y, center: false };
      }
      if (added.length) {
        record({ kind: "add", page, ids: added }); // one drop, one ⌘Z
        selectCopies.current = new Set(added);
        setNodes((ns) => ns.slice());
      }
      setImageNote(error ? `Not added: ${error}` : null);
      if (error) noteTimer.current = setTimeout(() => setImageNote(null), 6000);
    },
    [rf, setTool, record],
  );

  // A drop: the overlay (below) takes it over the whole window, so a live page under the pointer cannot. Where it falls
  // says who gets it.
  useEffect(() => {
    if (!canAddImages) return;
    const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      setDropping(dropPlace(e.clientX, e.clientY));
    };
    // A drop that misses the overlay must not open the file in the tab.
    const block = (e: DragEvent) => hasFiles(e) && e.preventDefault();
    window.addEventListener("dragenter", enter);
    window.addEventListener("dragover", block);
    window.addEventListener("drop", block);
    return () => {
      window.removeEventListener("dragenter", enter);
      window.removeEventListener("dragover", block);
      window.removeEventListener("drop", block);
    };
  }, [canAddImages]);

  // ---- ⌘C / ⌘V: copies of the selected nodes. The clipboard holds which nodes and how they lie (a
  // freym type) and, as text, what a person can paste somewhere else: a note's words, a file's
  // path, a URL. A paste puts the group's middle under the pointer (else the view's middle), on
  // the open page, and selects the copies. The board copies each local file (page-2.html).
  const canCopy = !isStatic;
  const clipKey = `board:clip:${project}`;
  const clipRef = useRef<SavedClip | null>(null);
  const pointerRef = useRef<{ x: number; y: number } | null>(null);
  const copied = useRef(false);
  const selectCopies = useRef<Set<string>>(new Set());
  useEffect(() => {
    const move = (e: PointerEvent) => {
      // Over the agent's sidebar it is on no place of the canvas: a paste goes to the view's middle.
      if (e.pointerType !== "touch") pointerRef.current = e.clientX < canvasW() ? { x: e.clientX, y: e.clientY } : null;
    };
    const leave = () => (pointerRef.current = null);
    window.addEventListener("pointermove", move, { capture: true, passive: true });
    document.documentElement.addEventListener("pointerleave", leave);
    return () => {
      window.removeEventListener("pointermove", move, { capture: true });
      document.documentElement.removeEventListener("pointerleave", leave);
    };
  }, []);
  const canUseClip = useCallback(
    (c: NodeClip | null | undefined): c is NodeClip =>
      Boolean(c && Array.isArray(c.items) && c.items.length > 0 && (c.slug ? c.slug === slug : c.project === project)),
    [project, slug],
  );
  /** The selected nodes as a clip (placeholders wait for a file: they are left out). */
  const collect = useCallback((): SavedClip | null => {
    const srcNodes = gpuModeRef.current ? nodesRef.current : rf.getNodes();
    const sel = srcNodes.filter((n) => n.selected && (n.data as BoardNode).state === undefined);
    if (!sel.length) return null;
    const boxes = sel.map((n) => {
      const d = n.data as BoardNode;
      return { id: n.id, x: n.position.x, y: n.position.y, w: n.measured?.width ?? n.width ?? d.w, h: n.measured?.height ?? n.height ?? d.h };
    });
    const x0 = Math.min(...boxes.map((b) => b.x));
    const y0 = Math.min(...boxes.map((b) => b.y));
    const text = sel
      .map((n) => {
        const d = n.data as BoardNode;
        return d.kind === "text" ? (d.text ?? "") : (d.src ?? d.title);
      })
      .join("\n\n");
    return {
      clip: {
        project,
        ...(slug ? { slug } : {}),
        items: boxes.map((b) => ({ id: b.id, dx: b.x - x0, dy: b.y - y0 })),
        w: Math.max(...boxes.map((b) => b.x + b.w)) - x0,
        h: Math.max(...boxes.map((b) => b.y + b.h)) - y0,
      },
      text,
      at: Date.now(),
    };
  }, [rf, project, slug]);
  const rememberClip = useCallback(
    (c: SavedClip) => {
      clipRef.current = c;
      writeJson(clipKey, c);
    },
    [clipKey, slug],
  );
  const pasteNodes = useCallback(
    async (clip: NodeClip, atScreen?: { x: number; y: number }) => {
      const p = atScreen ?? pointerRef.current ?? { x: canvasW() / 2, y: window.innerHeight / 2 };
      const at = rf.screenToFlowPosition(p);
      const x0 = at.x - clip.w / 2;
      const y0 = at.y - clip.h / 2;
      const items = clip.items.map((it) => ({ id: it.id, x: Math.round(x0 + it.dx), y: Math.round(y0 + it.dy) }));
      const page = pageRef.current;
      const r = await sendOp({ op: "copy", page, items });
      clearTimeout(noteTimer.current);
      if (!r.ok || !r.nodes) {
        setImageNote(`Not pasted: ${r.error ?? "the copy failed"}`);
        noteTimer.current = setTimeout(() => setImageNote(null), 6000);
        return;
      }
      if (r.nodes.length) record({ kind: "add", page, ids: r.nodes.map((n) => n.id) });
      // The copies come with the next board event (or came already): select them when they are there.
      selectCopies.current = new Set(r.nodes.map((n) => n.id));
      setNodes((ns) => ns.slice());
    },
    [rf, record, slug],
  );
  useEffect(() => {
    const want = selectCopies.current;
    if (!want.size || !nodes.some((n) => want.has(n.id))) return;
    selectCopies.current = new Set();
    setNodes((ns) => ns.map((n) => (Boolean(n.selected) === want.has(n.id) ? n : { ...n, selected: want.has(n.id) })));
    // A clone at another width: the page and its clone side by side in the view.
    const fit = fitCopies.current;
    fitCopies.current = [];
    if (fit.length) {
      requestAnimationFrame(() => {
        if (gpuModeRef.current) {
          const to = fitBoxes(boardRef.current.nodes.filter((n) => fit.includes(n.id)));
          if (to) void rf.setViewport(to, { duration: 300 });
        } else {
          void rf.fitView({ nodes: fit.map((id) => ({ id })), padding: 0.2, duration: 300 });
        }
      });
    }
  }, [nodes, rf]);

  /** ⌘Z / ⌘⇧Z: one step of this page, in the order pressed (a held key queues them). */
  const stepChain = useRef(Promise.resolve());
  // What the board answered to the last steps, while this tab still shows the node as it was before one of them: a held
  // ⌘Z compared the next step with that old place, and dropped it.
  // `was`: every state on the way, for the board events of a burst come later than the answers.
  const undid = useRef(new Map<string, { was: BoardNode[]; now: BoardNode }>());
  const undoStep = useCallback((dir: Dir) => {
    stepChain.current = stepChain.current
      .then(async () => {
        await saveNudge(); // the arrow keys' last move is the step to undo
        const s = history.current.take(dir, pageRef.current);
        if (!s) return;
        const shown = (id: string) => boardRef.current.nodes.find((n) => n.id === id);
        const r = await runStep(
          s,
          dir,
          async (op) => {
            const was = op.op === "set" ? shown(op.id) : undefined;
            const done = await sendOp(op);
            if (was && done.ok && done.node) {
              const u = undid.current.get(was.id);
              undid.current.set(was.id, { was: [...(u ? [...u.was, u.now] : []), was, shown(was.id) ?? was], now: done.node });
            }
            // An add that is undone at once: for the server the board is as it was, so it sends no event.
            if (done.ok && op.op === "rm" && shown(op.id)) {
              const b = boardRef.current;
              applyBoard({ ...b, nodes: b.nodes.filter((n) => n.id !== op.id), edges: (b.edges ?? []).filter((e) => e.source !== op.id && e.target !== op.id) });
            }
            return done;
          },
          (id) => {
            const n = shown(id);
            const u = undid.current.get(id);
            return n && u?.was.some((w) => sameNode(n, w)) ? u.now : n;
          },
        );
        if (r.step) history.current.put(dir, r.step);
        if (r.keep) history.current.back(dir, r.keep);
        if (r.select.length) {
          selectCopies.current = new Set(r.select);
          setNodes((ns) => ns.slice());
        }
        if (r.error) {
          clearTimeout(noteTimer.current);
          setImageNote(`Not ${dir === "undo" ? "undone" : "redone"}: ${r.error}`);
          noteTimer.current = setTimeout(() => setImageNote(null), 5000);
        }
      })
      .catch((e) => console.warn("board: undo failed", e));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!canCopy) return;
    const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
    const onCopy = (e: ClipboardEvent) => {
      copied.current = true;
      if (toolRef.current === "edit") return; // the Edit tool copies blocks of a page (ui/edit/EditLayer.tsx), never nodes
      if ((e.target as HTMLElement)?.closest?.("input, textarea, [contenteditable]:not([contenteditable='false'])")) return;
      if (window.getSelection()?.toString()) return; // words picked on the canvas copy as words
      const c = collect();
      if (!c || !e.clipboardData) return;
      e.preventDefault();
      e.clipboardData.setData("text/plain", c.text);
      e.clipboardData.setData(NODE_CLIP, JSON.stringify(c.clip));
      rememberClip(c);
    };
    const pasteSaved = (s: SavedClip, atScreen: { x: number; y: number }) => {
      if (canUseClip(s.clip)) void pasteNodes(s.clip, atScreen);
    };
    // Safari sends no copy event when no words are picked: then the text goes by the Clipboard API.
    // On macOS, Ctrl+V also fires no browser paste event (only ⌘V does), so check the local Mac
    // pasteboard for Finder-copied images/videos first, then fall back to the saved board clip.
    const onKey = (e: KeyboardEvent) => {
      if (toolRef.current === "edit") return;
      if ((e.target as HTMLElement)?.closest?.("input, textarea, [contenteditable]:not([contenteditable='false'])")) return;
      if (isMac && e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && keyLetter(e) === "v") {
        const local = clipRef.current ?? readJson<SavedClip>(clipKey);
        const localOk = Boolean(local && canUseClip(local.clip));
        const atScreen = pointerRef.current ?? { x: canvasW() / 2, y: window.innerHeight / 2 };
        e.preventDefault();
        const pasteBoardClip = () => {
            if (localOk) pasteSaved(local!, atScreen);
          };
        const page = pageRef.current;
        const atFlow = rf.screenToFlowPosition(atScreen);
        void pasteClipboardMedia({ page, ...atFlow, center: true }).then((r) => {
          if (r.nodes?.length) {
            record({ kind: "add", page, ids: r.nodes.map((n) => n.id) });
            selectCopies.current = new Set(r.nodes.map((n) => n.id));
            setNodes((ns) => ns.slice());
            if (r.error) {
              clearTimeout(noteTimer.current);
              setImageNote(`Not added: ${r.error}`);
              noteTimer.current = setTimeout(() => setImageNote(null), 6000);
            }
            return;
          }
          if (!r.ok && r.error) {
            clearTimeout(noteTimer.current);
            setImageNote(`Not added: ${r.error}`);
            noteTimer.current = setTimeout(() => setImageNote(null), 6000);
            return;
          }
          pasteBoardClip();
        });
        return;
      }
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || keyLetter(e) !== "c") return;
      copied.current = false;
      setTimeout(() => {
        if (copied.current || window.getSelection()?.toString()) return;
        const c = collect();
        if (!c) return;
        rememberClip(c);
        void navigator.clipboard?.writeText(c.text).catch(() => {});
      }, 0);
    };
    window.addEventListener("copy", onCopy);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("copy", onCopy);
      window.removeEventListener("keydown", onKey);
    };
  }, [canCopy, canUseClip, clipKey, collect, pasteNodes, record, rememberClip, rf]);

  // ⌘V: a picture or video on the clipboard (a screenshot, a Finder file, a browser image) becomes a
  // media node; nodes copied on this board paste here. Never in a text field.
  useEffect(() => {
    if (!canAddImages) return;
    const pasteSaved = (s: SavedClip, atScreen: { x: number; y: number }) => {
      if (canUseClip(s.clip)) void pasteNodes(s.clip, atScreen);
    };
    const onPaste = (e: ClipboardEvent) => {
      if ((e.target as HTMLElement)?.closest?.("input, textarea, [contenteditable]:not([contenteditable='false'])")) return;
      const fromFiles = Array.from(e.clipboardData?.files ?? []);
      const fromItems = fromFiles.length
        ? []
        : Array.from(e.clipboardData?.items ?? [])
            .filter((it) => it.kind === "file")
            .map((it) => it.getAsFile())
            .filter((f): f is File => Boolean(f));
      let files = [...fromFiles, ...fromItems].filter(isMediaFile);
      // Finder copies on macOS can attach a synthetic generic `image.png` icon alongside the real video file.
      if (files.some(isVideoFile)) {
        files = files.filter((f) => isVideoFile(f) || !/^image\.(png|tiff?)$/i.test(f.name));
      }
      const atScreen = pointerRef.current ?? { x: canvasW() / 2, y: window.innerHeight / 2 };
      if (files.length) {
        e.preventDefault();
        const atFlow = rf.screenToFlowPosition(atScreen);
        // A screenshot or unnamed clip arrives as "image.png" / "video.mp4": give it a readable name.
        void addImages(
          files.map((f) => {
            if (/^image\.\w+$/i.test(f.name)) return new File([f], `Pasted image.${f.name.split(".").pop()}`, { type: f.type });
            if (/^video\.\w+$/i.test(f.name)) return new File([f], `Pasted video.${f.name.split(".").pop()}`, { type: f.type });
            return f;
          }),
          atFlow,
        );
        return;
      }
      if (!canCopy || toolRef.current === "edit") return;
      const raw = e.clipboardData?.getData(NODE_CLIP);
      if (raw) {
        let parsed: NodeClip | null = null;
        try {
          parsed = JSON.parse(raw) as NodeClip;
        } catch {
          parsed = null;
        }
        if (canUseClip(parsed)) {
          e.preventDefault();
          void pasteNodes(parsed, atScreen);
        }
        return;
      }
      const plain = e.clipboardData?.getData("text/plain") ?? "";
      const tryLocalClipboardMedia = () => {
        if (isStatic) return;
        const page = pageRef.current;
        const atFlow = rf.screenToFlowPosition(atScreen);
        void pasteClipboardMedia({ page, ...atFlow, center: true }).then((r) => {
          if (r.nodes?.length) {
            record({ kind: "add", page, ids: r.nodes.map((n) => n.id) });
            selectCopies.current = new Set(r.nodes.map((n) => n.id));
            setNodes((ns) => ns.slice());
          }
          if (r.error) {
            clearTimeout(noteTimer.current);
            setImageNote(`Not added: ${r.error}`);
            noteTimer.current = setTimeout(() => setImageNote(null), 6000);
          }
        });
      };
      if (!plain) {
        tryLocalClipboardMedia();
        return;
      }
      const saved = clipRef.current && plain === clipRef.current.text ? clipRef.current : readJson<SavedClip>(clipKey);
      const localOk = Boolean(saved && plain === saved.text && canUseClip(saved.clip));
      {
        if (localOk) {
          e.preventDefault();
          pasteSaved(saved!, atScreen);
        } else {
          tryLocalClipboardMedia();
        }
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [canAddImages, canCopy, canUseClip, clipKey, addImages, pasteNodes, record, rf]);

  // Replies this viewer has read: comment id → reply count (per-viewer, so localStorage).
  const seenKey = `board:seen:${project}`;
  const [seen, setSeen] = useState<Record<string, number>>(() => readJson(seenKey) ?? {});

  // Results this viewer has clicked (per-viewer too). The first visit starts the clock: what was
  // there before is not "new".
  const checkedKey = `board:checked:${project}`;
  const [checked, setChecked] = useState<Checked>(() => {
    const c = readJson<Checked>(checkedKey);
    if (c && typeof c.since === "string" && c.ids && typeof c.ids === "object") return c;
    const first = { since: new Date().toISOString(), ids: {} };
    writeJson(checkedKey, first);
    return first;
  });
  /** Marks results as checked (others pass through); ids that left the board are dropped. */
  const check = useCallback(
    (ids: string[]) => {
      const b = boardRef.current;
      const todo = b.nodes.filter((n) => ids.includes(n.id) && isFresh(n, checked));
      if (!todo.length) return;
      setChecked((prev) => {
        const on = new Set(b.nodes.map((n) => n.id));
        const next: Checked = { since: prev.since, ids: {} };
        for (const [id, at] of Object.entries(prev.ids)) if (on.has(id)) next.ids[id] = at;
        for (const n of todo) next.ids[n.id] = n.readyAt!;
        writeJson(checkedKey, next);
        return next;
      });
    },
    [checked, checkedKey],
  );

  // The clock for "working" (30 min with no word = waiting again): a tick a minute while it matters.
  const [now, setNow] = useState(() => Date.now());
  const anyAgentRunning = useMemo(() => agents.some((a) => isAgentRunning(a, now)), [agents, now]);
  const anyPicked = useMemo(
    () =>
      comments.some((c) => c.status === "open" && (c.pickedAt || c.work)) ||
      jobs.some((j) => !j.doneAt) ||
      Object.keys(progress).length > 0 ||
      anyAgentRunning,
    [comments, jobs, progress, anyAgentRunning],
  );
  useEffect(() => {
    // An event sets the clock with its news (applyBoard, subscribe): one render. Set here only when no event did
    // (a local change): it was always set here, and each event drew every node twice.
    setNow((n) => (Date.now() - n < 1000 ? n : Date.now()));
    if (!anyPicked) return;
    const t = setInterval(() => setNow(Date.now()), anyAgentRunning ? 30_000 : 60_000);
    return () => clearInterval(t);
  }, [anyPicked, anyAgentRunning, comments, jobs, agents, progress]);

  // Nodes that blink for a moment after the corner pill shows them.
  const [flash, setFlash] = useState<Set<string>>(() => new Set());
  const flashTimer = useRef<ReturnType<typeof setTimeout>>();
  const blink = useCallback((ids: string[]) => {
    clearTimeout(flashTimer.current);
    setFlash(new Set());
    // a frame later, so the same nodes can blink again
    requestAnimationFrame(() => setFlash(new Set(ids)));
    flashTimer.current = setTimeout(() => setFlash(new Set()), 2200);
  }, []);

  // A #node=, #nodes=, or #v= link at start: no fit of the whole page (it ran after the link's and won).
  const [linkNode] = useState(() => {
    const h = parseHash();
    if (h.node && initial.nodes.some((n) => n.id === h.node)) return h.node;
    if (h.nodes?.some((id) => initial.nodes.some((n) => n.id === id))) return h.nodes[0];
    if (h.v) return "viewport";
    return undefined;
  });
  // The first page keeps the viewport saved before pages existed; a #v= link takes precedence on load.
  const [savedVp] = useState<Viewport | null>(() => {
    const v = parseHash().v;
    if (v) return v;
    const key = vpKey(page);
    const legacyKey = page === initial.pages[0].id ? `board:viewport:${project}` : null;
    const own = readJson<Viewport>(key);
    const raw = own ?? (legacyKey ? readJson<Viewport>(legacyKey) : null);
    if (!raw) return null;
    const onPage = initial.nodes.filter((n) => n.page === page);
    if (!onPage.length) return null;
    const view = typeof window === "undefined" ? { width: 0, height: 0 } : { width: canvasW(), height: window.innerHeight };
    if (viewportShowsAny(raw, onPage, view)) return raw;
    if (own) removeJson(key);
    else if (legacyKey) removeJson(legacyKey);
    return null;
  });
  const initialFitViewOptions = useMemo(() => ({ padding: fitPad(), maxZoom: 1 }), []);
  // The view of the first render: the link's nodes, the saved one, or the fit of the page (fitBoxes).
  const [firstVp] = useState<Viewport | null>(() => {
    const h = parseHash();
    const onPage = initial.nodes.filter((n) => n.page === page);
    if (linkNode && linkNode !== "viewport") {
      const ids = h.node === linkNode ? sectionNodes(initial.nodes, linkNode) : (h.nodes ?? []);
      return fitBoxes(onPage.filter((n) => ids.includes(n.id))) ?? savedVp;
    }
    return savedVp ?? fitBoxes(onPage);
  });
  /**
   * Fit the whole current page once React Flow has adopted and measured its nodes (avoids fitting
   * the previous page's nodes after a slow commit on a large board).
   */
  /** 100 %: the middle of the view stays; with a selection, the selection is in the middle (a tall node: its top). */
  const fullSize = useCallback(() => {
    const [W, H] = [canvasW(), window.innerHeight];
    const { x, y, zoom } = rf.getViewport();
    let at = { x: (W / 2 - x) / zoom, y: (H / 2 - y) / zoom };
    const n = boardRef.current.nodes.find((n) => n.page === pageRef.current && selectedIdsRef.current.includes(n.id));
    if (n) at = { x: n.x + Math.min(n.w, W - 80) / 2, y: n.y + Math.min(n.h, H - 200) / 2 };
    void rf.setViewport({ x: W / 2 - at.x, y: H / 2 - at.y, zoom: 1 }, { duration: 250 });
  }, [rf]);

  const fitPage = useCallback(
    (targetPage: string, duration = 0) => {
      if (gpuModeRef.current) {
        const to = fitBoxes(boardRef.current.nodes.filter((n) => n.page === targetPage));
        if (to) void rf.setViewport(to, duration ? { duration } : undefined);
        return;
      }
      let tries = 0;
      const go = () => {
        if (pageRef.current !== targetPage) return;
        const ids = boardRef.current.nodes.filter((n) => n.page === targetPage).map((n) => n.id);
        if (!ids.length) return;
        const measured = (id: string) => Boolean(rf.getInternalNode(id)?.measured?.width);
        const ready = ids.length <= 40 ? ids.every(measured) : ids.some(measured);
        if (!ready && tries++ < 40) return void setTimeout(go, 50);
        if (!ids.some((id) => rf.getInternalNode(id))) return;
        void rf.fitView({ padding: fitPad(), duration, maxZoom: 1 });
      };
      setTimeout(go, 30);
    },
    [rf],
  );

  const applyBoard = useCallback((b: Board) => {
    const prevBoard = boardRef.current;
    const prevPage = pageRef.current;
    const hadNodes = prevBoard.nodes.some((n) => n.page === prevPage);
    boardRef.current = b;
    for (const [id, u] of undid.current) {
      const n = b.nodes.find((x) => x.id === id);
      if (!n || sameNode(n, u.now) || !u.was.some((w) => sameNode(n, w))) undid.current.delete(id);
    }
    setBoard(b);
    setNow(Date.now());
    let p = prevPage;
    if (!b.pages.some((x) => x.id === p)) {
      p = firstActive(b).id; // the open page was removed
      pageRef.current = p;
      setPage(p);
    }
    setNodes((prev) => pickNext(flowFor(b, p, prev, busy.current)));
    const pageChanged = p !== prevPage;
    const onPage = b.nodes.filter((n) => n.page === p);
    if (onPage.length && (pageChanged || !hadNodes)) {
      // First node(s) landed on an empty page (e.g. from an agent/CLI/another tab) or the open page
      // was deleted: frame them if none are visibly inside the canvas.
      setTimeout(() => {
        if (pageRef.current !== p) return;
        const cur = boardRef.current.nodes.filter((n) => n.page === p);
        if (!cur.length) return;
        const view = { width: canvasW(), height: window.innerHeight };
        if (pageChanged) {
          const key = vpKey(p);
          const vp = readJson<Viewport>(key);
          if (vp && viewportShowsAny(vp, cur, view)) return void rf.setViewport(vp);
          if (vp) removeJson(key);
          fitPage(p, 0);
        } else if (!viewportShowsAny(rf.getViewport(), cur, view)) {
          fitPage(p, 250);
        }
      }, 60);
    }
  }, [pickNext, rf, fitPage, project]);

  // The event stream is open again after a break: the canvas shows what the board has. The server
  // sends no board when its hash is the one this tab had (src/server.ts), so nothing else would put it right.
  useEffect(() => {
    if (reconnectEpoch) setNodes((prev) => flowFor(boardRef.current, pageRef.current, prev, busy.current));
  }, [reconnectEpoch]);


  useEffect(
    () =>
      subscribe({
        board: applyBoard,
        // The clock with the news, in one render (the effect at `now`).
        comments: (c) => (setNow(Date.now()), setComments(c.comments)),
        // A write of the Edit tool is on its page already: that node does not reload (it would lose the
        // scroll); the other nodes of the same file do (a clone at another width: «Clone at width»).
        file: (src, sha) => {
          const by = ownWriter(sha);
          setRevs((r) => ({ ...r, [src]: (r[src] ?? 0) + 1 }));
          if (by) setOwnRevs((o) => ({ ...o, [by]: (o[by] ?? 0) + 1 }));
        },
        snaps: setSnaps,
        missing: (ids) => setMissing((prev) => (ids.length === prev.size && ids.every((id) => prev.has(id)) ? prev : new Set(ids))),
        stale: (ids) => setStale((prev) => (ids.length === prev.size && ids.every((id) => prev.has(id)) ? prev : new Set(ids))),
        progress: (p) => (setNow(Date.now()), setProgress(p)),
        agents: (a) => (setNow(Date.now()), setAgents(a)),
        watch: setWatch,
        status: onStatus,
      }),
    [applyBoard, onStatus],
  );


  /**
   * Bring nodes into view once React Flow has measured them (a heavy page takes a moment), then
   * run `then` (a blink). A fixed wait was too short on a big page, and the view stayed wide.
   */
  const focusNodes = useCallback(
    (ids: string[], then?: () => void) => {
      const onPage = pageRef.current;
      if (gpuModeRef.current) {
        const to = fitBoxes(boardRef.current.nodes.filter((n) => n.page === onPage && ids.includes(n.id)));
        if (to) void rf.setViewport(to, { duration: 300 });
        if (then) setTimeout(() => pageRef.current === onPage && then(), 350);
        return;
      }
      let tries = 0;
      const go = () => {
        if (pageRef.current !== onPage) return;
        if (!ids.every((id) => rf.getInternalNode(id)?.measured?.width) && tries++ < 80) return void setTimeout(go, 50);
        rf.fitView({ nodes: ids.map((id) => ({ id })), padding: fitPad(), duration: 300, maxZoom: 1 });
        if (then) setTimeout(() => pageRef.current === onPage && then(), 350);
      };
      setTimeout(go, 30);
    },
    [rf],
  );


  const goPage = useCallback(
    (next: string, focusNode?: string | string[], then?: () => void, at?: Viewport) => {
      const b = boardRef.current;
      if (!b.pages.some((p) => p.id === next)) return;
      // Preserve `focusNode = []` callers (e.g. a task's row) that position the viewport right after goPage.
      // `at` = the view to open the page with (a #v= link).
      if (next !== pageRef.current) {
        commitSketch(); // a drawing in progress stays on its own page
        void saveNudge();
        // Never save an empty page's viewport: leaving a freshly created page must not cache the
        // previous page's (possibly far-away) view.
        const prevPage = pageRef.current;
        if (b.nodes.some((n) => n.page === prevPage)) writeJson(vpKey(prevPage), rf.getViewport());
        else removeJson(vpKey(prevPage));
        pageRef.current = next;
        setPage(next);
        // The page's nodes come with its view (fitBoxes): React Flow gets both before it draws again, so no
        // node of the new page is drawn at the old view, and no node of the old page at the new one.
        const onNext = b.nodes.filter((n) => n.page === next);
        const ids = focusNode?.length ? [focusNode].flat() : [];
        const saved = readJson<Viewport>(vpKey(next));
        const to =
          at ??
          (ids.length
            ? fitBoxes(onNext.filter((n) => ids.includes(n.id)))
            : saved && viewportShowsAny(saved, onNext, { width: canvasW(), height: window.innerHeight })
              ? saved
              : fitBoxes(onNext));
        if (to) {
          flowStore.getState().setNodes(gpuModeRef.current ? [] : flowFor(b, next, rf.getNodes() as FlowNode[], busy.current));
          void rf.setViewport(to);
        }
        setNodes((prev) => flowFor(b, next, prev, busy.current));
        setActiveId(null);
        setWokenSettings(null);
        setHoverInteractiveId(null);
        setDeepFocusIds([]);
        setVisibleWidgetIds([]);
        closeThread();
        // A drawing of this page that was not saved when it was left: once more, now that the page is open.
        const waits = unsaved.current.pages.get(next);
        if (waits) {
          unsaved.current.pages.delete(next);
          unsaved.current.last = [];
          sketchRef.current = waits;
          setPendingSketch(waits);
          commitSketch();
        }
      }
      writeJson(pageKey, next);
      setView(next);
      if (focusNode?.length) return focusNodes([focusNode].flat(), then);
      if (at) return;
      // Wait a moment so React Flow knows the new page's nodes.
      setTimeout(() => {
        if (pageRef.current !== next) return;
        const onNext = boardRef.current.nodes.filter((n) => n.page === next);
        if (!onNext.length) {
          // Reset empty pages to a clean 100% origin instead of inheriting the previous page's view.
          void rf.setViewport(window.innerWidth < 760 ? { x: 16, y: 72, zoom: 1 } : { x: 240, y: 84, zoom: 1 });
          return;
        }
        const key = vpKey(next);
        const vp = readJson<Viewport>(key);
        if (vp && viewportShowsAny(vp, onNext, { width: canvasW(), height: window.innerHeight })) void rf.setViewport(vp);
        else {
          if (vp) removeJson(key);
          fitPage(next, 0);
        }
      }, 60);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rf, project, focusNodes, fitPage, blink, closeThread, commitSketch],
  );

  // Tell the server the page on start, and follow #page= / #node= / #nodes= / #v= links:
  // a link to a Title frames its whole section under the heading and blinks the title;
  // a link to a node or selection frames and blinks it; a #v= link restores that exact pan & zoom.
  // A link to what is gone says so, at the start once: this effect may run again.
  const goneSaid = useRef(false);
  useEffect(() => {
    setView(pageRef.current);
    const follow = (initialRun = false) => {
      const h = parseHash();
      const b = boardRef.current;
      if (h.node) {
        const nodePage = b.nodes.find((n) => n.id === h.node)?.page;
        if (nodePage) {
          const fitIds = sectionNodes(b.nodes, h.node);
          const show = () => blink([h.node!]);
          if (nodePage !== pageRef.current) goPage(nodePage, fitIds, show);
          else focusNodes(fitIds, show);
          return;
        }
      }
      if (h.nodes?.length) {
        const valid = h.nodes.filter((id) => b.nodes.some((n) => n.id === id));
        if (valid.length) {
          const targetPage = b.nodes.find((n) => n.id === valid[0])!.page;
          const onTarget = valid.filter((id) => b.nodes.find((n) => n.id === id)?.page === targetPage);
          const show = () => blink(onTarget);
          if (targetPage !== pageRef.current) goPage(targetPage, onTarget, show);
          else focusNodes(onTarget, show);
          return;
        }
      }
      const pageGone = Boolean(h.page) && !b.pages.some((p) => p.id === h.page);
      if ((h.node || h.nodes?.length || pageGone) && !(initialRun && goneSaid.current)) {
        showToast(`This link's ${h.node || h.nodes?.length ? "node" : "page"} is not on the board any more`, 4000);
      }
      if (initialRun) goneSaid.current = true;
      if (h.v) {
        if (h.page && h.page !== pageRef.current && b.pages.some((p) => p.id === h.page)) {
          goPage(h.page, [], undefined, h.v);
        } else if (!initialRun) {
          void rf.setViewport(h.v, { duration: 250 });
        }
        return;
      }
      if (h.page && h.page !== pageRef.current) goPage(h.page);
    };
    const start = parseHash();
    if (start.node || start.nodes?.length || (start.page && !boardRef.current.pages.some((p) => p.id === start.page))) follow(true);
    const onHash = () => follow(false);
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [rf, goPage, blink, focusNodes]);

  // Copy a deep link to a section/node, multi-selection, or the current viewport (⌘L / toolbar / … menu).
  const [linkToast, setLinkToast] = useState<{ text: string; alt?: { label: string; onClick: () => void } } | null>(null);
  const linkToastTimer = useRef<ReturnType<typeof setTimeout>>();
  const showToast = useCallback((text: string, ms = 1800, alt?: { label: string; onClick: () => void }) => {
    clearTimeout(linkToastTimer.current);
    setLinkToast(alt ? { text, alt } : { text });
    linkToastTimer.current = setTimeout(() => setLinkToast(null), ms);
  }, []);
  /** Files for a task: pasted into a field, or dropped on the sidebar or the field in the middle. They wait there for Send. */
  const giveFiles = useCallback(
    async (raw: File[], side: boolean, folders = 0) => {
      const got = await Promise.all(raw.map(holdTaskFile));
      const files = got.filter((f): f is File => typeof f !== "string");
      const key = side ? "side" : "mid";
      const room = TASK_PICS_MAX - taskPicsRef.current[key].length;
      setTaskPics((m) => ({ ...m, [key]: [...m[key], ...files].slice(0, TASK_PICS_MAX) }));
      const why = got.find((f): f is string => typeof f === "string") ?? (files.length > room ? `A task takes at most ${TASK_PICS_MAX} files` : folders ? "A folder cannot go to the agent: drop its files" : null);
      if (why) showToast(why, 4000);
      if (files.length) document.querySelector<HTMLTextAreaElement>(`${side ? SIDE_FIELD : MID_FIELD} textarea`)?.focus();
    },
    [showToast],
  );
  const selectedIdsRef = useRef<string[]>([]);
  const copyLink = useCallback(
    (explicitIds?: string[]) => {
      const b = boardRef.current;
      const ids = (explicitIds ?? selectedIdsRef.current).filter((id) => b.nodes.some((n) => n.id === id));
      const localBase = `${location.origin}${location.pathname}`;
      let targetPage: string;
      let target: BoardLinkTarget;
      if (ids.length === 1) {
        const n = b.nodes.find((x) => x.id === ids[0])!;
        targetPage = n.page;
        target = { type: "node", id: n.id, isSection: isTitleNode(n) };
      } else if (ids.length > 1) {
        const first = b.nodes.find((x) => x.id === ids[0])!;
        targetPage = first.page;
        target = { type: "nodes", ids };
      } else {
        targetPage = pageRef.current;
        target = { type: "viewport", viewport: rf.getViewport() };
      }
      const res = resolveBoardLink({ localBase, page: targetPage, includePageLocal: true, isLocalHost: true, target });
      void copyText(res.url).then((ok) => showToast(ok ? res.label : "Could not copy link"));
    },
    [rf],
  );

  // Only the canvas: the bars, the task field and the sidebar go; a small button stays for a person
  // who does not know the way back. Not kept: a reload shows everything. The keys are below, after `openAgent`.
  const [bare, setBare] = useState(false);
  const bareRef = useRef(bare);
  bareRef.current = bare;
  const showBarsRef = useRef<() => boolean>(() => false);
  useLayoutEffect(() => {
    document.documentElement.classList.toggle("bd-bare", bare);
    return () => document.documentElement.classList.remove("bd-bare");
  }, [bare]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest?.("input, textarea, [contenteditable='true']")) return;
      // The comment's pen first: Esc ends the drawing, the comment box stays.
      if ((e.key === "Delete" || e.key === "Backspace") && pickedRef.current) {
        e.preventDefault();
        return removePicked();
      }
      if (e.key === "Escape" && pickedRef.current) return setPicked(null);
      if (e.key === "Escape" && inkOnRef.current) return setInkOn(false);
      if (e.key === "Escape" && taskInkOnRef.current) return setTaskInkOn(false);
      // Only the canvas: Esc brings the bars back, when it has nothing else to close.
      if (e.key === "Escape" && bareRef.current && toolRef.current === "move" && !threadKeyRef.current && !document.querySelector('[role="dialog"], [role="menu"]')) showBarsRef.current();
      if (e.key === "Escape") {
        setDropping(null);
        setActiveId(null);
        setWokenSettings(null);
        closeThread();
        setTool("move"); // the pen tool: its strokes become one drawing, selected
      }
      // Enter ends a use of the pen tool too: one drawing, selected.
      if (e.key === "Enter" && toolRef.current === "pen") setTool("move");
      // ⌘Z / Ctrl+Z: first the last stroke that is not saved yet (the comment's drawing, or the pen
      // tool's); else the last change to the nodes of this page (⌘⇧Z: again). The Edit tool has its own.
      if ((e.metaKey || e.ctrlKey) && !e.altKey && keyLetter(e) === "z") {
        e.preventDefault();
        if (inkOnRef.current) {
          if (!e.shiftKey) setInk((i) => ({ ...i, strokes: i.strokes.slice(0, -1) }));
        } else if (taskInkOnRef.current) {
          if (!e.shiftKey) setTaskInk((k) => k.slice(0, -1));
        } else if (toolRef.current === "pen" && sketchRef.current.length) {
          if (!e.shiftKey) {
            sketchRef.current = sketchRef.current.slice(0, -1);
            setPendingSketch((cur) => cur.slice(0, -1));
          }
        } else if (undoOn && toolRef.current !== "edit") undoStep(e.shiftKey ? "redo" : "undo");
        return;
      }
      // ⌘L / Ctrl+L (and ⌘⇧L): copy a deep link to the selected section/node(s), or the current view.
      if ((e.metaKey || e.ctrlKey) && !e.altKey && keyLetter(e) === "l") {
        e.preventDefault();
        copyLink();
        return;
      }
      const plain = !e.metaKey && !e.ctrlKey && !e.altKey;
      const key = keyLetter(e); // the same buttons in a Russian (or any) layout
      if (!isStatic && plain && !e.shiftKey) {
        if (key === "v") setTool("move");
        if (key === "h") setTool("hand");
        if (key === "t") setTool("text");
        if (key === "n") setTool("note");
        if (key === "p") setTool("pen");
        if (key === "c") setTool("comment");
        if (key === "e" && !remoteMode && !isStatic) setTool("edit"); // no Edit tool on the site's canvas: it writes files
        if (key === "i") fileRef.current?.click();
        // A: the task field out of the toolbar, or back into it
        if (key === "a" && !isStatic) {
          // Only the canvas: A brings the bars back, with a field to write in.
          if (!bareRef.current) toggleTask();
          else if (!showBarsRef.current() && !midShownRef.current) toggleTask();
          else writeSoon();
        }
      }
      // Shift+1 fits the page, Shift+0 is 100 % (as in Figma). ⌘0 too: it also resets the zoom of the browser's page.
      if (e.shiftKey && e.code === "Digit1") fitPage(pageRef.current, 250);
      if (e.code === "Digit0" && !e.altKey && e.shiftKey !== (e.metaKey || e.ctrlKey)) fullSize();
      // ⌥⌘G toggles WebGL2 GPU Canvas
      if ((e.metaKey || e.ctrlKey) && e.altKey && e.code === "KeyG") {
        e.preventDefault();
        const next = !gpuCanvasOn();
        setGpuCanvas(next);
        showToast(next ? "GPU Canvas (WebGL2) enabled" : "Classic DOM Canvas enabled", 2200);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
    };
  }, [rf, fitPage, fullSize, setTool, commitSketch, closeThread, undoOn, undoStep, toggleTask, copyLink, showToast]);

  // ---- pins: the comments of this page at their points (ui/pinModel.ts)
  const pageOf = useMemo(() => new Map(board.nodes.map((n) => [n.id, n.page])), [board]);
  const groups = useMemo(() => groupPins(comments.filter((c) => c.kind !== "task"), pageOf, page), [comments, pageOf, page]);
  const threadGroup: PinGroup | undefined =
    threadKey === null
      ? undefined
      : threadKey === DRAFT
        ? draft?.group
        : (groups.find((g) => g.key === threadKey) ??
          (threadKey.endsWith("|node") ? { key: threadKey, nodeId: threadKey.slice(0, -"|node".length), comments: [] } : undefined));
  const threadNodeId = threadGroup?.nodeId ?? null;

  // A drawing belongs to the comment being written: another thread, or none, drops it and ends the pen. The pin
  // counts, not the draft: the page's state goes into the draft a moment later (placePin), and took the first
  // strokes away.
  useEffect(() => {
    setInk({ strokes: [] });
    setInkOn(false);
  }, [threadKey, draft?.group]);

  const release = (ids: string[]) => {
    for (const id of ids) busy.current.delete(id);
    setBusyCursor(false);
  };


  // ---- the arrow keys move the selected nodes (React Flow's own keys: 5 px, with Shift 20).
  // that was on screen only: the next board event put the nodes back. Now a short pause saves the burst: one op
  // for each node, one ⌘Z step.
  /** Where the arrows put each node; not sent yet. */
  const nudged = useRef(new Map<string, XYPosition>());
  const nudgeTimer = useRef<ReturnType<typeof setTimeout>>();
  const nudgeSent = useRef<Promise<void>>(Promise.resolve());
  /** Sends what waits (`leaving`: the tab closes now); resolves when the board has answered. */
  const saveNudge = useCallback(
    (leaving = false): Promise<void> => {
      clearTimeout(nudgeTimer.current);
      const items = [...nudged.current];
      nudged.current.clear();
      if (!items.length) return nudgeSent.current;
      const page = pageRef.current;
      const moved: { id: string; from: XYPosition; to: XYPosition }[] = [];
      const failed: string[] = [];
      let error: OpResult | undefined;
      const ops = items.map(async ([id, p]) => {
        const was = boardRef.current.nodes.find((n) => n.id === id);
        const to = { x: Math.round(p.x), y: Math.round(p.y) };
        if (!was || (was.x === to.x && was.y === to.y)) return;
        const from = { x: was.x, y: was.y };
        const r = await sendOp({ op: "set", id, ...to }, leaving);
        if (r.ok) return void moved.push({ id, from, to });
        failed.push(id);
        error = r;
      });
      return (nudgeSent.current = Promise.all([nudgeSent.current, ...ops]).then(() => {
        for (const [id] of items) if (!dragFrom.current.has(id) && !nudged.current.has(id)) busy.current.delete(id);
        if (moved.length) record({ kind: "move", page, items: moved });
        if (error) notSaved(error, failed);
      }));
    },
    [record, notSaved], // eslint-disable-line react-hooks/exhaustive-deps
  );
  useEffect(() => {
    const leave = () => void saveNudge(true);
    window.addEventListener("pagehide", leave);
    return () => window.removeEventListener("pagehide", leave);
  }, [saveNudge]);

  // ---- Shift while dragging: the move stays on one straight line
  /** Where each dragged node started, and where React Flow would put it now without Shift. */
  const dragFrom = useRef(new Map<string, XYPosition>());
  const dragRaw = useRef(new Map<string, XYPosition>());
  const shift = useRef(false);
  useEffect(() => {
    const set = (on: boolean) => {
      if (shift.current === on) return;
      shift.current = on;
      // Shift pressed or let go with the pointer still: the nodes jump to (or off) the line now.
      if (!dragRaw.current.size) return;
      const raw = new Map(dragRaw.current);
      setNodes((ns) => ns.map((n) => (raw.has(n.id) ? { ...n, position: straight(dragFrom.current.get(n.id), raw.get(n.id)!, on) } : n)));
    };
    const onKey = (e: KeyboardEvent) => e.key === "Shift" && set(e.type === "keydown");
    // The pointer carries the key too (the keys go to a page's frame when it has the focus).
    const onMove = (e: PointerEvent) => set(e.shiftKey);
    const onBlur = () => set(false);
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onKey);
    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keyup", onKey);
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("blur", onBlur);
    };
  }, []);
  const dragAt = useRef(0);
  const dragStart = (dragged: FlowNode[]) => {
    dragAt.current = Date.now();
    void saveNudge();
    for (const n of dragged) {
      busy.current.add(n.id);
      dragFrom.current.set(n.id, n.position);
    }
    setBusyCursor(true);
  };
  const dragStop = (_e: unknown, dragged: FlowNode[]) => {
    // A finger drag that a second finger turned into a pinch (a phone): no move; the nodes go back.
    // So does a finger that moved a selected node less than FINGER_DRAG_PX on screen: a tap. (A
    // drag threshold instead would make the node trail the finger by that much.)
    const tap = false;
    if (pinchedSince(dragAt.current)) {
      const from = new Map(dragFrom.current);
      dragFrom.current.clear();
      dragRaw.current.clear();
      setNodes((ns) => ns.map((n) => (from.has(n.id) ? { ...n, position: from.get(n.id)! } : n)));
      release(dragged.map((n) => n.id));
      return;
    }
    const page = pageRef.current;
    // React Flow hands over where the pointer put the nodes, not the line they are on.
    const moved: { id: string; from: { x: number; y: number }; to: { x: number; y: number } }[] = [];
    const failed: string[] = [];
    let error: OpResult | undefined;
    const ops = dragged.map((n) => {
      const from = dragFrom.current.get(n.id);
      const p = straight(from, n.position, shift.current);
      const x = Math.round(p.x);
      const y = Math.round(p.y);
      // A press that moved nothing writes nothing: on a copy's owner link it would otherwise
      // stamp a new move time and could beat a newer move made on the Mac.
      if (from && Math.round(from.x) === x && Math.round(from.y) === y) return Promise.resolve();
      const was = boardRef.current.nodes.find((b) => b.id === n.id);
      return sendOp({ op: "set", id: n.id, x, y }).then((r) => {
        if (r.ok && was) moved.push({ id: n.id, from: { x: was.x, y: was.y }, to: { x, y } });
        if (r.ok) return;
        failed.push(n.id);
        error = r;
      });
    });
    dragFrom.current.clear();
    dragRaw.current.clear();
    void Promise.allSettled(ops).then(() => {
      release(dragged.map((n) => n.id));
      if (moved.length) record({ kind: "move", page, items: moved }); // one drag, one ⌘Z
      if (error) notSaved(error, failed);
    });
  };

  const onNodesChange = useCallback(
    (input: NodeChange<FlowNode>[]) => {
      let changes = input.map((c) => {
        if (c.type !== "position" || !c.position || !dragFrom.current.has(c.id)) return c;
        dragRaw.current.set(c.id, c.position);
        return { ...c, position: straight(dragFrom.current.get(c.id), c.position, shift.current) };
      });
      // In GPU mode React Flow only knows its mounted DOM subset, so a plain click on a DOM node
      // would leave previously marquee-selected GPU-only cards selected. Clear unmounted selections
      // on exclusive selection while preserving modifier multi-select.
      if (gpuModeRef.current && !flowStore.getState().multiSelectionActive) {
        const pickedSel = new Set(changes.flatMap((c) => (c.type === "select" && c.selected ? [c.id] : [])));
        if (pickedSel.size) {
          const deselect = nodesRef.current
            .filter((n) => n.selected && !pickedSel.has(n.id) && !rf.getInternalNode(n.id))
            .map((n) => ({ type: "select" as const, id: n.id, selected: false }));
          if (deselect.length) changes = [...changes, ...deselect];
        }
      }
      // A place that is set and not dragged: an arrow key (a drag has its start in dragFrom, a resize no `dragging`).
      for (const c of changes) {
        if (c.type !== "position" || !c.position || c.dragging !== false || dragFrom.current.has(c.id)) continue;
        nudged.current.set(c.id, c.position);
        busy.current.add(c.id);
        clearTimeout(nudgeTimer.current);
        nudgeTimer.current = setTimeout(() => void saveNudge(), NUDGE_MS);
      }
      // A delete of several nodes is one step for ⌘Z; one at a time, so ⌘Z can put each back in
      // its place in the list (ui/history.ts).
      const gone = changes.flatMap((c) => (c.type === "remove" ? [c.id] : []));
      if (gone.length) {
        const page = pageRef.current;
        void (async () => {
          const done: string[] = [];
          let error: OpResult | undefined;
          for (const id of gone) removing.current.add(id);
          // ⌘Z brings a node back to where the arrows put it, and a settings node with the value picked just before
          for (const id of gone) valuesWaiting.get(id)?.();
          await Promise.all([saveNudge(), valuesSent.current]);
          for (const id of gone) {
            const r = await sendOp({ op: "rm", id });
            if (r.ok) done.push(id);
            else error = r;
            if (r.lost) break; // no answer: the rest would wait for the same
          }
          for (const id of gone) removing.current.delete(id);
          if (done.length) record({ kind: "remove", page, ids: done });
          if (error) notSaved(error, gone.filter((id) => !done.includes(id)), "Not deleted");
        })();
      }
      // A click on a new result = checked.
      const picked = changes.flatMap((c) => (c.type === "select" && c.selected ? [c.id] : []));
      if (picked.length) check(picked);
      setNodes((ns) => applyNodeChanges(changes, ns));
    },
    [check, record, notSaved, saveNudge],
  );
  useEffect(() => {
    if (threadNodeId) check([threadNodeId]);
  }, [threadNodeId, check]);

  /** These comments' replies count as read. */
  const markRead = useCallback(
    (list: Comment[]) =>
      setSeen((prev) => {
        let next = prev;
        for (const c of list) {
          if (c.replies.length > (prev[c.id] ?? 0)) {
            next = next === prev ? { ...prev } : next;
            next[c.id] = c.replies.length;
          }
        }
        if (next !== prev) writeJson(seenKey, next);
        return next;
      }),
    [seenKey],
  );
  // Opening a thread marks its replies as read (the replies pill's × marks all of them).
  useEffect(() => {
    if (!threadKey || threadKey === DRAFT) return;
    markRead(comments.filter((c) => pinKey(c) === threadKey));
  }, [threadKey, comments, markRead]);

  /** The user's comments that are not notes, each with its state now. */
  const states = useMemo(
    () =>
      comments
            .filter((c) => c.by === "you")
            .map((c) => ({ c, s: commentState(c, now), unseen: c.replies.length > (seen[c.id] ?? 0) })),
        [comments, now, seen],
  );

  const notes = useMemo(() => {
    const out: Record<string, NodeNotes> = {};
    for (const c of comments) if (c.by !== "you" && c.nodeId) (out[c.nodeId] ??= { open: 0, working: 0, unseen: 0, star: false }).star ||= c.text.trimStart().startsWith("★");
    for (const { c, s, unseen } of states) {
      if (!c.nodeId) continue; // on the canvas: its pin shows it
      const n = (out[c.nodeId] ??= { open: 0, working: 0, unseen: 0, star: false });
      // A question back from the agent: green while unread, then an open comment like before.
      if (s === "draft" || s === "waiting" || s === "working" || (s === "asks" && !unseen)) n.open++;
      if (s === "working") n.working++;
      if ((s === "done" || s === "asks") && unseen) n.unseen++;
    }
    return out;
  }, [comments, states]);

  /** The drafts: results of work that goes on now (src/drafts.ts), node → who makes it. One value until that changes. */
  const draftKey = useMemo(() => {
    if (isStatic || !board.nodes.some(madeFor)) return "";
    const working = states.filter(({ s }) => s === "working").map(({ c }) => c);
    return JSON.stringify([...draftNodes(board.nodes, workNow(working, jobs, now))]);
  }, [board, states, jobs, now]);
  const inProgress = useMemo(() => new Map<string, string>(draftKey ? JSON.parse(draftKey) : []), [draftKey]);

  /** New results: the agent added them and this viewer has not clicked them (a draft: when it is handed over). None in a read-only copy. */
  const fresh = useMemo(() => (isStatic ? new Set<string>() : new Set(board.nodes.filter((n) => isFresh(n, checked) && !inProgress.has(n.id)).map((n) => n.id))), [board, checked, inProgress]);

  /** Per page, for the page list: open comments (and how many the agent works on), new results. */
  const pageNotes = useMemo(() => {
    const out: Record<string, PageNotes> = {};
    const at = (p: string) => (out[p] ??= { open: 0, working: 0, asks: 0, fresh: 0 });
    for (const { c, s } of states) {
      const p = c.nodeId ? pageOf.get(c.nodeId) : c.page;
      if (!p || !(s === "draft" || s === "waiting" || s === "working" || s === "asks")) continue;
      at(p).open++;
      if (s === "working") at(p).working++;
      if (s === "asks" && asksNow(c, pageOf, comments)) at(p).asks++;
    }
    for (const id of fresh) at(pageOf.get(id)!).fresh++;
    return out;
  }, [pageOf, states, comments, fresh]);

  /** The corner pills' lists: their comments and results, and the lines of their panels. */
  const activity = useMemo(() => {
    type St = (typeof states)[number];
    const working = ({ s, c }: St) => s === "working" && !heldIds.has(c.id);
    const waiting = ({ s, c }: St) => s === "waiting" && !heldIds.has(c.id);
    const replied = ({ c, s }: St) => (s === "done" || s === "asks") && c.replies.length > (seen[c.id] ?? 0);
    const asks = states.filter(({ s, c }) => s === "asks" && asksNow(c, pageOf, comments)).map(({ c }) => c);
    const replyComments = states.filter((x) => replied(x) && !asks.includes(x.c)).map(({ c }) => c);
    const answers = new Map(replyRows(replyComments).map((r) => [r.id, r]));
    const agentWords = (c: Comment) => c.replies.filter((r) => r.by !== "you" && !r.by.startsWith("you ")).map((r) => r.text).join("\n");
    const waitComments = states.filter(waiting).map(({ c }) => c);
    const byId = new Map(board.nodes.map((n) => [n.id, n]));
    const pageName = (p: string) => board.pages.find((x) => x.id === p)?.title ?? p;
    /** Where a comment of a list sits: its node's title (or «canvas», «removed», «task») and its page. */
    const placeOf = (c: Comment) => {
      const n = c.nodeId ? byId.get(c.nodeId) : undefined;
      // A comment whose node was removed still counts (as before): no page, «removed».
      const p = n?.page ?? (c.nodeId ? page : (c.page ?? page));
      const where = n
        ? n.title?.trim() || n.text?.split("\n").find((l) => l.trim())?.trim() || (n.src ?? "").split("/").pop() || "untitled"
        : c.nodeId
          ? "removed"
          : c.kind === "task"
            ? "task"
            : "canvas";
      return { where, page: p, pageName: pageName(p) };
    };
    return {
      waitComments,
      // The «waiting» panel: one of them is on a page no agent takes
      // now (no watch runs, or a `--page` watch of another page) = it says how to start one; else its rows.
      waitFree: watch !== null && waitComments.some((c) => !takesPage(watch, c.nodeId ? pageOf.get(c.nodeId) : c.page)),
      // A task this tab just sent counts at once (the comments event brings it a moment later): the
      // pill it flies to is there when it lands.
      waitItems: [
        ...pendingTasks
          .filter((p) => !p.queued && !inFlight.includes(p.key) && !(p.id && comments.some((c) => c.id === p.id)))
          .map((p): WaitItem => ({ id: p.key, line: p.text, where: "task", page, pageName: pageName(page), at: p.at })),
        ...waitRows(waitComments).map(({ id, comment: c, line, at }): WaitItem => ({ id, line, ...placeOf(c), at })),
      ],
      replyComments,
      freshNodes: board.nodes.filter((n) => fresh.has(n.id)).map((n) => n.id),
      // «New» (ui/NewPanel.tsx): each thing once, the newest first. A question back is in «for you» only.
      news: newRows(
        [...answers.values()].map((r) => ({ id: r.id, at: r.at, text: agentWords(r.comment), nodeId: r.comment.nodeId })),
        board.nodes.filter((n) => fresh.has(n.id)).map((n) => ({ id: n.id, at: Date.parse(n.readyAt ?? "") || 0 })),
      ).map((r): NewItem => {
        const answer = r.kind === "answer" ? answers.get(r.id) : undefined;
        if (answer) return { ...r, line: answer.line, ...placeOf(answer.comment) };
        const n = byId.get(r.id)!;
        return { ...r, line: n.title?.trim() || (n.src ?? "").split("/").pop() || "untitled", where: "", page: n.page, pageName: pageName(n.page) };
      }),
      placeOf,
      // The «working» panel (ui/Working.tsx): in work, the questions back that still matter (their
      // node is there, ≤ 2 days old), the live jobs, what finished today (src/working.ts). Kept on
      // beside the task field's block.
      inWork: states.filter(working).map(({ c }) => c),
      // Until the user answers (a new comment there) or closes it: no age limit (src/working.ts).
      asks,
      liveJobs: jobs.filter((j) => !j.doneAt && now - Date.parse(j.at) < STALE_MS),
      // An answer that you have not read is in «New», not here too.
      done: doneToday(
        states.map(({ c }) => c).filter((c) => !answers.has(c.id)),
        jobs,
        now,
      ),
    };
  }, [board, states, fresh, jobs, now, pageOf, page, watch, pendingTasks, comments, inFlight, heldIds, seen]);

  /** A node's name in the field (the line, the @ list, a comment row): its title, else its first words. */
  const nodeName = useCallback(
    (id: string): string | undefined => {
      const n = boardRef.current.nodes.find((x) => x.id === id);
      if (!n) return undefined;
      return n.title?.trim() || (n.text ?? "").split("\n")[0].replace(/^#+\s*/, "").trim().slice(0, 40) || (n.kind === "sketch" ? "a sketch" : n.src ? (n.src.split("/").pop() ?? "untitled") : "a note");
    },
    [],
  );

  const block = useMemo(() => {
    const r = blockRows({ states, jobs, page, pageOf, nodeName, agent: watch?.agent, now, withDone: showDone, keep: unfold });
    const have = new Set(comments.map((c) => c.id));
    const rows: TaskRow[] = [...r.rows];
    for (const p of pendingTasks) {
      if (p.id && have.has(p.id)) continue;
      const c: Comment = { id: p.id ?? p.key, kind: "task", page, nodes: p.nodes, text: p.text, by: "you", at: new Date(p.at).toISOString(), status: "open", replies: [] };
      rows.push({ key: `t:${c.id}`, kind: "task", item: c, words: p.text.split("\n")[0], state: p.queued ? "queued" : "waiting", step: p.queued ? "queued · Send" : "waiting for an agent", who: watch?.agent ?? "Agent", at: p.at, nodes: p.nodes });
    }
    // Who works on which node: a soft ring and «◌ who · 3/5» in its label (SPEC §9), until it is done.
    const busy = new Map<string, string>();
    const workingRows: TaskRow[] = [];
    for (const row of rows) {
      if (row.state !== "working") continue;
      workingRows.push(row);
      const lbl = row.kind === "job" ? undefined : meterLabel((row.item as Comment).work);
      const tag = lbl ? `${row.who} · ${lbl}` : row.who;
      for (const id of row.nodes) busy.set(id, tag);
    }
    // The drafts of that work (src/drafts.ts): results made for it and not handed over, on any page.
    for (const [id, who] of inProgress) if (!busy.has(id)) busy.set(id, leadName(who, watch?.agent));
    return { rows, doneToday: r.doneToday, busy, workingRows };
  }, [states, jobs, page, pageOf, nodeName, watch, now, showDone, comments, pendingTasks, unfold, inProgress]);
  // The busy nodes as one stable value: a new map only when who works on which node changes (every
  // node reads the context, so a new map each minute would redraw them all).
  const busyKey = [...block.busy].map(([id, who]) => `${id}=${who}`).sort().join("|");
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const busyNodes = useMemo(() => block.busy, [busyKey]);

  // Live AI agent cursors for ALL actively working processes:
  //   - Comments (on a node or on the empty canvas)
  //   - General-agent tasks (on named nodes, canvas marks area, or page work area)
  //   - Terminal jobs (on mentioned nodes or page work area)
  //   - Live terminal AI sessions & subagents (Claude / Codex / Antigravity editing files,
  //     generating placeholders, or working on the board in general)
  // Never shown on idle/waiting/stale/failed placeholders when no agent is actively working.
  const rawAgentWork = useMemo(() => {
    const map = new Map<string, AgentCursorInfo>();
    const canvasItems: CanvasAgentCursorItem[] = [];
    const pageNodes = board.nodes.filter((n) => n.page === page);
    const byId = new Map(pageNodes.map((n) => [n.id, n]));
    const runningAgents = agents.filter((a) => isAgentRunning(a, now));
    const newestRunning =
      runningAgents.length > 1
        ? [...runningAgents].sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0]?.runtime
        : runningAgents[0]?.runtime;
    const defaultHint = runningAgents.length === 1 ? runningAgents[0].runtime : (watch?.agent ?? newestRunning);
    const coveredAgentIds = new Set<string>();
    const unplacedRows: { key: string; who: string; hint?: string }[] = [];
    let canvasSlot = 0;

    const marksBoxOf = (marks: Comment["marks"]): { x: number; y: number; w: number; h: number } | undefined => {
      if (!marks?.length) return undefined;
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const s of marks) {
        for (const pt of s.points ?? []) {
          const x = pt[0];
          const y = pt[1];
          if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
          if (x < minX) minX = x;
          if (y < minY) minY = y;
          if (x > maxX) maxX = x;
          if (y > maxY) maxY = y;
        }
      }
      if (!Number.isFinite(minX)) return undefined;
      return { x: minX, y: minY, w: Math.max(40, maxX - minX), h: Math.max(40, maxY - minY) };
    };

    const NODE_ID_RE = /\bn_[0-9a-z]{4,16}\b/g;

    // 1. Working rows from comments, general-agent tasks, and terminal jobs.
    for (const row of block.workingRows) {
      const whoBrand = detectAgentBrand(row.who);
      const matched =
        runningAgents.find((a) => a.targets?.includes(row.item.id)) ??
        runningAgents.find((a) => row.nodes.some((id) => a.targets?.includes(id) || matchNodesByFiles(pageNodes, a.files).includes(id))) ??
        (whoBrand ? runningAgents.find((a) => detectAgentBrand(a.runtime) === whoBrand) : undefined);
      if (matched) coveredAgentIds.add(matched.id);
      const hint = matched?.runtime ?? (row.kind === "job" ? defaultHint : (watch?.agent ?? defaultHint));

      if (row.kind === "job") {
        const j = row.item as Job;
        const text = `${j.title ?? ""} ${(j.lines ?? []).slice(-3).map((l) => l.text).join(" ")}`;
        const mentioned = [...new Set([...text.matchAll(NODE_ID_RE)].map((m) => m[0]))].filter((id) => byId.has(id));
        if (mentioned.length) {
          for (const id of mentioned) {
            const n = byId.get(id)!;
            map.set(id, resolveAgentCursor({ busyWho: row.who, nodeAgent: n.src ? undefined : n.agent, runtimeHint: hint }));
          }
        } else {
          unplacedRows.push({ key: row.key, who: row.who, hint });
        }
        continue;
      }

      const c = row.item as Comment;
      let placedOnNode = false;
      for (const id of row.nodes) {
        const n = byId.get(id);
        if (!n) continue;
        placedOnNode = true;
        let anchor: { x: number; y: number } | undefined;
        if (row.kind === "comment") {
          const pin = c.pin;
          if (pin?.in === "node") anchor = { x: pin.x, y: pin.y };
          else if (pin?.in === "page" && n.w > 0 && n.h > 0) anchor = { x: pin.x / n.w, y: pin.y / n.h };
        }
        map.set(id, resolveAgentCursor({ busyWho: row.who, nodeAgent: n.src ? undefined : n.agent, runtimeHint: hint, anchor }));
      }
      if (placedOnNode) continue;

      if (row.kind === "comment" && c.pin?.in === "canvas") {
        const area = canvasWorkArea(pageNodes, { pin: { x: c.pin.x, y: c.pin.y } });
        canvasItems.push({
          id: `canvas:${row.key}`,
          ...area,
          cursor: resolveAgentCursor({ busyWho: row.who, runtimeHint: hint, anchor: area.anchor }),
        });
      } else if (row.kind === "task") {
        const box = marksBoxOf(c.marks);
        if (box) {
          const area = canvasWorkArea(pageNodes, { marksBox: box });
          canvasItems.push({
            id: `canvas:${row.key}`,
            ...area,
            cursor: resolveAgentCursor({ busyWho: row.who, runtimeHint: hint, anchor: area.anchor }),
          });
        } else {
          unplacedRows.push({ key: row.key, who: row.who, hint });
        }
      }
    }

    // 2. Actively working placeholders: fresh progress OR targeted/owned by a live running agent.
    const PH_STALE_MS = 10 * 60_000;
    const PH_PENDING_LIVE_MS = 15 * 60_000;
    let activePlaceholders = 0;
    for (const n of pageNodes) {
      if (n.src || n.kind || n.state === "failed") continue;
      const pr = progress[n.id];
      const prAt = pr ? Date.parse(pr.at) : NaN;
      const hasFreshProgress = Boolean(pr && (!Number.isFinite(prAt) || now - prAt <= PH_STALE_MS));
      const directAgent = runningAgents.find(
        (a) => a.targets?.includes(n.id) || a.subagents?.some((s) => s.status === "running" && s.targets?.includes(n.id)),
      );
      const directSub = directAgent?.subagents?.find((s) => s.status === "running" && s.targets?.includes(n.id));
      const createdAt = Date.parse(n.createdAt);
      const recentPending =
        n.state === "pending" &&
        runningAgents.length > 0 &&
        ((Number.isFinite(createdAt) && now - createdAt <= PH_PENDING_LIVE_MS) ||
          Boolean(n.agent && runningAgents.some((a) => detectAgentBrand(n.agent) === detectAgentBrand(a.runtime))));
      if (!hasFreshProgress && !directAgent && !recentPending) continue;
      activePlaceholders++;
      const byBrand = !directAgent && n.agent ? runningAgents.find((a) => detectAgentBrand(n.agent) === detectAgentBrand(a.runtime)) : undefined;
      if (directAgent) coveredAgentIds.add(directAgent.id);
      else if (recentPending && runningAgents.length === 1) coveredAgentIds.add(runningAgents[0].id);
      else if (byBrand) coveredAgentIds.add(byBrand.id);
      map.set(
        n.id,
        resolveAgentCursor({
          progressAgent: pr?.agent,
          busyWho: directSub?.name,
          nodeAgent: n.agent,
          runtimeHint: directAgent?.runtime ?? byBrand?.runtime ?? defaultHint,
        }),
      );
    }

    // 3. Live terminal agents & running subagents editing existing screens on this page.
    for (const a of runningAgents) {
      let agentPlaced = false;
      for (const sub of a.subagents ?? []) {
        if (sub.status !== "running") continue;
        const subNodes = new Set<string>();
        for (const t of sub.targets ?? []) if (byId.has(t)) subNodes.add(t);
        for (const id of matchNodesByFiles(pageNodes, sub.files)) subNodes.add(id);
        for (const id of subNodes) {
          agentPlaced = true;
          if (!map.has(id)) {
            const n = byId.get(id);
            map.set(id, resolveAgentCursor({ busyWho: sub.name, nodeAgent: n?.src ? undefined : n?.agent, runtimeHint: a.runtime }));
          }
        }
      }
      const runNodes = new Set<string>();
      for (const t of a.targets ?? []) if (byId.has(t)) runNodes.add(t);
      for (const id of matchNodesByFiles(pageNodes, a.files)) runNodes.add(id);
      for (const id of runNodes) {
        agentPlaced = true;
        if (!map.has(id)) {
          const n = byId.get(id);
          map.set(id, resolveAgentCursor({ nodeAgent: n?.src ? undefined : n?.agent, runtimeHint: a.runtime }));
        }
      }
      if (agentPlaced) coveredAgentIds.add(a.id);
    }

    // 4. Unplaced page-level tasks / terminal jobs (when no active placeholders already show them).
    if (activePlaceholders === 0) {
      for (const row of unplacedRows) {
        const area = canvasWorkArea(pageNodes, { slot: canvasSlot++ });
        canvasItems.push({
          id: `canvas:${row.key}`,
          ...area,
          cursor: resolveAgentCursor({ busyWho: row.who, runtimeHint: row.hint }),
        });
      }
    }

    // 5. Live terminal agents running in this project that haven't matched a node/placeholder/task yet:
    //    show their cursor ONLY if they are not already scoped to a different page (via targets, files,
    //    or active comments/tasks/jobs on other pages) so cursors never wander onto unrelated pages.
    if (map.size === 0 && canvasItems.length === 0) {
      const nodePageById = new Map(board.nodes.map((n) => [n.id, n.page]));
      const commentPageById = new Map(comments.map((c) => [c.id, c.nodeId ? nodePageById.get(c.nodeId) : c.page]));
      const pagesOfAgent = (a: (typeof runningAgents)[number]): Set<string> => {
        const ps = new Set<string>();
        const addTarget = (t: string) => {
          const p = nodePageById.get(t) ?? commentPageById.get(t);
          if (p) ps.add(p);
        };
        for (const t of a.targets ?? []) addTarget(t);
        for (const id of matchNodesByFiles(board.nodes, a.files)) {
          const p = nodePageById.get(id);
          if (p) ps.add(p);
        }
        for (const sub of a.subagents ?? []) {
          if (sub.status !== "running") continue;
          for (const t of sub.targets ?? []) addTarget(t);
          for (const id of matchNodesByFiles(board.nodes, sub.files)) {
            const p = nodePageById.get(id);
            if (p) ps.add(p);
          }
        }
        return ps;
      };
      const otherPagesWorking =
        activity.inWork.some((c) => {
          const p = c.nodeId ? nodePageById.get(c.nodeId) : c.page;
          return p && p !== page;
        }) ||
        activity.liveJobs.some((j) => Boolean(j.page && j.page !== page));

      for (const a of runningAgents) {
        if (coveredAgentIds.has(a.id)) continue;
        const scopedPages = pagesOfAgent(a);
        // Agent is known to be working on other page(s), not this one -> keep this page clean.
        if (scopedPages.size > 0 && !scopedPages.has(page)) continue;
        // No targets on this page, and active tasks/jobs are happening on other pages -> don't show stray cursors here.
        if (scopedPages.size === 0 && otherPagesWorking) continue;
        const area = canvasWorkArea(pageNodes, { slot: canvasSlot++ });
        canvasItems.push({
          id: `canvas:agent:${a.id}`,
          ...area,
          cursor: resolveAgentCursor({ runtimeHint: a.runtime }),
        });
        if (canvasItems.length >= 3) break;
      }
    }

    return { map, canvasItems };
  }, [board.nodes, comments, page, block.workingRows, activity.inWork, activity.liveJobs, progress, agents, watch, now]);
  const agentCursorsKey = [...rawAgentWork.map]
    .map(([id, c]) => `${id}=${c.brand}:${c.label}:${c.color}:${c.anchor ? `${Math.round(c.anchor.x * 100)},${Math.round(c.anchor.y * 100)}` : ""}`)
    .sort()
    .join("|");
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const agentCursors = useMemo(() => rawAgentWork.map, [agentCursorsKey]);
  const canvasCursorsKey = rawAgentWork.canvasItems
    .map((it) => `${it.id}@${it.x},${it.y},${it.w},${it.h}=${it.cursor.brand}:${it.cursor.label}:${it.cursor.color}`)
    .join("|");
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const canvasAgentCursors = useMemo(() => rawAgentWork.canvasItems, [canvasCursorsKey]);
  // A pending task whose comment came (or that failed long ago) leaves the list.
  useEffect(() => {
    const have = new Set(comments.map((c) => c.id));
    const gone = (p: { key: string; id?: string }) => Boolean(p.id && have.has(p.id) && !inFlight.includes(p.key));
    setPendingTasks((ps) => (ps.some(gone) ? ps.filter((p) => !gone(p)) : ps));
  }, [comments, inFlight]);

  /**
   * A row of the «replies» or «waiting» panel: its page, a fit of its node (or its pin's place on the
   * canvas), a blink, and its thread. False when its node or page is gone (nothing to show).
   */
  const showThread = (c: Comment, kind: string): boolean => {
    const b = boardRef.current;
    const at = c.nodeId ? b.nodes.find((n) => n.id === c.nodeId)?.page : c.page;
    if (!at || !b.pages.some((p) => p.id === at)) return false;
    // A task has no pin: its page and a fit of the nodes it names. Its words show in its row of the «working» panel
    // (ui/Activity.tsx), and that row marks the answer as read.
    if (c.kind === "task") {
      if (at !== pageRef.current) goPage(at, []);
      const here = (c.nodes ?? []).filter((id) => b.nodes.some((n) => n.id === id && n.page === at));
      if (here.length) {
        setTimeout(() => {
          if (gpuModeRef.current) {
            const to = fitBoxes(boardRef.current.nodes.filter((n) => here.includes(n.id)));
            if (to) void rf.setViewport(to, { duration: 300 });
          } else {
            void rf.fitView({ nodes: here.map((id) => ({ id })), padding: fitPad(), duration: 300, maxZoom: 1 });
          }
        }, 120);
      }
      setTimeout(closeThread, 80);
      return true;
    }
    // Each row its own kind: a second press on one row never jumps to another page.
    reveal(`${kind}:${c.id}`, c.nodeId ? [c.nodeId] : [], c.nodeId ? [] : [c]);
    // After the page change (it closes the open thread).
    setTimeout(() => {
      setDraft(null);
      setThreadKey(pinKey(c));
    }, 80);
    return true;
  };

  // The block's done rows (they leave after ~10 min) and «+N done today» when nothing works (then the
  // clock above stops): a tick a minute while one of them shows, so they move on time.
  const panelClock = block.doneToday > 0 || block.rows.some((r) => r.state === "done" || r.state === "waiting") || activity.done.length > 0 || activity.asks.length > 0;
  useEffect(() => {
    if (!panelClock || anyPicked) return;
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, [panelClock, anyPicked]);

  // A phone's top line: the page pill on the left takes what the corner's first row (the
  // status pills, and «Send N comments» when it fits beside them) leaves. The corner tells its width
  // as --corner-w on the left column; a wider window does not read it.
  const leftRef = useRef<HTMLDivElement>(null);
  const cornerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const corner = cornerRef.current;
    const left = leftRef.current;
    if (!corner || !left) return;
    const measure = () => {
      const box = corner.getBoundingClientRect();
      const first = [...corner.children].map((k) => k.getBoundingClientRect()).filter((r) => r.width > 0 && r.top - box.top < 4);
      // One line down (ui/roomForWords.ts): the page's button has the whole line.
      const w = first.length && !corner.classList.contains("under") ? box.right - Math.min(...first.map((r) => r.left)) : 0;
      left.style.setProperty("--corner-w", `${Math.ceil(w)}px`);
      // The pill has the counts then: the page's own count gives its room to the page's name.
      left.classList.toggle("beside", w > 0 && Boolean(corner.querySelector(".bd-activity")));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(corner);
    for (const k of corner.children) ro.observe(k);
    // The pills come and go (a reply, Send N): watch the children too.
    const mo = new MutationObserver(() => {
      for (const k of corner.children) ro.observe(k);
      measure();
    });
    mo.observe(corner, { childList: true, attributes: true, attributeFilter: ["class"] });
    return () => {
      ro.disconnect();
      mo.disconnect();
    };
  }, []);

  /**
   * Shows the given nodes (and comments on the empty canvas): on this page if it has some, else on
   * the first page that does. A second press on the same list goes on to the next page that has
   * some. The nodes blink once.
   */
  const lastReveal = useRef<{ kind: string; page: string } | null>(null);
  const reveal = useCallback(
    (kind: string, ids: string[], onCanvas: Comment[] = []): string[] => {
      const b = boardRef.current;
      const has = (p: string) => b.nodes.some((n) => n.page === p && ids.includes(n.id)) || onCanvas.some((c) => c.page === p);
      const pages = b.pages.map((p) => p.id).filter(has);
      if (!pages.length) return [];
      const cur = pageRef.current;
      const again = lastReveal.current?.kind === kind && lastReveal.current.page === cur;
      const i = pages.indexOf(cur);
      const target = i >= 0 && !(again && pages.length > 1) ? cur : pages[(i + 1) % pages.length];
      const here = b.nodes.filter((n) => n.page === target && ids.includes(n.id)).map((n) => n.id);
      const point = onCanvas.find((c) => c.page === target)?.pin;
      lastReveal.current = { kind, page: target };
      if (here.length) {
        if (target !== cur) goPage(target, here);
        // A moment later, as everywhere here: a fit in the same tick as a state change does nothing.
        else {
          setTimeout(() => {
            if (gpuModeRef.current) {
              const to = fitBoxes(boardRef.current.nodes.filter((n) => here.includes(n.id)));
              if (to) void rf.setViewport(to, { duration: 300 });
            } else {
              void rf.fitView({ nodes: here.map((id) => ({ id })), padding: fitPad(), duration: 300, maxZoom: 1 });
            }
          }, 60);
        }
        blink(here);
      } else if (point) {
        if (target !== cur) goPage(target, []);
        setTimeout(() => rf.setCenter(point.x, point.y, { zoom: Math.max(rf.getZoom(), 0.6), duration: 300 }), 120);
      }
      return here;
    },
    [goPage, rf, blink],
  );

  // ---- the Edit tool (ui/edit/EditLayer.tsx): blocks of a local HTML page, never a web address ----
  const isEditable = useCallback((id: string) => {
    const n = boardRef.current.nodes.find((x) => x.id === id);
    return Boolean(n && isPageNode(n) && n.src && !/^https?:\/\//i.test(n.src) && /\.html?$/i.test(n.src));
  }, []);
  /** A page that shows its picture becomes live: it is selected. */
  const wakeNode = useCallback(
    (id: string, keep = false) =>
      setNodes((ns) =>
        ns.map((n) => {
          const on = n.id === id || (keep && Boolean(n.selected));
          return Boolean(n.selected) === on ? n : { ...n, selected: on };
        }),
      ),
    [],
  );
  /** The «Edit» pill in a selected page's label: the Edit tool, on that page (it becomes live). */
  const startEdit = useCallback(
    (id: string) => {
      wakeNode(id);
      setTool("edit");
    },
    [wakeNode, setTool],
  );

  /**
   * A phone's «…» → Delete: the node goes to the board's trash (op rm, as
   * the Mac's Delete key), and a dark note at the bottom offers Undo for 6 s (op restore: the same
   * node, id and place). It leaves the canvas at once; a failed delete puts it back.
   */
  type Removed = { id: string; title: string; error?: string; step?: Step };
  const [removed, setRemoved] = useState<Removed | null>(null);
  const removedTimer = useRef<ReturnType<typeof setTimeout>>();
  const showRemoved = useCallback((r: Removed | null) => {
    clearTimeout(removedTimer.current);
    setRemoved(r);
    if (r) removedTimer.current = setTimeout(() => setRemoved(null), REMOVED_MS);
  }, []);
  const removeNode = useCallback(
    (id: string) => {
      const was = boardRef.current.nodes.find((n) => n.id === id);
      let old: FlowNode | undefined;
      setNodes((ns) => {
        old = ns.find((n) => n.id === id);
        return ns.filter((n) => n.id !== id);
      });
      removing.current.add(id);
      valuesWaiting.get(id)?.();
      void valuesSent.current.then(() => sendOp({ op: "rm", id })).then((r) => {
        removing.current.delete(id);
        if (r.ok) {
          // One step for ↶ too: the note's Undo and ↶ are the same undo.
          const step: Step | undefined = was ? { kind: "remove", page: was.page, ids: [id] } : undefined;
          if (step) record(step);
          return showRemoved({ id, title: was?.title ?? "the node", step });
        }
        if (old) setNodes((ns) => (ns.some((n) => n.id === id) ? ns : [...ns, old!]));
        showRemoved({ id, title: was?.title ?? "the node", error: r.error ?? "the board did not take it" });
      });
    },
    [showRemoved, record],
  );
  const undoRemove = useCallback(() => {
    const r = removed;
    showRemoved(null);
    if (r && !r.error)
      void sendOp({ op: "restore", id: r.id }).then((res) => {
        if (!res.ok) return notSaved(res, [], "Not undone");
        if (r.step) history.current.undoneElsewhere(r.step);
      });
  }, [removed, showRemoved, notSaved]);

  // The project's cover: the nodes on it, and the «…» item that adds or takes one off.
  // The board event that follows the write redraws the labels; a 4th drops the oldest on the server.
  const covered = useMemo(() => new Set((board.cover ?? []).map((c) => c.id)), [board.cover]);
  const setCover = useCallback((id: string, on: boolean) => {
    void sendOp({ op: on ? "cover-add" : "cover-rm", id }).then((r) => {
      if (!r.ok) return notSaved(r);
      if (r.board) applyBoard(normalize(r.board));
    });
  }, [applyBoard, notSaved]);

  // «Clone at width»: the same file beside the node at a standard screen
  // size; an edit of the file shows in every width. One ⌘Z step; the clone is selected and both are fitted.
  const fitCopies = useRef<string[]>([]);
  const cloneAt = useCallback(
    async (id: string, w: number, h: number) => {
      const page = pageRef.current;
      const r = await sendOp({ op: "copy", page, same: true, items: [{ id, w, h }] });
      clearTimeout(noteTimer.current);
      if (!r.ok || !r.nodes?.length) {
        setImageNote(`Not cloned: ${r.error ?? "the clone failed"}`);
        noteTimer.current = setTimeout(() => setImageNote(null), 6000);
        return;
      }
      record({ kind: "add", page, ids: r.nodes.map((n) => n.id) });
      selectCopies.current = new Set(r.nodes.map((n) => n.id));
      fitCopies.current = [id, ...r.nodes.map((n) => n.id)];
      setNodes((ns) => ns.slice());
    },
    [record],
  );

  const [wokenSettings, setWokenSettings] = useState<string | null>(null);
  const [pinnedSettings, setPinnedSettings] = useState<{ id: string; anchor?: { x: number; y: number } } | null>(null);
  const togglePinSettings = useCallback((id: string, anchor?: { x: number; y: number }) => {
    setPinnedSettings((cur) => (cur?.id === id ? null : { id, anchor }));
  }, []);
  const pinnedSettingsNode = useMemo(() => {
    if (!pinnedSettings) return null;
    const n = board.nodes.find((x) => x.id === pinnedSettings.id && x.kind === "settings");
    return n && n.page === page ? n : null;
  }, [board.nodes, pinnedSettings, page]);
  useEffect(() => {
    if (pinnedSettings && !board.nodes.some((x) => x.id === pinnedSettings.id && x.kind === "settings")) {
      setPinnedSettings(null);
    }
  }, [board.nodes, pinnedSettings]);
  const wakeSettings = useCallback((id: string) => {
    // One page stays live after it (ui/recentPages.ts); several are `keptNow` while their settings node is in use.
    const pages = (boardRef.current.edges ?? []).filter((e) => e.source === id);
    if (pages.length === 1) touchPage(pages[0].target);
    setWokenSettings((cur) => (cur === id ? cur : id));
  }, []);
  const settingsValues = useCallback((targetId: string) => {
    const b = boardRef.current;
    const t = b.nodes.find((n) => n.id === targetId);
    const s = settingsOn(b, targetId);
    const merged = { ...(t?.preset ?? {}), ...(s?.values ?? {}) };
    return Object.keys(merged).length ? merged : undefined;
  }, []);
  const selKey = nodes.filter((n) => n.selected && n.type === "settings").map((n) => n.id).join(",");
  // Split into `keptNow` (settings node selected/pinned/tweaked or owner actively interacting on shared link → live immediately)
  // and `kept` (holds non-default values → live once ≥ KEPT_PX on screen, so far-out overview stays on snapshots).
  const { kept, keptNow } = useMemo(() => {
    const out = new Set<string>();
    const now = new Set<string>();
    const sel = new Set(selKey.split(",").filter(Boolean));
    for (const e of board.edges ?? []) {
      const s = board.nodes.find((n) => n.id === e.source);
      if (!s) continue;
      if (sel.has(s.id) || pinnedSettingsNode?.id === s.id || wokenSettings === s.id) {
        now.add(e.target);
        out.add(e.target);
        continue;
      }
      const raw = s.values ?? {};
      if (!Object.keys(raw).length) continue;
      out.add(e.target);
    }
    return { kept: out, keptNow: now };
  }, [board, selKey, pinnedSettingsNode?.id, wokenSettings]);
  // A page that (re)loads asks for its values: the board's (a mounted settings node also answers, later, with its own unsaved ones).
  // A settings clone gets its own values, under the wired node's: the same file, its own look.
  useEffect(
    () =>
      onFrameMessage((d, w) => {
        if ((d as { freym?: unknown })?.freym !== "settings") return;
        const target = nodeOfWindow(w);
        if (!target) return;
        const s = settingsOn(boardRef.current, target);
        const preset = boardRef.current.nodes.find((n) => n.id === target)?.preset;
        if (s || preset) postFrame(target, { freym: "settings-set", values: { ...(preset ?? {}), ...(s?.values ?? {}) } });
      }),
    [],
  );
  // A clone's own values that change on the board (another tab, «Make default» on its settings node): its frame again.
  const presetsKey = JSON.stringify(board.nodes.filter((n) => n.preset).map((n) => [n.id, n.preset]));
  useEffect(() => {
    for (const n of boardRef.current.nodes) {
      if (!n.preset) continue;
      const s = settingsOn(boardRef.current, n.id);
      postFrame(n.id, { freym: "settings-set", values: { ...n.preset, ...(s?.values ?? {}) } });
    }
  }, [presetsKey]);
  const settingsTargets = useCallback(
    (id: string) => (board.edges ?? []).filter((x) => x.source === id).flatMap((e) => board.nodes.find((n) => n.id === e.target) ?? []),
    [board],
  );
  const settingsActions = useMemo(
    () => ({
      settingsInfo,
      setValues: (id: string, values: Record<string, number | string | boolean>) => {
        const sent = sendOp({ op: "set", id, values: Object.keys(values).length ? values : null }).then((r) => r.ok || notSaved(r));
        valuesSent.current = Promise.all([valuesSent.current, sent]).then(() => {});
      },
      setPreset: (id: string, preset: Record<string, number | string | boolean>) => void sendOp({ op: "set", id, preset }).then((r) => r.ok || notSaved(r)),
      settingsSave: async (target: string, sha: string, values: Record<string, number | string | boolean>) => {
        const r = await settingsSave({ node: target, sha, values });
        if (!r.ok) {
          clearTimeout(noteTimer.current);
          const n = boardRef.current.nodes.find((x) => x.id === target);
          setImageNote(`Make default${n?.title ? ` («${n.title}»)` : ""}: ${r.error}`);
          noteTimer.current = setTimeout(() => setImageNote(null), 6000);
          if (r.status === 409) {
            const src = boardRef.current.nodes.find((n) => n.id === target)?.src;
            if (src) setRevs((cur) => ({ ...cur, [src]: (cur[src] ?? 0) + 1 }));
            return { stale: true as const };
          }
          return false;
        }
        return { sha: r.sha };
      },
      settingsSaved: async (id: string, pages: string[], note: string, partly?: boolean) => {
        if (!partly) {
          clearTimeout(noteTimer.current);
          setImageNote(null);
          void sendOp({ op: "set", id, values: null });
        }
        const page = boardRef.current.nodes.find((n) => n.id === pages[0])?.page;
        if (page) record({ kind: "file", page, nodes: pages });
        // The agent puts them into the project's code and keeps them for later designs (agent-help «Settings node»).
        const sent = Boolean(await addComment({ op: "add", nodeId: pages[0], text: note, send: true }));
        if (!sent && !partly) {
          setImageNote("Make default: saved in the page, but the comment to the agent did not go");
          noteTimer.current = setTimeout(() => setImageNote(null), 6000);
        }
        return { sent };
      },
      settingsClone: async (pages: { node: string; sha: string }[], values: Record<string, number | string | boolean>) => {
        const r = await settingsClone({ ...(pages.length === 1 ? pages[0] : { nodes: pages }), values });
        if (!r.ok) {
          clearTimeout(noteTimer.current);
          setImageNote(`Clone: ${r.error}`);
          noteTimer.current = setTimeout(() => setImageNote(null), 6000);
          if (r.status === 409) {
            const srcs = new Set(pages.flatMap((p) => boardRef.current.nodes.find((n) => n.id === p.node)?.src ?? []));
            setRevs((cur) => ({ ...cur, ...Object.fromEntries([...srcs].map((src) => [src, (cur[src] ?? 0) + 1])) }));
          }
          return;
        }
        if (r.board) applyBoard(normalize(r.board));
        const made = r.nodes ?? (r.node ? [r.node] : []);
        if (made.length) {
          const ids = new Set(made.map((n) => n.id));
          record({ kind: "add", page: made[0].page, ids: [...ids] });
          setNodes((ns) => ns.map((n) => (ids.has(n.id) ? { ...n, selected: true } : n.selected ? { ...n, selected: false } : n)));
        }
      },
    }),
    [record, applyBoard],
  );
  // The wires of this page; a wire is coral while its settings node is selected, «N changed» while it holds values.
  const edges = useMemo<WireEdgeType[]>(() => {
    const sel = new Set(nodes.filter((n) => n.selected).map((n) => n.id));
    const byId = new Map(board.nodes.map((n) => [n.id, n]));
    return (board.edges ?? [])
      .filter((e) => e.page === page && byId.has(e.source) && byId.has(e.target))
      .map((e) => ({
        id: e.id,
        source: e.source,
        target: e.target,
        type: "wire" as const,
        selectable: false,
        focusable: false,
        deletable: false,
        // «N changed» once, on the first wire of the node.
        data: { sel: byId.get(e.source)!.kind === "settings" && sel.has(e.source), changed: board.edges!.find((x) => x.source === e.source) === e ? Object.keys(byId.get(e.source)?.values ?? {}).length : 0 },
      }));
  }, [board, page, nodes]);
  const wired = useMemo(() => new Set((board.edges ?? []).map((e) => e.target)), [board.edges]);
  // A page that gets its first wire (or loses it) gets a handle for it (ui/HtmlNode.tsx): it is measured again,
  // else React Flow knows no place where the wire ends and does not draw it.
  const wiredWas = useRef(wired);
  useEffect(() => {
    const was = wiredWas.current;
    wiredWas.current = wired;
    const turned = (id: string) => was.has(id) !== wired.has(id);
    if (![...was, ...wired].some(turned)) return;
    setNodes((ns) => ns.map((n) => (turned(n.id) && n.measured ? ({ ...n, measured: undefined } as FlowNode) : n)));
  }, [wired]);

  const nopicNow = useRef({ board, snaps, missing, stale });
  nopicNow.current = { board, snaps, missing, stale };
  const inViewSent = useRef("");
  const pickNopic = useCallback(() => {
    if (allLive) return;
    const v = rf.getViewport();
    if (!(v.zoom > 0)) return;
    const x0 = -v.x / v.zoom;
    const y0 = -v.y / v.zoom;
    const x1 = x0 + canvasW() / v.zoom;
    const y1 = y0 + window.innerHeight / v.zoom;
    const cx = (x0 + x1) / 2;
    const cy = (y0 + y1) / 2;
    const { board: b, snaps: s, missing: gone, stale: old } = nopicNow.current;
    const pg = pageRef.current;
    const far = (n: BoardNode) => Math.hypot(n.x + n.w / 2 - cx, n.y + n.h / 2 - cy);
    // In view, with a file, and no picture yet or an old one: nearest the middle first. A file not on this Mac never gets one.
    const seen = b.nodes.filter((n) => n.page === pg && !!n.src && (!s[n.id] || old.has(n.id)) && !gone.has(n.id) && n.x < x1 && n.x + n.w > x0 && n.y < y1 && n.y + n.h > y0).sort((a, c) => far(a) - far(c));
    // On mobile/touch, never auto-boot oversized unsnapped pages (e.g. 1440×45,000 px strips) into live
    // iframes on load: iOS WebKit OOM-crashes the tab before the snapshot arrives. On desktop, allow up to
    // NOPIC_LONG_DESKTOP (3) long unsnapped pages to run live within NOPIC_LIVE (4).
    const pick = pickNopicIds(
      seen.filter((n) => mediaKind(n.src!) === null),
      { coarse: IS_COARSE, limit: NOPIC_LIVE },
    );
    setNopicLive((prev) => (pick.length === prev.size && pick.every((id) => prev.has(id)) ? prev : new Set(pick)));
    const key = `${pg}:${seen.map((n) => n.id).join(",")}`;
    if (seen.length && key !== inViewSent.current) {
      inViewSent.current = key;
      setInView(pg, seen.map((n) => n.id));
    }
  }, [rf]);
  useEffect(() => {
    pickNopic();
    // Again once a page's view is restored or fitted (that move fires no onMoveEnd).
    const t = setTimeout(pickNopic, 400);
    return () => clearTimeout(t);
  }, [board, snaps, missing, stale, page, pickNopic]);
  useEffect(() => {
    window.addEventListener("resize", pickNopic);
    return () => window.removeEventListener("resize", pickNopic);
  }, [pickNopic]);

  // Few still pages in view run live (src/livepages.ts, ui/ViewLive.tsx): the Mac's own canvas only. A
  // page's weight (it moves by itself or not) is kept by the name of its picture (ui/pageWeight.ts).
  const ownCanvas = !isStatic;
  useEffect(() => {
    if (!ownCanvas) return;
    loadWeights(project);
    return listenWeights();
  }, [ownCanvas, project]);
  useEffect(() => setWeightPictures(snaps), [snaps]);
  const sketchUrl = useCallback((id: string) => `sketch/${id}.svg`, []);
  const ctx = useMemo<BoardCtxValue>(
    () => ({
      artifactBase,
      revs,
      ownRevs,
      snaps,
      missing,
      progress,
      activeId,
      deactivate: () => setActiveId(null),
      reload: (src) => setRevs((r) => ({ ...r, [src]: (r[src] ?? 0) + 1 })),
      resizeStart: (id) => {
        busy.current.add(id);
        setBusyCursor(true);
      },
      resizeEnd: (id, r: Rect) => {
        const op = { op: "set" as const, id, x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
        // a handle pressed and let go in place: nothing to write (see dragStop)
        const was = boardRef.current.nodes.find((n) => n.id === id);
        if (was && was.x === op.x && was.y === op.y && was.w === op.w && was.h === op.h) return release([id]);
        // A page with a picture of its old size: live until the new picture comes (the server's `stale`
        // follows in ~0.2 s; marked now, so a click away right after the resize never shows the old layout).
        if (was?.src && (was.w !== op.w || was.h !== op.h) && mediaKind(was.src) === null && snaps[id])
          setStale((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
        void sendOp(op).then((res) => {
          release([id]);
          if (!res.ok) notSaved(res, [id]);
          else if (was) record({ kind: "move", page: was.page, items: [{ id, from: { x: was.x, y: was.y, w: was.w, h: was.h }, to: { x: op.x, y: op.y, w: op.w, h: op.h } }] });
        });
      },
      notes,
      fresh,
      flash,
      openThread: (id) => {
        touchPage(id);
        setDraft(null);
        setThreadKey(nodeKey(id));
      },
      editId,
      doneEditing: () => setEditId(null),
      setText: async (id, text) => {
        const was = boardRef.current.nodes.find((n) => n.id === id);
        if (removing.current.has(id)) return false; // its editor closed because it goes: the words wait for a ⌘Z
        if (was?.text === text) return true;
        const r = await sendOp({ op: "set", id, text });
        if (!r.ok) notSaved(r);
        else if (was) record({ kind: "text", page: was.page, id, from: { text: was.text }, to: { text } });
        return r.ok;
      },
      setTitle: async (id, title) => {
        const next = title.trim().slice(0, 200);
        const was = boardRef.current.nodes.find((n) => n.id === id);
        if (removing.current.has(id)) return false;
        if (!next || next === was?.title) return true;
        const r = await sendOp({ op: "set", id, title: next });
        if (!r.ok) notSaved(r);
        else {
          if (r.board) applyBoard(normalize(r.board));
          if (was) record({ kind: "text", page: was.page, id, from: { title: was.title }, to: { title: next } });
        }
        return r.ok;
      },
      say,
      notSaved,
      setSize: (id, size) => {
        const was = boardRef.current.nodes.find((n) => n.id === id);
        void sendOp({ op: "set", id, size }).then((r) => {
          if (!r.ok) notSaved(r);
          else if (was) record({ kind: "text", page: was.page, id, from: { size: was.size ?? "m" }, to: { size } });
        });
      },
      setHeight: (id, h) => {
        if (busy.current.has(id)) return; // a resize in progress writes its own box
        const was = boardRef.current.nodes.find((n) => n.id === id);
        // The canvas's own measure, no edit of the person: a failure says nothing (the next one writes it).
        if (was && Math.abs(was.h - h) > 8) void sendOp({ op: "set", id, h });
      },
      sketchUrl,
      // Edit works on a local HTML page on the Mac only (a phone's or a copy's frames have no script).
      canEdit: (id) => !isStatic && !remoteMode && tool !== "edit" && isEditable(id),
      startEdit,
      removeNode,
      copyLink,
      covered,
      setCover,
      cloneAt,
      busy: busyNodes,
      agentCursors,
      settingsTargets,
      settingsValues,
      kept,
      keptNow,
      wakeSettings,
      nopicLive,
      stale,
      wired,
      live: isStatic || live,
      reconnectEpoch,
      gpuFocusIds: gpuMode ? gpuFocusIds : EMPTY_GPU_FOCUS_IDS,
      gpuMode,
      readyDomIds,
      markDomReady,
      pinnedSettingsId: pinnedSettingsNode?.id ?? null,
      togglePinSettings,
      ...settingsActions,
    }),
    [artifactBase, revs, ownRevs, snaps, missing, progress, activeId, notes, fresh, flash, editId, record, notSaved, say, applyBoard, tool, isEditable, startEdit, removeNode, copyLink, covered, setCover, cloneAt, busyNodes, agentCursors, settingsTargets, settingsValues, kept, keptNow, wakeSettings, nopicLive, stale, wired, live, reconnectEpoch, sketchUrl, gpuMode, gpuFocusIds, readyDomIds, markDomReady, pinnedSettingsNode?.id, togglePinSettings, settingsActions],
  );

  /**
   * Queued drafts across the whole project (matching working / waiting / for you / new):
   * "Send N" sends them to the agent as one batch. With nodes selected that have drafts,
   * only theirs go.
   */
  const drafts = useMemo(() => comments.filter((c) => c.draft), [comments]);
  const selectedIds = useMemo(() => nodes.filter((n) => n.selected).map((n) => n.id), [nodes]);
  selectedIdsRef.current = selectedIds;
  const selectedDrafts = drafts.filter((c) => (c.nodeId && selectedIds.includes(c.nodeId)) || (c.kind === "task" && c.nodes?.some((id) => selectedIds.includes(id))));
  const sendScope = selectedDrafts.length && selectedDrafts.length < drafts.length ? selectedDrafts : drafts;
  const [sending, setSending] = useState(false);
  const sendDrafts = async () => {
    if (!sendScope.length || sending) return;
    setSending(true);
    try {
      const op = sendScope === drafts ? { op: "send" as const } : { op: "send" as const, nodeIds: selectedIds.filter((id) => selectedDrafts.some((c) => c.nodeId === id || c.nodes?.includes(id))) };
      const ok = await sendComment(op).catch(() => false);
      showToast(ok ? (sendScope.length === 1 ? "Comment sent" : "Comments sent") : "Could not send — check your connection and try again.", ok ? 1800 : 4000);
      if (ok && canManaged) {
        // Route `@claude` / `@codex` / `@agy` comments to their mentioned provider; the rest follow the picker.
        const byProv = new Map<AgentProviderId, string[]>();
        for (const c of sendScope) {
          const routed = c.targetProvider ?? parseProviderMention(c.text) ?? (selectedProvider !== "external" ? selectedProvider : undefined);
          if (routed) byProv.set(routed, [...(byProv.get(routed) ?? []), c.id]);
        }
        for (const [prov, ids] of byProv) void dispatchManaged(prov, ids);
      }
    } finally {
      setSending(false);
    }
  };

  /**
   * The task field's Send (SPEC §5, §10, §11): a comment of kind "task" with this page, the selected
   * nodes on it, the words and the field's drawing (board px), sent at once or queued (⌥Enter / the
   * clock) for «Send N». Its row shows at once; the selection stays. A failed add puts the words and
   * the drawing back in the field.
   */
  const sendTask = (queue: boolean, side = false) => {
    const text = (side ? sideText : taskText).trim();
    const marks = side ? taskInks.side : taskInks.mid;
    const pics = side ? taskPics.side : taskPics.mid;
    const setText = side ? setSideText : setTaskText;
    if (!text && !marks.length && !pics.length) return;
    const bare = marks.length ? "the drawing" : `the ${pics.every(isTaskPicture) ? "picture" : "file"}${pics.length === 1 ? "" : "s"}`; // as src/comments.ts addTask says it
    const nodes = selectedIds.filter((id) => boardRef.current.nodes.some((n) => n.id === id && n.page === page));
    // Iron-clad routing: writing inside an isolated `+` task tab sends strictly to that sessionId
    // and never creates a board comment or interrupts the Board lane.
    if (side && activeTaskTab && !queue && canManaged) {
      const targetTab = activeTaskTab;
      setText("");
      setTaskPics((m) => ({ ...m, side: [] }));
      if (side === inkSide) setTaskInkOn(false);
      void Promise.all(pics.map(uploadTaskFile)).then(async (up) => {
        const at = up.findIndex((u) => !u.ok);
        const bad = up[at];
        if (bad && !bad.ok) {
          setSideText((t) => t || text);
          setTaskPics((m) => ({ ...m, side: m.side.length ? m.side : pics }));
          showToast(`«${pics[at].name}» was not sent: ${bad.error}`, 4000);
          return;
        }
        const pictures = up.flatMap((u) => (u.ok && u.picture ? [u.picture] : []));
        const files = up.flatMap((u) => (u.ok && u.file ? [u.file] : []));
        const r = await dispatchAgent({
          provider: targetTab.provider,
          sessionId: targetTab.id,
          text,
          page,
          ...(nodes.length ? { nodes } : {}),
          ...(pictures.length ? { pictures } : {}),
          ...(files.length ? { files } : {}),
          permissionMode: permMode,
        });
        if (r.ok) {
          setFocusSession((prev) => ({ id: r.sessionId, seq: (prev?.seq ?? 0) + 1 }));
          void refreshProviders(false);
          return;
        }
        setSideText((t) => t || text);
        setTaskPics((m) => ({ ...m, side: m.side.length ? m.side : pics }));
        showToast(r.error || "Could not send to this task session", 4000);
      });
      return;
    }
    const key = `pending-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    // Its words drop out of the field, then its pill counts it (ui/fly.ts, D «the drop»): «waiting»
    // until an agent takes it, a queued one «Send N». With the sidebar open nothing drops: the words stand in its feed
    // at once.
    const field = agentOpen ? null : document.querySelector(`${side ? SIDE_FIELD : MID_FIELD} textarea`)?.getBoundingClientRect();
    const landed = () => setInFlight((f) => f.filter((k) => k !== key));
    if (field) setInFlight((f) => [...f, key]);
    if (field) flyTask(field, text || `(${bare})`, queue ? [".bd-act-send"] : [".bd-act.wait", ".bd-act.work", ".bd-pills .bd-activity"], landed);
    const mentioned = parseProviderMention(text);
    const routedProvider = mentioned ?? (selectedProvider !== "external" ? selectedProvider : undefined);
    const targetProvider = !queue && canManaged ? routedProvider : undefined;
    setPendingTasks((ps) => [...ps, { key, text: text || `(see ${bare})`, nodes, at: Date.now(), queued: queue, ...(targetProvider ? { targetProvider } : {}) }]);
    setText("");
    setTaskInk(() => [], side);
    setTaskPics((m) => (side ? { ...m, side: [] } : { ...m, mid: [] }));
    if (side === inkSide) setTaskInkOn(false);
    // The state of its live pages (the nodes it names and those its strokes touch), then the task.
    const touched = boardRef.current.nodes
      .filter((n) => n.page === page && isPageNode(n) && marks.some((k) => k.points.some(([x, y]) => x >= n.x && x <= n.x + n.w && y >= n.y && y <= n.y + n.h)))
      .map((n) => n.id);
    const live = [...new Set([...nodes, ...touched])].filter((id) => {
      const n = boardRef.current.nodes.find((x) => x.id === id);
      return n && isPageNode(n);
    });
    const state = live.length && !isStatic ? pageState(live) : Promise.resolve(undefined);
    void Promise.all([state, Promise.all(pics.map(uploadTaskFile))]).then(([state, up]): Promise<AddCommentResult> => {
      const at = up.findIndex((u) => !u.ok);
      const bad = up[at];
      if (bad && !bad.ok) return Promise.resolve({ ok: false, error: `«${pics[at].name}» was not sent: ${bad.error}` });
      const pictures = up.flatMap((u) => (u.ok && u.picture ? [u.picture] : []));
      const files = up.flatMap((u) => (u.ok && u.file ? [u.file] : []));
      return postComment({ op: "add", kind: "task", page, nodes, text, ...(marks.length ? { marks } : {}), ...(pictures.length ? { pictures } : {}), ...(files.length ? { files } : {}), ...(state ? { state } : {}), ...(queue ? {} : { send: true }), ...(targetProvider ? { targetProvider } : {}) });
    }).then((res) => {
      if (res.ok) {
        setPendingTasks((ps) => ps.map((p) => (p.key === key ? { ...p, id: res.comment.id } : p)));
        // `@claude`/`@codex`/`@agy` mentions always route to that provider; otherwise follow the picker.
        if (targetProvider) {
          if (mentioned && mentioned !== selectedProvider) chooseProvider(mentioned);
          void dispatchManaged(targetProvider, [res.comment.id]);
        }
        return;
      }
      setPendingTasks((ps) => ps.filter((p) => p.key !== key));
      // Back in its field; if that one is gone since, they go on to the other.
      setText((t) => t || text);
      setTaskInk((k) => (k.length ? k : marks), side);
      setTaskPics((m) => (side ? { ...m, side: m.side.length ? m.side : pics } : { ...m, mid: m.mid.length ? m.mid : pics }));
      showToast(res.error, 4000);
    });
  };
  const linkWorldRef = useRef<LinkWorld | null>(null);
  const openAgent = useCallback(
    (on: boolean) => {
      setAgentWant(on);
      if (on) setBare(false);
      if (roomy) {
        // The canvas gets narrower or wider at its right: what was in its middle stays there.
        const v = rf.getViewport();
        void rf.setViewport({ ...v, x: v.x + ((on ? -1 : 1) * sideWidth()) / 2 });
        try {
          if (on) localStorage.setItem(agentKey, "1");
          else localStorage.removeItem(agentKey);
        } catch {
          /* a private window: for this visit only */
        }
      }
    },
    [agentKey, rf, roomy],
  );
  const webMobileSwitcher = canAgent && !roomy;
  const anyAgentWorking = externalWorking || providers.some((p) => p.working);
  useEffect(() => {
    document.documentElement.classList.toggle("web-mob-switch", webMobileSwitcher);
    return () => document.documentElement.classList.remove("web-mob-switch");
  }, [webMobileSwitcher]);

  // ⌘\ works anywhere, also in a text field (as in Figma); ⌘/ only outside one. Capture phase: the sidebar's field takes keys too.
  const sideWasOpen = useRef(false);
  const hideBars = () => {
    sideWasOpen.current = agentOpen;
    if (agentOpen) {
      openAgent(false);
      if (roomy) writeJson(agentKey, 1); // after a reload the sidebar is open again
    }
    (document.activeElement as HTMLElement | null)?.blur?.();
    setBare(true);
  };
  /** True: the sidebar opens again too. */
  const showBars = () => {
    const side = sideWasOpen.current && canAgent;
    setBare(false);
    if (side) openAgent(true);
    sideWasOpen.current = false;
    return side;
  };
  showBarsRef.current = showBars;
  const flipBars = useRef(() => {});
  flipBars.current = () => (bare ? showBars() : hideBars());
  useEffect(() => {
    if (PHONE) return;
    const onBarsKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || (e.code !== "Backslash" && e.code !== "Slash")) return;
      if (e.code === "Slash" && (e.target as HTMLElement)?.closest?.("input, textarea, [contenteditable='true']")) return;
      e.preventDefault();
      e.stopPropagation();
      if (!e.repeat) flipBars.current();
    };
    window.addEventListener("keydown", onBarsKey, true);
    return () => {
      window.removeEventListener("keydown", onBarsKey, true);
    };
  }, []);
  const connections = useAgentConnections({
    providers,
    trusted: projectTrusted,
    refreshProviders,
    chooseProvider,
    selectedProvider,
    setProjectTrusted,
    setPermMode,
    permMode,
    openAgent,
    agentOpen,
    setSideText,
    screen: setupScreen,
    setScreen: setSetupScreen,
    // `watch` is the last of the first events: before it nothing says that the board is empty.
    fresh: watch && canManaged && roomy && !watch.all && !watch.pages.length && !board.nodes.length && !comments.length && !agents.length,
  });
  const dispatchManaged = useCallback(
    async (provider: AgentProviderId, commentIds?: string[], mode = permMode) => {
      if (!canManaged) return;
      const r = await dispatchAgent({ provider, ...(commentIds?.length ? { commentIds } : {}), permissionMode: mode });
      if (r.ok) {
        setActionGate(null);
        // Never yank focus away if the user is currently working inside an isolated `+` task tab.
        if (!activeTaskTabRef.current) {
          setFocusSession((prev) => ({ id: r.sessionId, seq: (prev?.seq ?? 0) + 1 }));
        }
        if (r.held?.length) {
          const heldSet = new Set(r.held);
          const nowIso = new Date().toISOString();
          setComments((prev) =>
            prev.map((c) =>
              heldSet.has(c.id) && c.status === "open"
                ? { ...c, agent: c.agent ?? provider, acceptedAt: c.acceptedAt ?? nowIso, workActive: true }
                : c,
            ),
          );
        }
        // Respect the user's choice when they closed the agent sidebar — don't auto-pop it open on send.
        void refreshProviders(false);
        return;
      }
      if (r.needsTrust) {
        if (canAgent) {
          setActionGate({ kind: "trust", provider, commentIds });
          connections.show(provider);
        } else {
          showToast("Trust this folder on a wider window to run the agent.", 4500);
        }
        return;
      }
      if (r.needsLogin) {
        if (canAgent) {
          setActionGate({ kind: "login", provider, commentIds });
          connections.show(provider);
        } else {
          const label = providers.find((p) => p.id === provider)?.label ?? provider;
          showToast(`Sign in to ${label} first.`, 4500);
        }
        return;
      }
      if (r.needsInstall) {
        if (canAgent) {
          setActionGate({ kind: "install", provider, commentIds });
          connections.show(provider);
        } else {
          const label = providers.find((p) => p.id === provider)?.label ?? provider;
          showToast(`Install ${label} first.`, 4500);
        }
        return;
      }
      showToast(r.error, 4000);
    },
    [canManaged, permMode, canAgent, roomy, agentOpen, openAgent, refreshProviders, showToast, providers],
  );
  const handleTrustProject = useCallback(
    async (mode: AgentPermissionMode) => {
      const res = await trustAgentProject(mode);
      if (!res.ok) return showToast("Could not save project trust", 3500);
      setProjectTrusted(true);
      setPermMode(mode);
      const gate = actionGate;
      setActionGate(null);
      // The mode of this press: `permMode` here is still the one before it, and «Ask in sidebar» would start without asking.
      if (gate) void dispatchManaged(gate.provider, gate.commentIds, mode);
    },
    [actionGate, dispatchManaged, showToast],
  );
  const handlePermissionMode = useCallback(
    async (mode: AgentPermissionMode) => {
      setPermMode(mode);
      await trustAgentProject(mode, true);
    },
    [],
  );
  const handleNewTaskSession = useCallback(
    async (provider: AgentProviderId) => {
      if (!canManaged) return;
      const r = await createAgentTaskSession({ provider, permissionMode: permMode });
      if (r.ok) {
        setActionGate(null);
        setActiveTaskTab({ id: r.session.id, provider, title: r.session.title || "Task" });
        setFocusSession((prev) => ({ id: r.session.id, seq: (prev?.seq ?? 0) + 1 }));
        void refreshProviders(false);
        return;
      }
      if (r.needsTrust) {
        setActionGate({ kind: "trust", provider });
        connections.show(provider);
      } else if (r.needsLogin) {
        setActionGate({ kind: "login", provider, error: r.error });
        connections.show(provider);
      } else if (r.needsInstall) {
        setActionGate({ kind: "install", provider, error: r.error });
        connections.show(provider);
      } else {
        showToast(r.error || "Could not start task session", 3500);
      }
    },
    [canManaged, permMode, refreshProviders, connections, showToast],
  );
  const handleCloseSession = useCallback(
    async (sessionId: string) => {
      if (!canManaged) return;
      await closeAgentSession(sessionId);
      setActiveTaskTab((cur) => (cur?.id === sessionId ? null : cur));
      void refreshProviders(false);
    },
    [canManaged, refreshProviders],
  );
  const handleConnectProvider = useCallback(
    async (provider: AgentProviderId, action: "login" | "install") => {
      setActionGate({ kind: action, provider });
      if (canAgent && !agentOpen) openAgent(true);
      if (action === "login") {
        const res = await loginAgentProvider(provider);
        if (!res.ok) {
          showToast(res.error || "Could not start sign-in — try again", 4000);
        } else if (res.login && !res.login.inProgress && !res.login.error) {
          setActionGate(null);
        } else if (res.login?.authUrl) {
          window.open(res.login.authUrl, "_blank", "noopener,noreferrer");
        }
      } else {
        await installAgentProvider(provider);
      }
      void refreshProviders(true);
    },
    [canAgent, agentOpen, openAgent, refreshProviders, showToast],
  );
  // The tasks for this Mac's agents that no agent has: all of them start, not only the last one that asked.
  const stuckTasks = useMemo(() => states.filter(({ s, c }) => s === "waiting" && c.targetProvider && !heldIds.has(c.id)).map(({ c }) => c), [states, heldIds]);
  const gateTasks = (gate: AgentActionGate) => [...new Set([...(gate.commentIds ?? []), ...stuckTasks.map((c) => c.id)])];
  useEffect(() => {
    if (!actionGate) return;
    const p = providers.find((x) => x.id === actionGate.provider);
    if (!p) return;
    if (actionGate.kind === "login" && p.auth === "signed_in") {
      const gate = actionGate;
      setActionGate(null);
      const ids = gateTasks(gate);
      if (ids.length) void dispatchManaged(gate.provider, ids);
    } else if (actionGate.kind === "install" && p.installed && !p.install?.inProgress) {
      if (p.auth === "signed_in") {
        const gate = actionGate;
        setActionGate(null);
        const ids = gateTasks(gate);
        if (ids.length) void dispatchManaged(gate.provider, ids);
      } else {
        setActionGate({ kind: "login", provider: actionGate.provider, commentIds: actionGate.commentIds });
      }
    } else if (actionGate.kind === "trust" && projectTrusted) {
      // «Allow access & open chat» in the setup saves the access and picks the agent (ui/AgentSetup.tsx `allow`): the task that asked for it
      // starts now, with the agent and the mode of that press. (The other cards go through handleTrustProject, which has cleared the gate.)
      const gate = actionGate;
      const pick = providers.find((x) => x.id === selectedProvider);
      setActionGate(null);
      const ids = gateTasks(gate);
      if (ids.length) void dispatchManaged(pick?.installed && pick.auth === "signed_in" ? pick.id : gate.provider, ids, permMode);
    }
  }, [actionGate, providers, dispatchManaged, projectTrusted, selectedProvider, permMode]);
  // A task that waits for its agent's setup keeps the question after a reload: once for each load, at the step that is missing.
  const askedAgain = useRef(false);
  useEffect(() => {
    if (actionGate) askedAgain.current = true; // asked in this load: a question that the person closes stays closed
    if (askedAgain.current || !canManaged || !providers.length || providers.some((p) => p.working)) return;
    const p = providers.find((x) => x.id === stuckTasks[0]?.targetProvider);
    if (!p) return;
    askedAgain.current = true;
    const kind = !p.installed ? "install" : p.auth !== "signed_in" ? "login" : !projectTrusted ? "trust" : null;
    if (!kind) return;
    setActionGate({ kind, provider: p.id, commentIds: stuckTasks.map((c) => c.id) });
    connections.show(p.id);
  }, [actionGate, canManaged, connections, projectTrusted, providers, stuckTasks]);
  // Surface approval cards immediately if an agent asks permission in "ask" mode.
  useEffect(() => {
    if (pendingApprovals.length > 0 && canAgent && !agentOpen) openAgent(true);
  }, [pendingApprovals.length, canAgent, agentOpen, openAgent]);
  useLayoutEffect(() => {
    // Only the window's own resize: `setSide` sends one too, also in the middle of a drag of the sidebar's edge.
    const fit = (e?: Event) => void ((!e || e.isTrusted) && setSide(sideDocked ? sideWidth() : 0));
    fit();
    window.addEventListener("resize", fit); // a wide sidebar gives way to a smaller window
    return () => (window.removeEventListener("resize", fit), setSide(0));
  }, [sideDocked]);
  const commentNode = useCallback((id: string) => comments.find((c) => c.id === id)?.nodeId, [comments]);
  const showAgentNode = useCallback((id: string) => linkWorldRef.current?.go({ node: id }), []);
  /** The @ list's nodes: this page's, with their small picture. */
  const mentionNodes = useMemo(
    (): MentionNode[] =>
      board.nodes
        .filter((n) => n.page === page)
        .flatMap((n) => {
          const name = nodeName(n.id);
          const pic = snaps[n.id]?.replace(/#.*$/, "");
          return name ? [{ id: n.id, name, ...(pic ? { picture: pic } : {}) }] : [];
        }),
    [board, page, snaps, nodeName],
  );
  // Another page: the task's drawing (board px of this page) and its pen end; the unfolded row folds.
  useEffect(() => {
    setTaskInks({ mid: [], side: [] });
    setTaskInkOn(false);
    setUnfold(null);
    setShowDone(false);
  }, [page]);

  // ---- the comment tool: a pin where the click was (ui/pinModel.ts)
  /** Each node's box now (also while dragged), and the open page's HTML pages. */
  const rects = useMemo(() => new Map(nodes.map((n) => [n.id, flowRect(n)])), [nodes]);
  const pageNodes = useMemo(() => board.nodes.filter((n) => n.page === page && isPageNode(n)).map((n) => n.id), [board, page]);
  /**
   * What a pin at a board point is on: the topmost node there, or the empty canvas. A drawing
   * (sketch) is mostly empty space: a page, picture or text under it comes first. A live page
   * says which element is under the point, and where it is scrolled; a picture is its top.
   */
  const spotAt = useCallback(
    async (at: { x: number; y: number }) => {
      const allNodes = gpuModeRef.current ? nodesRef.current : rf.getNodes();
      const under = [...allNodes].reverse().filter((fn) => {
        const r = flowRect(fn as FlowNode);
        return at.x >= r.x && at.x <= r.x + r.w && at.y >= r.y && at.y <= r.y + r.h;
      });
      const hit = under.find((fn) => fn.type !== "sketch") ?? under[0];
      const n = hit ? boardRef.current.nodes.find((x) => x.id === hit.id) : undefined;
      if (!hit || !n) {
        const pin = { x: Math.round(at.x), y: Math.round(at.y) };
        const page = pageRef.current;
        return { page, pin: { in: "canvas" as const, ...pin }, target: { page, pin } as CommentTarget, title: "On the canvas" };
      }
      const box = flowRect(hit as FlowNode);
      const lx = at.x - box.x;
      const ly = at.y - box.y;
      if (isPageNode(n)) {
        const a = await askAnchor(n.id, lx, ly);
        const scroll = a ? { x: a.sx, y: a.sy } : (frameScroll(n.id) ?? { x: 0, y: 0 });
        const pin = a ? { x: a.x, y: a.y, ...(a.el ? { el: a.el } : {}) } : { x: Math.round(lx + scroll.x), y: Math.round(ly + scroll.y) };
        const target: CommentTarget = { nodeId: n.id, pin, ...(scroll.x || scroll.y ? { markScroll: scroll } : {}) };
        return { nodeId: n.id, box, scroll, pin: { in: "page" as const, ...pin }, target, title: n.title };
      }
      const r4 = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 1e4) / 1e4;
      // A settings node: what the pin is on (its row and part), as a page's frame names its element.
      const client = n.kind === "settings" || n.kind === "text" ? rf.flowToScreenPosition(at) : null;
      const setting = client && n.kind === "settings" ? settingAt(n.id, client.x, client.y) : undefined;
      const note = client && n.kind === "text" ? textAt(n.id, client.x, client.y) : undefined;
      const pin = {
        x: r4(lx / box.w),
        y: r4(ly / box.h),
        ...(setting ? { setting } : {}),
        ...(note ? { el: note } : {}),
      };
      return { nodeId: n.id, box, pin: { in: "node" as const, ...pin }, target: { nodeId: n.id, pin } as CommentTarget, title: n.title };
    },
    [rf],
  );
  /** A click with the comment tool: a new pin there, its box open. */
  const placePin = useCallback(
    async (clientX: number, clientY: number) => {
      const s = await spotAt(rf.screenToFlowPosition({ x: clientX, y: clientY }));
      setDraft({ group: { key: DRAFT, nodeId: s.nodeId, page: s.page, pin: s.pin, comments: [] }, target: s.target, title: s.title });
      setThreadKey(DRAFT);
      // The page's state now (its address, clicks, DOM): kept with the draft for a Send when its frame is gone.
      if (s.nodeId && s.pin.in === "page") {
        const target = s.target;
        void pageState([s.nodeId]).then((state) => state && setDraft((d) => (d && d.target === target ? { ...d, target: { ...target, state } } : d)));
      }
    },
    [rf, spotAt],
  );

  /**
   * A pin dragged to another place: all its comments go there. A drawing stays on what it marks while the pin
   * stays on its node (or on the canvas); to another node or to the canvas it goes with the pin
   * (moved by the pin's step, then in the new place's space). `from`: where the pin was (board px).
   */
  const movePin = useCallback(
    async (g: PinGroup, from: { x: number; y: number }, clientX: number, clientY: number) => {
      const at = rf.screenToFlowPosition({ x: clientX, y: clientY });
      const s = await spotAt(at);
      const same = s.nodeId ? g.nodeId === s.nodeId : !g.nodeId && g.page === s.page;
      const marks: Record<string, Stroke[]> = {};
      if (!same) {
        for (const c of g.comments) {
          if (!c.marks?.length) continue;
          const old = c.nodeId;
          const page = Boolean(old && pageNodes.includes(old));
          const b = inkToBoard({ nodeId: old, strokes: c.marks, scroll: c.markScroll }, old ? rects.get(old) : undefined, page, page && frameLive(old!) ? frameScroll(old!) : undefined);
          const dx = at.x - from.x;
          const dy = at.y - from.y;
          const to = (x: number, y: number): [number, number] => (s.box ? [(x + dx - s.box.x) / s.box.w, (y + dy - s.box.y) / s.box.h] : [x + dx, y + dy]);
          marks[c.id] = b ? b.strokes.map((k) => ({ ...k, points: k.points.map(([x, y, p]) => [...to(x, y), p] as [number, number, number]) })) : [];
        }
      }
      const moved = await moveComments({
        op: "move",
        ids: g.comments.map((c) => c.id),
        ...(s.nodeId ? { nodeId: s.nodeId } : { page: s.page }),
        pin: s.target.pin!,
        ...(Object.keys(marks).length ? { marks } : {}),
        ...(s.scroll && (s.scroll.x || s.scroll.y) ? { markScroll: s.scroll } : {}),
      });
      // The open thread follows its pin to the new place.
      if (moved?.length) setThreadKey((k) => (k === g.key ? pinKey(moved[0]) : k));
      if (!moved) say("The pin was not moved. Try again.");
    },
    [rf, spotAt, rects, pageNodes, say],
  );

  // A pin off what its page shows: the page scrolls to it (a picture first becomes live: selected).
  const scrollTo = useRef<{ id: string; k: string; x: number; y: number } | null>(null);
  useEffect(
    () =>
      onFrameChange(() => {
        const s = scrollTo.current;
        if (!s || !frameLive(s.id)) return;
        scrollTo.current = null;
        frameShowPin(s.id, s.k, s);
      }),
    [],
  );
  const openPin = useCallback(
    (g: PinGroup, off: Off) => {
      setDraft(null);
      setThreadKey(g.key);
      const id = g.nodeId;
      const r = id ? rf.getInternalNode(id) : undefined;
      const fallback = id && !r ? nodesRef.current.find((n) => n.id === id) : undefined;
      if (!id || (!r && !fallback) || g.pin?.in !== "page") return;
      if (!off) return frameShowPin(id, g.key); // an inner list can hide it sideways: the pin has no mark for that
      const h = r?.measured?.height ?? (fallback ? flowRect(fallback).h : 0);
      const w = r?.measured?.width ?? (fallback ? flowRect(fallback).w : 0);
      const to = { id, k: g.key, x: Math.max(0, g.pin.x - w / 2), y: Math.max(0, g.pin.y - h / 3) };
      if (frameLive(id)) return frameShowPin(id, g.key, to);
      scrollTo.current = to;
      setNodes((ns) => ns.map((n) => (n.selected === (n.id === id) ? n : { ...n, selected: n.id === id })));
    },
    [rf],
  );

  /**
   * A stroke of the comment's pen (board px) → the open thread's drawing: node space on its node
   * (a page: also where it is scrolled now; strokes drawn at another scroll move with it, so the
   * drawing stays on the content), board px on the empty canvas.
   */
  const inkStroke = useCallback(
    (stroke: Stroke) => {
      const id = threadGroup?.nodeId;
      if (!id) return setInk((i) => ({ ...i, strokes: [...i.strokes, stroke] }));
      const fn = (gpuModeRef.current ? nodesRef.current : rf.getNodes()).find((n) => n.id === id) as FlowNode | undefined;
      if (!fn) return;
      const r = flowRect(fn);
      const unit = { ...stroke, points: stroke.points.map(([x, y, p]) => [(x - r.x) / r.w, (y - r.y) / r.h, p] as [number, number, number]) };
      const n = boardRef.current.nodes.find((x) => x.id === id);
      // A video: the time of the frame on screen (the server takes that frame).
      const video = document.querySelector<HTMLVideoElement>(`.react-flow__node[data-id="${CSS.escape(id)}"] video`);
      const time = video && video.currentTime > 0.05 ? video.currentTime : undefined;
      const s = n && isPageNode(n) ? (frameScroll(id) ?? { x: 0, y: 0 }) : undefined;
      setInk((i) => {
        const old = i.scroll ?? { x: 0, y: 0 };
        const shift = s && (old.x !== s.x || old.y !== s.y) ? { x: (old.x - s.x) / r.w, y: (old.y - s.y) / r.h } : null;
        const before = shift ? i.strokes.map((k) => ({ ...k, points: k.points.map(([x, y, p]) => [x + shift.x, y + shift.y, p] as [number, number, number]) })) : i.strokes;
        return { strokes: [...before, unit], ...(s && (s.x || s.y) ? { scroll: s } : {}), ...((i.time ?? time) !== undefined ? { time: i.time ?? time } : {}) };
      });
    },
    [rf, threadGroup],
  );

  /** The pins to draw: what is open or answered; closed ones only with the comment tool. */
  const unseenReply = useCallback((c: Comment) => c.replies.length > (seen[c.id] ?? 0), [seen]);
  const asking = useCallback((c: Comment) => asksNow(c, pageOf, comments), [pageOf, comments]);
  const shownPins = useMemo(() => {
    const out: ShownPin[] = [];
    for (const g of groups) {
      const look = pinLook(g, now, unseenReply, asking);
        if (look !== "done" || g.key === threadKey || tool === "comment") out.push({ g, look });
      }
    if (draft && threadKey === DRAFT) out.push({ g: draft.group, look: "new" });
    return out;
  }, [groups, now, unseenReply, asking, threadKey, tool, draft]);
  /** The drawings to show: the open thread's comments (faint; pen marks of older ones too) and the one being made. */
  const inks = useMemo((): Ink[] => {
    const g = threadGroup;
    // The task's drawing (board px), while it is written: with no thread open; the sidebar's field stays with a thread too.
    const task = (side: boolean): Ink[] => {
      const strokes = side ? taskInks.side : taskInks.mid;
      return strokes.length ? [{ strokes, ...(picked?.ink === "task" && side === inkSide ? { picked: picked.i } : {}) }] : [];
    };
    const own = agentOpen ? task(true) : [];
    if (!g) return [...task(false), ...own];
    const out: Ink[] = own.concat(g.comments.filter((c) => c.marks?.length).map((c) => ({ nodeId: c.nodeId, strokes: c.marks!, scroll: c.markScroll, faint: true })));
    if (ink.strokes.length) out.push({ nodeId: g.nodeId, strokes: ink.strokes, scroll: ink.scroll, ...(picked?.ink === "comment" ? { picked: picked.i } : {}) });
    return out;
  }, [threadGroup, ink, taskInks, inkSide, agentOpen, picked]);
  /** The open comment's drawing in board px now (the pen picks a stroke by it). */
  const commentInkBoard = useMemo(() => {
    const id = threadGroup?.nodeId;
    const pg = Boolean(id && pageNodes.includes(id));
    return inkToBoard({ nodeId: id, strokes: ink.strokes, scroll: ink.scroll }, id ? rects.get(id) : undefined, pg, pg && frameLive(id!) ? frameScroll(id!) : undefined)?.strokes ?? [];
  }, [threadGroup, ink, rects, pageNodes]);
  /** A press of a pen on a stroke: picked (a text field lets the keys go, so Delete reaches the canvas). */
  const pickStroke = (ink: "task" | "comment", i: number | null, at: { x: number; y: number }, hold: boolean) => {
    if (i === null) return setPicked(null);
    (document.activeElement as HTMLElement | null)?.blur?.();
    setPicked({ ink, i, ...(hold ? { chip: at } : {}) });
  };
  /** Where a new comment in the open thread goes: the same pin (a node's own thread: the node). */
  const threadTarget = (g: PinGroup): CommentTarget =>
    g.key === DRAFT && draft ? draft.target : g.pin ? { nodeId: g.nodeId, page: g.page, pin: { x: g.pin.x, y: g.pin.y, ...(g.pin.el ? { el: g.pin.el } : {}) } } : { nodeId: g.nodeId };
  // Node links in comment words (ui/LinkedText.tsx): a press shows the node as a `freym link` does.
  const linkWorld = useMemo(
    () => ({
      nodes: board.nodes,
      pages: board.pages,
      go: (to: { node?: string; page?: string }) => {
        const nodePage = to.node ? boardRef.current.nodes.find((n) => n.id === to.node)?.page : undefined;
        if (to.node && nodePage) {
          const show = () => blink([to.node!]);
          if (nodePage !== pageRef.current) goPage(nodePage, to.node, show);
          else focusNodes([to.node], show);
        } else if (to.page && to.page !== pageRef.current) goPage(to.page);
      },
    }),
    [board.nodes, board.pages, goPage, blink, focusNodes],
  );
  linkWorldRef.current = linkWorld;
  const linkNames = useMemo(
    () => JSON.stringify([board.pages.map((p) => [p.id, p.title]), board.nodes.map((n) => [n.id, n.page, n.title, n.src])]),
    [board.nodes, board.pages],
  );
  const canvasLinks = useMemo<LinkWorld>(
    () => ({
      nodes: boardRef.current.nodes,
      pages: boardRef.current.pages,
      go: (to) => linkWorldRef.current?.go(to),
      own: (url, node) => ownBoard(url, slug, node),
    }),
    [linkNames, slug],
  );
  const threadTitle = (g: PinGroup) =>
    g.key === DRAFT && draft ? draft.title : g.nodeId ? (board.nodes.find((n) => n.id === g.nodeId)?.title ?? "(removed node)") : "On the canvas";

  // ---- the text tool: a click makes a new title (size M), a drag a note of that width; the note tool
  // (ui/noteTool.ts): a click a note NOTE_W wide, a drag a note of that width. Either note opens empty
  // with the Markdown hint. One add = one ⌘Z step.
  const onText = async (r: { x: number; y: number; w: number }, click: boolean, kind: "text" | "note") => {
    setTool("move");
    const op = textAddOp(kind, r, click, pageRef.current);
    const res = await sendOp(op);
    if (!res.ok) notSaved(res, [], "Not added");
    if (res.node) {
      record({ kind: "add", page: op.page, ids: [res.node.id] });
      setEditId(res.node.id);
    }
  };

  // A handler for one node goes to the frame of every node: written in the element below, it was new in each
  // render, and one move of a drag drew the frame of each node in view again.
  const openNode = useCallback<NodeMouseHandler<FlowNode>>(
    (_e, n) => {
      check([n.id]);
      const d = n.data as BoardNode;
      if (n.type === "html" && d.src && !(IS_COARSE && !allLive && mediaKind(d.src) === null && isMobileOversizedFrame(d.w, d.h))) setActiveId(n.id);
    },
    [check],
  );


  const pageItems = useMemo(() => board.nodes.filter((n) => n.page === page).length, [board.nodes, page]);
  // A phone moves a node only once it is selected: a finger drag that
  // starts on another node or on the empty canvas moves the view. No resize there (HtmlNode).
  // The last pages the user looked at stay loaded when they leave the screen:
  // React Flow draws a node off the screen while its `dragging` is set (getNodesInside). It also takes such a node into
  // each box selection: while one is drawn (Shift and a press) the pages in view lose the mark, and the ones off the screen
  // cannot be selected. Only the objects React Flow gets carry it, never the state here.
  const keptPages = useKeptPages();
  const [boxing, setBoxing] = useState(false);
  useEffect(() => {
    if (!ownCanvas) return;
    const down = (e: PointerEvent) => e.shiftKey && e.button === 0 && setBoxing(true);
    const up = () => setBoxing(false);
    const ends = ["pointerup", "pointercancel", "blur"] as const;
    window.addEventListener("pointerdown", down, true);
    for (const t of ends) window.addEventListener(t, up, true);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      for (const t of ends) window.removeEventListener(t, up, true);
    };
  }, [ownCanvas]);
  const flowNodes = useMemo(() => {
    if (!ownCanvas || !keptPages.length || gpuMode) return nodes;
    return nodes.map((n) => (!keptPages.includes(n.id) || (boxing && !isOffScreen(n.id)) ? n : { ...n, dragging: true, ...(boxing && { selectable: false }) }));
  }, [nodes, keptPages, boxing, ownCanvas, gpuMode]);

  // In GPU Canvas mode, only the tiny interactive working set (0-4 nodes) mounts into React Flow's DOM
  // overlay; every other card on the page renders on our 120 Hz WebGL2 canvas (`ui/GpuCanvasLayer.tsx`).
  const domIds = useMemo(() => {
    const out = new Set<string>();
    if (!gpuMode) return out;
    const multi = tool !== "edit" && selectedIds.length > 1 ? new Set(selectedIds) : null;
    if (activeId) out.add(activeId);
    if (editId) out.add(editId);
    if (wokenSettings) out.add(wokenSettings);
    if (hoverInteractiveId && !multi?.has(hoverInteractiveId)) out.add(hoverInteractiveId);
    // Promote all visible readable HTML cards on screen (up to 6) so side-by-side screens stay crisp together.
    for (const id of deepFocusIds) if (!multi?.has(id)) out.add(id);
    for (const id of visibleWidgetIds) if (!multi?.has(id)) out.add(id);
    for (const id of keptNow) out.add(id);
    for (const id of nopicLive) out.add(id);
    if (tool === "edit") {
      for (const id of selectedIds) out.add(id);
    } else if (selectedIds.length === 1) {
      out.add(selectedIds[0]);
    }
    for (const n of flowNodes) {
      if (
        (n.type === "html" && !n.data.src) ||
        busyNodes.has(n.id) ||
        n.data.state !== undefined ||
        dragFrom.current.has(n.id)
      ) {
        out.add(n.id);
      }
    }
    return out;
  }, [gpuMode, tool, activeId, editId, wokenSettings, hoverInteractiveId, deepFocusIds, visibleWidgetIds, keptNow, nopicLive, selectedIds, flowNodes, busyNodes]);

  // Prune `readyDomIds` whenever a node leaves `domIds` so its next promotion goes through seamless warming again.
  useEffect(() => {
    if (!gpuMode) return;
    setReadyDomIds((prev) => {
      if (!prev.size) return prev;
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (domIds.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [gpuMode, domIds]);

  const renderedNodes = useMemo(() => (gpuMode ? flowNodes.filter((n) => domIds.has(n.id)) : flowNodes), [gpuMode, flowNodes, domIds]);
  const renderedEdges = useMemo(() => (gpuMode ? edges.filter((e) => domIds.has(e.source) && domIds.has(e.target)) : edges), [gpuMode, edges, domIds]);

  const gpuNodeItems = useMemo(
    () =>
      gpuMode
        ? buildGpuNodeItems({
            nodes: flowNodes,
            domIds,
            readyDomIds,
            activeId,
            snaps,
            stale,
            missing,
            fresh,
            covered,
            busy: busyNodes,
            flash,
            notes,
            revs,
            artifactBase,
            sketchUrl: ctx.sketchUrl,
          })
        : [],
    [gpuMode, flowNodes, domIds, readyDomIds, activeId, snaps, stale, missing, fresh, covered, busyNodes, flash, notes, revs, artifactBase, ctx.sketchUrl],
  );

  const gpuEdges = useMemo<GpuEdgeItem[]>(() => {
    if (!gpuMode || !edges.length) return [];
    return edges.map((e) => ({
      id: e.id,
      sourceId: e.source,
      targetId: e.target,
      sel: Boolean(e.data?.sel),
      changed: e.data?.changed,
    }));
  }, [gpuMode, edges, board.nodes]);

  const gpuSelectIds = useCallback(
    (ids: string[]) => {
      const set = new Set(ids);
      if (ids.length) check(ids);
      setNodes((ns) => ns.map((n) => (Boolean(n.selected) === set.has(n.id) ? n : { ...n, selected: set.has(n.id) })));
      setActiveId((cur) => (cur && !set.has(cur) ? null : cur));
      if (!ids.length) setWokenSettings(null);
    },
    [check],
  );

  const gpuToggleSelect = useCallback(
    (id: string) => {
      check([id]);
      setNodes((ns) => ns.map((n) => (n.id === id ? { ...n, selected: !n.selected } : n)));
    },
    [check],
  );

  const gpuOpenNode = useCallback(
    (d: BoardNode) => {
      check([d.id]);
      if (d.kind === "text") {
        setNodes((ns) => ns.map((n) => ({ ...n, selected: n.id === d.id })));
        setEditId(d.id);
        return;
      }
      if (!d.kind && d.src && !(IS_COARSE && !allLive && mediaKind(d.src) === null && isMobileOversizedFrame(d.w, d.h))) {
        setNodes((ns) => ns.map((n) => ({ ...n, selected: n.id === d.id })));
        setActiveId(d.id);
      }
    },
    [check],
  );


  const gpuDragCommit = useCallback(
    (dragIds: string[], dx: number, dy: number, clientX: number, clientY: number) => {
      const idSet = new Set(dragIds);
      const movedNodes: FlowNode[] = [];
      for (const n of nodes) {
        if (!idSet.has(n.id)) continue;
        busy.current.add(n.id);
        dragFrom.current.set(n.id, n.position);
        movedNodes.push({ ...n, position: { x: n.position.x + dx, y: n.position.y + dy } });
      }
      if (!movedNodes.length) return;
      setNodes((ns) => ns.map((n) => (idSet.has(n.id) ? { ...n, position: { x: n.position.x + dx, y: n.position.y + dy } } : n)));
      // Flush any pending arrow-key nudge BEFORE persisting drag moves so the 350 ms nudge timer
      // can never overwrite the new dragged position or invert ⌘Z undo order.
      void saveNudge().then(() => {
        dragAt.current = Date.now();
        dragStop({ clientX, clientY }, movedNodes);
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [nodes, saveNudge],
  );

  // Keyboard Delete / Backspace + Arrow-key nudging for GPU-selected nodes (replaces React Flow's DOM-only keyboard handlers in GPU mode)
  useEffect(() => {
    if (!gpuMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (isStatic || tool === "edit" || inkOn || taskInkOn) return;
      const t = e.target as HTMLElement | null;
      if (
        t &&
        (t.tagName === "INPUT" ||
          t.tagName === "TEXTAREA" ||
          t.tagName === "SELECT" ||
          t.isContentEditable ||
          t.closest('[role="menu"], [role="listbox"], .bd-menu'))
      ) {
        return;
      }
      const ids = selectedIdsRef.current;
      if (!ids.length) return;
      if (e.key === "Backspace" || e.key === "Delete") {
        e.preventDefault();
        onNodesChange(ids.map((id) => ({ type: "remove" as const, id })));
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const step = e.shiftKey ? 20 : 5;
      const dx = e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0;
      const dy = e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0;
      if (!dx && !dy) return;
      e.preventDefault();
      const idSet = new Set(ids);
      setNodes((ns) =>
        ns.map((n) => {
          if (!idSet.has(n.id)) return n;
          const pos = { x: n.position.x + dx, y: n.position.y + dy };
          busy.current.add(n.id);
          nudged.current.set(n.id, pos);
          return { ...n, position: pos };
        }),
      );
      clearTimeout(nudgeTimer.current);
      nudgeTimer.current = setTimeout(() => void saveNudge(), 350);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [gpuMode, tool, inkOn, taskInkOn, onNodesChange, saveNudge]);


  return (
    <BoardCtx.Provider value={ctx}>
      {pageItems === 0 && (
        // An empty page: rendered behind ReactFlow so live agent cursors (e.g. Claude) float above it.
        <div className="bd-empty">
          <div className="bd-empty-in">
            <img src={emptyBoard} alt="" />
            <p className="bd-empty-say">This page is empty.</p>
            <p className="bd-empty-line">
              {projectTrusted && providers.some(isProviderSignedIn)
                      ? "Drop HTML files or screenshots here, or ask your agent to add screens."
                      : "Connect an agent or drop a file here."}
            </p>
          </div>
        </div>
      )}
      <LinkContext.Provider value={canvasLinks}>
      <ReactFlow
        className={gpuMode ? "bd-gpu" : undefined}
        nodes={renderedNodes}
        nodeTypes={nodeTypes}
        edges={renderedEdges}
        edgeTypes={edgeTypes}
        nodesConnectable={false}
        edgesFocusable={false}
        onNodesChange={onNodesChange}
        nodesDraggable={!isStatic}
        onNodeDragStart={(_e, _n, dragged) => dragStart(dragged)}
        onNodeDragStop={(e, _n, dragged) => dragStop(e, dragged)}
        onNodeDoubleClick={openNode}
        onPaneClick={() => {
          setActiveId(null);
          setWokenSettings(null);
          setHoverInteractiveId(null);
          closeThread();
          if (gpuMode) setNodes((ns) => (ns.some((n) => n.selected) ? ns.map((n) => (n.selected ? { ...n, selected: false } : n)) : ns));
        }}
        onMoveStart={() => setCanvasMoving("rf", true)}
        onMoveEnd={(_e, v) => {
          setCanvasMoving("rf", false);
          if (boardRef.current.nodes.some((n) => n.page === pageRef.current)) writeJson(vpKey(pageRef.current), v);
          pickNopic();
        }}
        fitView={!gpuMode && !savedVp && !linkNode && initial.nodes.some((n) => n.page === page)}
        fitViewOptions={initialFitViewOptions}
        defaultViewport={firstVp ?? undefined}
        minZoom={MIN_ZOOM}
        maxZoom={MAX_ZOOM}
        panOnScroll
        panOnScrollSpeed={scrollSpeed}
        panOnScrollMode={PanOnScrollMode.Free}
        zoomOnScroll={false}
        zoomOnPinch={!PHONE}
        zoomOnDoubleClick={false}
        multiSelectionKeyCode="Meta"
        selectionKeyCode={gpuMode ? null : "Shift"}
        // Not while a pen is on (the task field's or a comment's): there Delete removes a picked stroke,
        // never the selected nodes.
        deleteKeyCode={gpuMode || isStatic || tool === "edit" || inkOn || taskInkOn ? null : DELETE_KEYS}
        disableKeyboardA11y={gpuMode}
        onlyRenderVisibleElements={!gpuMode}
        proOptions={PRO_OPTIONS}
      >
        <ZoomVars selectedCountOverride={gpuMode ? selectedIds.length : undefined} />
        <CanvasDots />
        {gpuMode && (
          <GpuCanvasLayer
            nodes={gpuNodeItems}
            edges={gpuEdges}
            page={page}
            tool={tool}
            canDrag={!isStatic}
            zoomFreezeEnabled={gpuZoomFreeze}
            onSelect={gpuSelectIds}
            onToggleSelect={gpuToggleSelect}
            onOpen={gpuOpenNode}
            onHoverInteractive={setHoverInteractiveId}
            onDeepZoomFocus={setDeepFocusIds}
            onVisibleWidgets={setVisibleWidgetIds}
            onDragCommit={gpuDragCommit}
            onFatalError={() => setGpuFailed(true)}
          />
        )}
        {canvasAgentCursors.length > 0 && <CanvasAgentCursors items={canvasAgentCursors} />}
        <ViewLive on={!gpuMode && ownCanvas} largeOnly={false} nodes={board.nodes} page={page} snaps={snaps} />
      </ReactFlow>
      </LinkContext.Provider>

      {tool === "hand" && <HandLayer />}
      {(tool === "text" || tool === "note") && <BoxLayer onBox={(r, click) => void onText(r, click, tool)} />}
      {tool === "comment" && !inkOn && <CommentLayer activeId={activeId} onPlace={placePin} />}
      {tool === "edit" && !isStatic && !remoteMode && (
        <EditLayer page={page} isPage={isEditable} onWake={wakeNode} onDone={() => setTool("move")} project={project} boardRects={gpuMode ? rects : undefined} />
      )}
      {/* The pen tool: a sketch; every stroke of one use is one drawing (saved when the tool is left). */}
      {tool === "pen" && !inkOn && (
        <PenLayer
          pending={pendingSketch}
          color={SKETCH_COLOR}
          size={SKETCH_SIZE}
          onStroke={(stroke) => {
            sketchRef.current = [...sketchRef.current, stroke];
            setPendingSketch((cur) => [...cur, stroke]);
          }}
        />
      )}
      {/* The task field's pen (SPEC §4): board px, one drawing may cross several nodes. */}
      {taskInkOn && (!threadGroup || inkSide) && (
        <PenLayer
          className="ink"
          pending={[]}
          color={MARK_COLOR}
          hint={PHONE ? "Draw for this task. Tap the pen to finish." : "Draw for this task · Esc when done"}
          onStroke={(st) => setTaskInk((k) => [...k, st])}
          strokes={taskInk}
          onPick={(i, at, hold) => pickStroke("task", i, at, hold)}
        />
      )}
      {/* A phone held still on a stroke (SPEC §4): a small dark «Delete» at the press. */}
      {picked?.chip && (
        <button className="bd-stroke-chip" style={{ left: picked.chip.x, top: picked.chip.y }} onPointerDown={(e) => e.stopPropagation()} onClick={removePicked}>
          Delete
        </button>
      )}
      {/* The comment's pen (in its box): the drawing goes with that comment. */}
      {inkOn && threadGroup && (
        <PenLayer
          className="ink"
          pending={[]}
          color={MARK_COLOR}
          hint="Draw for this comment · Esc when done"
          onStroke={inkStroke}
          strokes={commentInkBoard}
          onPick={(i, at, hold) => pickStroke("comment", i, at, hold)}
        />
      )}

      <div className="bd-left" ref={leftRef}>
        <LinkContext.Provider value={canvasLinks}>
        <PagePanel
          project={project}
          board={board}
          page={page}
          notes={pageNotes}
          home={homeUrl()}
          onOpen={(p, fresh) => {
            if (fresh) applyBoard(normalize(fresh));
            goPage(p);
          }}
          onBoard={(fresh) => applyBoard(normalize(fresh))}
          folder={folder}
          folded={pagesFolded}
          onFold={setFoldedPages}
          chip={{ live, title: live ? "live" : "disconnected" }}
        />
        </LinkContext.Provider>
      </div>

      {(
        <Toolbar
          tool={tool}
          setTool={(t) => {
            setTool(t);
          }}
          agent={
            !isStatic && (TASK_TOOL_STAYS || (watch !== null && (!midShown || taskGenie)))
              ? {
                  draft: taskText.trim().length > 0 || taskInks.mid.length > 0 || taskPics.mid.length > 0,
                  shown: TASK_TOOL_STAYS ? midShown : undefined,
                  panel: inPanel,
                  press: toggleTask,
                }
              : undefined
          }
          hints={pageItems === 0 && tool === "move" ? "agent" : undefined}
          onImage={canAddImages ? () => fileRef.current?.click() : undefined}
          // The pen's unsaved strokes, the comment's drawing and the Edit tool have their own ⌘Z: no ↶ then.
          onUndo={
            undoOn && tool !== "edit" && tool !== "pen" && !inkOn && history.current.has("undo", page)
              ? () => {
                  showRemoved(null); // a phone's «Deleted · Undo» would undo the same step again
                  undoStep("undo");
                }
              : undefined
          }
        />
      )}
      {canAddImages && (
        <input
          ref={fileRef}
          type="file"
          accept="image/*,.heic,.heif,video/mp4,video/webm,video/quicktime,.mp4,.webm,.mov,.m4v"
          multiple
          hidden
          onChange={(e) => {
            const files = Array.from(e.target.files ?? []);
            e.target.value = "";
            void addImages(files);
          }}
        />
      )}
      {dropping && (
        <div
          className="bd-drop"
          onDragOver={(e) => {
            e.preventDefault();
            const to = dropPlace(e.clientX, e.clientY);
            e.dataTransfer.dropEffect = to === "none" ? "none" : "copy";
            setDropping(to);
          }}
          onDragLeave={(e) => e.target === e.currentTarget && setDropping(null)}
          // No pointer moves while files are dragged: the drag ended and the browser did not say so. It covers everything.
          onPointerMove={() => setDropping(null)}
          onDrop={(e) => {
            e.preventDefault();
            setDropping(null);
            const to = dropPlace(e.clientX, e.clientY);
            if (to === "canvas") return void addImages(Array.from(e.dataTransfer.files), rf.screenToFlowPosition({ x: e.clientX, y: e.clientY }));
            if (to === "none") return;
            const { files, folders } = droppedFiles(e.dataTransfer);
            void giveFiles(files, to === "side", folders);
          }}
        >
          {dropping !== "none" && (
            <div className={`bd-drop-zone ${dropping}`} style={dropBox(dropping)}>
              <div className="bd-drop-label bd-panel">{dropping === "canvas" ? "Drop images or videos to add them here" : "Drop files for the agent"}</div>
            </div>
          )}
        </div>
      )}
      {imageNote && <div className="bd-image-note bd-panel">{imageNote}</div>}

      <ZoomPill onFit={gpuMode ? () => fitPage(pageRef.current, 250) : undefined} />
      {!isStatic && (
          <SettingsButton open={settingsOpen} onOpen={() => setSettingsOpen(true)} />
        )}
        {settingsOpen && <SettingsModal onClose={() => setSettingsOpen(false)} />}
      {bare && (
        <button className="bd-bars-back bd-panel" onClick={showBars}>
          Show interface <span>⌘\</span>
        </button>
      )}

      <Pins pins={shownPins} rects={rects} pageNodes={pageNodes} inks={inks} openKey={threadKey} onOpen={openPin} onMove={movePin}>
        {(at) => {
          const g = threadGroup;
          if (!g) return null;
          const node = g.nodeId ? board.nodes.find((n) => n.id === g.nodeId) : undefined;
          return (
            <LinkContext.Provider value={linkWorld}>
            <CommentPanel
              node={node}
              title={threadTitle(g)}
              target={threadTarget(g)}
              // The state of the page under the pin at Send (another file, a tab opened, a field filled).
              freshState={node && isPageNode(node) && !isStatic ? () => pageState([node.id]) : undefined}
              providers={canManaged ? providers : undefined}
              activeProvider={canManaged && selectedProvider !== "external" ? selectedProvider : undefined}
              style={besidePin(at)}
              // Sent or queued: the box closes and the comment tool stays on, so the next tap puts the
              // next comment. The new pin stays: it is in the list at once, before the server's
              // event brings it (no blink between the draft pin and the real one).
              // Another pin opened meanwhile stays open: it is not the box of this comment.
              onAdded={(c, here) => {
                setComments((cs) => (cs.some((x) => x.id === c.id) ? cs : [...cs, c]));
                if (here) closeThread();
                showToast(c.draft ? "Saved to queue" : "Comment sent");
                if (!c.draft && canManaged) {
                  const mentioned = c.targetProvider ?? parseProviderMention(c.text);
                  const routed = mentioned ?? (selectedProvider !== "external" ? selectedProvider : undefined);
                  if (routed) {
                    if (mentioned && mentioned !== selectedProvider) chooseProvider(mentioned);
                    void dispatchManaged(routed, [c.id]);
                  }
                }
              }}
              comments={g.comments}
              marks={ink.strokes}
              markTime={ink.time}
              markScroll={ink.scroll}
              inkOn={inkOn}
              onInk={() => {
                setTaskInkOn(false);
                setInkOn((on) => !on);
              }}
              undoMark={() => setInk((i) => ({ ...i, strokes: i.strokes.slice(0, -1) }))}
              clearMarks={() => {
                setInk({ strokes: [] });
                setInkOn(false);
              }}
              onClose={closeThread}
            />
            </LinkContext.Provider>
          );
        }}
      </Pins>

      {(() => {
        const field = (w: WatchState, side: boolean) => (
        <TaskField
          onMinimize={side ? undefined : toggleTask}
          project={project}
          text={side ? sideText : taskText}
          // On its way into the button with the panel open its words are in the panel already: a voice that still writes here would double them.
          setText={side ? setSideText : gone === "mid" ? () => {} : setTaskText}
          selected={selectedIds.flatMap((id): TaskNode[] => {
            const name = nodeName(id);
            return name ? [{ id, name }] : [];
          })}
          pageNodes={mentionNodes}
          agent={takesPage(w, page)}
          folder={folder}
          // No rows over the field: the corner pills and their panels list the work.
          rows={[]}
          doneToday={0}
          showDone={showDone}
          onShowDone={setShowDone}
          unfold={unfold}
          onUnfold={(r) => {
            setUnfold(r?.key ?? null);
            // Its answer is read once its row is open (as a thread that opens).
            if (r && r.kind !== "job") markRead([r.item as Comment]);
          }}
          penOn={taskInkOn && side === inkSide}
          strokes={(side ? taskInks.side : taskInks.mid).length}
          onPen={() => {
            setTaskInkOn((on) => !on || side !== inkSide);
            setInkSide(side);
            setPicked(null);
            if (!side) return;
            // This field is there with a comment or the Edit tool open too: their pen and their layer give way, and the
            // keys of the drawing (Esc, ⌘Z, Delete) go to the canvas.
            setInkOn(false);
            if (tool === "edit") setTool("move");
            (document.activeElement as HTMLElement | null)?.blur?.();
          }}
          onUndoStroke={() => setTaskInk((k) => k.slice(0, -1), side)}
          pics={side ? taskPics.side : taskPics.mid}
          onPics={(next) => setTaskPics((m) => (side ? { ...m, side: next } : { ...m, mid: next }))}
          onFiles={(files) => void giveFiles(files, side)}
          onDropQueued={(id) => void sendComment({ op: "rm", id })}
          onSend={(queue) => sendTask(queue, side)}
          onMention={(id) => setNodes((ns) => ns.map((n) => (n.id === id && !n.selected ? { ...n, selected: true } : n)))}
          providers={canManaged ? providers : undefined}
          selectedProvider={canManaged ? selectedProvider : undefined}
          onSelectProvider={canManaged ? chooseProvider : undefined}
          onAgentPrefs={canManaged ? handleAgentPrefs : undefined}
          onConnectProvider={canManaged ? (p, act) => void handleConnectProvider(p, act) : undefined}
          permissionMode={canManaged ? permMode : undefined}
          onPermissionMode={canManaged ? (m) => void handlePermissionMode(m) : undefined}
          watchLabel={[w.agent, w.model].filter(Boolean).join(" · ") || undefined}
          watchWorking={externalWorking}
          connections={canManaged ? connections : undefined}
          lockedTask={side ? activeTaskTab : null}
        />
        );
        const ready = !isStatic ? (watch ?? (canManaged && providers.length > 0 ? { all: false, pages: [] } : null)) : null;
        // The panel's own field is always there with its chat; the one at the bottom goes and comes (`midShown`).
        return (
          <>
            {ready && !threadGroup && tool !== "edit" && (midShown || taskGenie) && field(ready, false)}
            {!agentOpen && canManaged && actionGate?.kind === "trust" && (
              <div className="bd-ag-float bd-safety-float" role="region" aria-label="What can the agent change?">
                <div className="bd-panel bd-safety-panel">
                  <RecoveryCard
                    scenario="safety"
                    title="What can the agent change?"
                    // The two boxes are the rules that each agent gets (src/agent-help.ts), not a lock: this line says what the access is.
                    body={`With access, it can edit files and run commands in ${folder ?? "this folder"} without asking.`}
                    zones={[
                      { name: "Canvas workspace", text: <>Drafts and comments go in <code>freym/</code> and <code>.board/</code>.</> },
                      { name: "Your app code", text: "The agent edits app files only when you ask." },
                    ]}
                    actions={[
                      { label: "Allow access", onClick: () => void handleTrustProject("bypass"), variant: "primary" },
                      { label: "Ask in sidebar", onClick: () => void handleTrustProject("ask"), variant: "soft" },
                    ]}
                    onClose={() => setActionGate(null)}
                  />
                </div>
              </div>
            )}
            {!agentOpen && canManaged && pendingApprovals.length > 0 && (
              <div className="bd-ag-float" role="region" aria-label="Agent approvals">
                {pendingApprovals.map((ap) => (
                  <div key={ap.id} className="bd-ag-card approval">
                    <b>{ap.summary}</b>
                    {ap.detail && <pre className="bd-ag-term">{ap.detail.slice(0, 400)}</pre>}
                    <div className="bd-ag-actions">
                      <Button tone="primary" onClick={() => void approveAgent(ap.id, "allow").then(() => refreshProviders(false))}>Allow</Button>
                      {ap.allowSession && (
                        <Button onClick={() => void approveAgent(ap.id, "allow_session").then(() => refreshProviders(false))}>Always</Button>
                      )}
                      <Button tone="quiet" onClick={() => void approveAgent(ap.id, "deny").then(() => refreshProviders(false))}>Deny</Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
            {agentOpen && (
              <LinkContext.Provider value={linkWorld}>
                <AgentPanel
                  sheet={!roomy}
                  nodes={board.nodes}
                  comments={comments}
                  pending={pendingTasks}
                  page={page}
                  commentNode={commentNode}
                  onNode={showAgentNode}
                  onClose={() => openAgent(false)}
                  field={ready && field(ready, true)}
                  providers={canManaged ? providers : undefined}
                  selectedProvider={canManaged ? selectedProvider : undefined}
                  onSelectProvider={canManaged ? chooseProvider : undefined}
                  focusSession={focusSession}
                  watchLabel={watch ? ([watch.agent, watch.model].filter(Boolean).join(" · ") || undefined) : undefined}
                  trusted={projectTrusted}
                  permissionMode={permMode}
                  approvals={pendingApprovals}
                  actionGate={actionGate}
                  folder={folder}
                  connections={canManaged ? connections : undefined}
                  onTrust={canManaged ? (m) => void handleTrustProject(m) : undefined}
                  onLogin={(p) => void handleConnectProvider(p, "login")}
                  onCancelLogin={(p) => void loginAgentProvider(p, true).then(() => refreshProviders(true))}
                  onInstall={(p) => void handleConnectProvider(p, "install")}
                  onApprove={(aid, dec) => void approveAgent(aid, dec).then(() => refreshProviders(false))}
                  onStop={(sid) => void stopAgent(sid)}
                  onDismissGate={() => setActionGate(null)}
                  onActiveTaskSession={setActiveTaskTab}
                  onNewTaskSession={canManaged ? (p) => void handleNewTaskSession(p) : undefined}
                  onCloseSession={canManaged ? (sid) => void handleCloseSession(sid) : undefined}
                />
              </LinkContext.Provider>
            )}
            {webMobileSwitcher && !threadGroup && tool !== "edit" && (
              <nav className="bd-mob-switch" aria-label="Switch between Board and Chat">
                <button
                  type="button"
                  className={`bd-mob-seg${!agentOpen ? " on" : ""}`}
                  aria-pressed={!agentOpen}
                  onClick={() => openAgent(false)}
                >
                  <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1" strokeLinejoin="round" aria-hidden="true">
                    <rect x="2.2" y="2.2" width="4.6" height="4.6" rx="1.1" />
                    <rect x="9.2" y="2.2" width="4.6" height="4.6" rx="1.1" />
                    <rect x="2.2" y="9.2" width="4.6" height="4.6" rx="1.1" />
                    <rect x="9.2" y="9.2" width="4.6" height="4.6" rx="1.1" />
                  </svg>
                  <span>Board</span>
                </button>
                <button
                  type="button"
                  className={`bd-mob-seg${agentOpen ? " on" : ""}`}
                  aria-pressed={agentOpen}
                  onClick={() => openAgent(true)}
                >
                  <span className="bd-mob-seg-ico">
                    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M3 3.5h10A1.5 1.5 0 0 1 14.5 5v5.8A1.5 1.5 0 0 1 13 12.3H6.6L3.4 14.6a.4.4 0 0 1-.64-.32V12.3H3A1.5 1.5 0 0 1 1.5 10.8V5A1.5 1.5 0 0 1 3 3.5Z" />
                    </svg>
                    {anyAgentWorking ? (
                      <i className="bd-spin bd-mob-seg-spin" aria-hidden="true" />
                    ) : pendingApprovals.length > 0 ? (
                      <i className="bd-mob-seg-dot" aria-hidden="true" />
                    ) : null}
                  </span>
                  <span>Chat</span>
                </button>
              </nav>
            )}
          </>
        );
      })()}

      {removed && (
        <div className="bd-toast" role="status">
          <span className="bd-toast-text">{removed.error ? `Not deleted: ${removed.error}` : `Deleted «${removed.title}»`}</span>
          {!removed.error && (
            <button onClick={undoRemove}>
              <ArrowUndo size={16} />
              Undo
            </button>
          )}
        </div>
      )}
      {!removed && linkToast && (
        <div className="bd-toast info" role="status">
          <span className="bd-toast-text">{linkToast.text}</span>
          {linkToast.alt && <button onClick={linkToast.alt.onClick}>{linkToast.alt.label}</button>}
        </div>
      )}

      {(
        <div className="bd-corner" ref={cornerRef}>
          <LinkContext.Provider value={linkWorld}>
          <Activity
            panel={{
              comments: activity.inWork,
              asks: activity.asks,
              jobs: NO_JOBS,
              agents,
              done: activity.done,
              now,
              pageName: (c) => {
                const p = c.nodeId ? pageOf.get(c.nodeId) : c.page;
                return board.pages.find((x) => x.id === p)?.title;
              },
              onBoard: (c) => (c.nodeId ? pageOf.has(c.nodeId) : board.pages.some((x) => x.id === c.page)),
              // Each row its own kind: a second press on one row never jumps to another page. A task
              // (no node, no pin) shows as from the replies list: its page, its nodes, its row unfolded.
              // A row press opens the comment itself (its page, its pin, its thread), as the replies list does.
              showComment: (c) => void (showThread(c, "row") || reveal(`row:${c.id}`, c.nodeId ? [c.nodeId] : [], c.nodeId ? [] : [c])),
              answerComment: async (c, text) => {
                const res = await answerCommentApi(c.id, text);
                if (!res.ok) return res.error;
                if (res.comment) {
                  setComments((cur) => cur.map((x) => (x.id === res.comment!.id ? res.comment! : x)));
                  markRead([res.comment]);
                } else {
                  markRead([c]);
                }
                return null;
              },
              onReadComment: (c) => markRead([c]),
              closeComment: (c) => void sendComment({ op: "close", id: c.id }).then((ok) => (ok ? markRead([c]) : say("The comment was not closed. Try again."))),
              showJob: (j) => j.page && j.page !== pageRef.current && goPage(j.page),
              ...(canAgent && !agentOpen ? { seeAgents: () => openAgent(true) } : {}),
              ...(!isStatic
                ? {
                    dismissAgent: (a) => {
                      setAgents((cur) => cur.filter((x) => x.id !== a.id));
                      void dismissAgentApi(a.id, a.at).then((next) => next && setAgents(next));
                    },
                  }
                : {}),
            }}
            place={activity.placeOf}
            waiting={activity.waitItems}
            waitFree={activity.waitFree}
            waitChoice={
              canManaged && noAgentConnected(providers)
                ? { agents: providers.map((p) => ({ id: p.id, name: p.label, note: agentPlan(p.id) })), pick: (id) => connections.show(id as AgentProviderId) }
                : undefined
            }
            waitAgentLabel={canManaged ? waitAgentLabel : undefined}
            onStartWaitAgent={canManaged ? () => void dispatchManaged(activeManagedProvider) : undefined}
            onSwitchWaitAgent={canManaged ? () => connections.show(null) : undefined}
            folder={folder}
            page={page}
            news={activity.news}
            agentSidebar={canAgent && roomy ? { open: agentOpen, toggle: () => openAgent(!agentOpen) } : undefined}
            answerOf={(id) => {
              const c = comments.find((x) => x.id === id && x.kind === "task");
              return c && answerRow(c);
            }}
            queue={
              {
                    // A queued task that still drops out of the field is not counted yet (ui/fly.ts).
                    items: drafts.filter((c) => !heldIds.has(c.id)),
                    selected: sendScope === drafts ? null : sendScope.length,
                    sending,
                    onSend: () => void sendDrafts(),
                    onShow: (c) => void showThread(c, "queue"),
                    onDrop: (c) => void sendComment({ op: "rm", id: c.id }).catch(() => false).then((ok) => !ok && say("It was not taken back. Try again.")),
                  }
            }
            onShowWaiting={(id) => {
              const c = activity.waitComments.find((x) => x.id === id);
              if (c) showThread(c, "wait");
            }}
            // One item at a time: a fit of all of them zoomed a phone far out over a page of images, and it
            // crashed. An answer is seen with the results that it names: they are one item.
            onShowNew={(i) => {
              check(i.results);
              if (i.kind === "result") return void reveal(`new:${i.id}`, [i.id]);
              const c = activity.replyComments.find((x) => x.id === i.id);
              // Its node (or page) is gone: nothing to show or open; it counts as read and leaves the list. A task's
              // answer still shows in the panel: its row reads it.
              if (c && !showThread(c, "reply") && c.kind !== "task") markRead([c]);
            }}
            onSeenAll={() => {
              markRead(activity.replyComments);
              check(activity.freshNodes);
            }}
          />
          </LinkContext.Provider>
        </div>
      )}

      {pinnedSettingsNode && (
        <PinnedSettingsPanel node={pinnedSettingsNode} anchor={pinnedSettings?.anchor} />
      )}
    </BoardCtx.Provider>
  );
}

export function App() {
  const [state, setState] = useState<{
    project: string;
    slug?: string;
    folder?: string;
    artifactBase: string;
    board: Board;
    snaps: Snaps;
    missing: string[];
    stale: string[];
    progress: Record<string, Progress>;
    agents: AgentRun[];
    view?: string;
  } | null>(null);
  const [error, setError] = useState<{ reason?: string; problem?: string; corrupt?: boolean; file?: string; backup?: BoardBackupInfo } | null>(null);

  useEffect(() => {
    getState()
      .then((s) => {
        document.title = `${s.project} · board`;
        setState({
          project: s.project,
          slug: typeof s.slug === "string" ? s.slug : undefined,
          folder: typeof s.folder === "string" ? s.folder : undefined,
          artifactBase: s.artifactBase ?? `${location.protocol}//${location.hostname}:${s.artifactPort}`,
          board: s.board,
          snaps: s.snaps ?? {},
          missing: s.missing ?? [],
          stale: s.stale ?? [],
          progress: s.progress ?? {},
          agents: s.agents ?? [],
          view: s.view,
        });
      })
      .catch((e: Error & { reason?: unknown; problem?: unknown; corrupt?: unknown; file?: unknown; backup?: BoardBackupInfo }) => {
        console.warn("freym: the board server does not answer:", e.message);
        setError({
          reason: typeof e.reason === "string" ? e.reason : undefined,
          problem: typeof e.problem === "string" ? e.problem : undefined,
          corrupt: Boolean(e.corrupt),
          file: typeof e.file === "string" ? e.file : undefined,
          backup: e.backup,
        });
      });
  }, []);

  // The board server stopped or corrupt board recovery (02B).
  if (error) return <ServerStopped reason={error.reason} problem={error.problem} corrupt={error.corrupt} backup={error.backup} />;
  if (!state) return null;
  return (
    <div className="bd-root">
      <ReactFlowProvider>
        <Canvas
          project={state.project}
          slug={state.slug}
          folder={state.folder}
          artifactBase={state.artifactBase}
          initial={state.board}
          initialSnaps={state.snaps}
          initialMissing={state.missing}
          initialStale={state.stale}
          initialProgress={state.progress}
          initialAgents={state.agents}
          initialView={state.view}
        />
      </ReactFlowProvider>
    </div>
  );
}


const SERVE_COMMAND = "freym serve";

function ServerStopped({ reason, problem, corrupt, backup }: { reason?: string; problem?: string; corrupt?: boolean; backup?: BoardBackupInfo }) {
  const copyKey = useCopyMark(SERVE_COMMAND);
  const [step, setStep] = useState<"review" | "confirm" | "done">("review");
  const [busy, setBusy] = useState(false);
  const [restoreErr, setRestoreErr] = useState<string | null>(null);
  const [restoredAt, setRestoredAt] = useState<string | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  const reviewBtnRef = useRef<HTMLButtonElement>(null);
  const [noFinder, setNoFinder] = useState(false);
  const hubHref = `${location.protocol}//localhost${location.port ? `:${location.port}` : ""}/`;
  /** «28 Dec 2026, 10:42 AM», as in the design and the same on each Mac. `short`: only the time for a backup of today. */
  const fmtBackupTime = (iso?: string | null, short = false) => {
    const d = new Date(iso ?? NaN);
    if (Number.isNaN(d.getTime())) return "Previous snapshot";
    const time = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }).replace(/\s/g, " ");
    if (short && d.toDateString() === new Date().toDateString()) return time;
    return `${d.getDate()} ${d.toLocaleDateString("en-US", { month: "short" })} ${d.getFullYear()}, ${time}`;
  };
  useEffect(() => {
    if (step !== "confirm") return;
    cancelBtnRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setStep("review");
        requestAnimationFrame(() => reviewBtnRef.current?.focus());
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [step]);

  const permissionBlocked = Boolean(reason && /EACCES|EPERM|permission|access denied|not permitted/i.test(reason));
  if (permissionBlocked) {
    return (
      <div className="bd-empty no-tools">
        <div className="bd-recover-wrap">
          <RecoveryCard
            scenario="safety"
            title="Folder access is required"
            body="Freym doesn’t have permission to read this project folder. Grant folder access in macOS System Settings, then retry."
            actions={[
              { label: "Retry", onClick: () => location.reload(), variant: "primary" },
              { label: "Back to projects", href: hubHref, variant: "soft" },
            ]}
            footer={reason ? <div className="bd-recover-code">{reason}</div> : undefined}
          />
        </div>
      </div>
    );
  }

  if (reason || corrupt) {
    const hasBackup = Boolean(backup?.available);
    const timeStr = fmtBackupTime(backup?.at);
    // Only the Mac itself has this Finder: not a phone or another computer that opens the board.
    const showFile = (
      <>
        <button className="bd-recover-link" onClick={() => void revealBoardFile().then((ok) => setNoFinder(!ok))}>
          Show file in Finder
        </button>
        {noFinder && <p role="status">Finder did not open. The file is <code>.board/board.json</code> in this project’s folder.</p>}
      </>
    );
    const doRestore = async () => {
      setBusy(true);
      setRestoreErr(null);
      const res = await restoreBoardBackup();
      setBusy(false);
      if (res.ok) {
        setRestoredAt(res.restoredAt ?? backup?.at ?? null);
        setStep("done");
      } else {
        setRestoreErr(res.error ?? "Could not restore backup.");
      }
    };
    return (
      <div className="bd-empty no-tools">
        <div className="bd-recover-wrap">
          <img src={tornPaper} alt="" />
          {step === "review" && (
            <>
              <h1>This board file couldn’t be read</h1>
              {(problem || reason) && <div className="bd-recover-code">{problem || reason}</div>}
              {hasBackup && (
                <div className="bd-recover-card">
                  <time>{`Last backup · ${timeStr}`}</time>
                  <p>Restoring may undo newer layout changes. Your HTML files and images stay unchanged.</p>
                </div>
              )}
              <div className="bd-recover-acts">
                {hasBackup && (
                  <Button look="main" ref={reviewBtnRef} onClick={() => setStep("confirm")}>
                    Review backup
                  </Button>
                )}
                <Button look="main" tone="soft" href={hubHref}>
                  Back to projects
                </Button>
              </div>
              {showFile}
            </>
          )}
          {step === "confirm" && (
            <>
              <h1>Restore this version?</h1>
              <p>Freym will save the unreadable file as <code>.board/board.damaged.json</code> before replacing it.</p>
              <div className="bd-recover-card">
                <time>{`Last backup · ${timeStr}`}</time>
                <p>Restoring may undo newer layout changes. Your HTML files and images stay unchanged.</p>
              </div>
              {restoreErr && <p style={{ color: "var(--accent-text)" }}>{restoreErr}</p>}
              <div className="bd-recover-acts">
                <Button look="main" disabled={busy} onClick={() => void doRestore()}>
                  {busy ? "Restoring…" : "Save a copy and restore"}
                </Button>
                <Button
                  look="main" tone="soft"
                  ref={cancelBtnRef}
                  disabled={busy}
                  onClick={() => {
                    setStep("review");
                    requestAnimationFrame(() => reviewBtnRef.current?.focus());
                  }}
                >
                  Cancel
                </Button>
              </div>
              {showFile}
            </>
          )}
          {step === "done" && (
            <>
              <h1>{`Board restored to ${fmtBackupTime(restoredAt ?? backup?.at, true)}`}</h1>
              <p>The previous file was saved as <code>.board/board.damaged.json</code>.</p>
              <div className="bd-recover-acts">
                <Button look="main" autoFocus onClick={() => location.reload()}>
                  Open board
                </Button>
              </div>
            </>
          )}
        </div>
      </div>
    );
  }
  const restart = () => {
    location.reload();
  };
  return (
    <div className="bd-empty no-tools">
      <div className="bd-recover-wrap">
        <img src={tornPaper} alt="" />
        <h1>Freym’s local service stopped</h1>
        <p>Start it again in this project’s folder, then reload. Your files and comments are saved.</p>
        <div className="bd-recover-acts bd-mac-only">
          <Button look="main" onClick={restart}>Reload</Button>
          <Button look="main" tone="soft" href={hubHref}>Back to Projects</Button>
        </div>
        <div className="bd-wait-cmd bd-stopped-cmd bd-mac-only">
          <code>{SERVE_COMMAND}</code>
          <button
            className="bd-wait-copy"
            title={`Copy «${SERVE_COMMAND}»: paste it in Terminal, in this project's folder`}
            aria-label={`Copy ${SERVE_COMMAND}`}
            onMouseDown={(e) => e.preventDefault()}
            onClick={copyKey.copy}
          >
            <CopyMark state={copyKey} />
          </button>
        </div>
      </div>
    </div>
  );
}
