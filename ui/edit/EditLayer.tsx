// The layer of the Edit tool (E): direct manipulation on live local HTML pages.
// Click to pick a block (clicking a child inside a selected container picks the child; ⌘-click
// pierces overlays), drag to move (`translate`, snapping to parent & siblings, ⌘ free, Alt gaps),
// drag onto another page or ⌘C/⌘V to copy a block across pages, 8 handles to resize (edge-pinned
// across centered/flex/max-width layouts), double-click or Enter to edit text, arrows to nudge,
// and a top bar with full DOM breadcrumbs, child picker, Undo and Done.
import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useReactFlow, useStore } from "@xyflow/react";
import { ArrowUndo, ChevronRight } from "../icons";
import { frameCanScroll, frameLive, frameOf, frameScroll, frameScrollBy, frameScrollTo, onFrameChange } from "../frameScroll";
import { editClip, editDelete, editPaste, editStep, editStyle, type BlockFrom, type EditDone } from "../api";
import { keyLetter } from "../keys";
import { wheelPan } from "../pan";
import {
  BLOCK_CLIP,
  cancelPendingTyping,
  editApply,
  editCancel,
  editHit,
  editPreview,
  editPreviewResolve,
  editSelect,
  editTrial,
  editTrialEnd,
  editWatch,
  endTyping,
  followClip,
  frameBoxes,
  frameFid,
  getLastEditNode,
  hasInlineProp,
  lastBlockClip,
  lostTyping,
  moveStamp,
  onBoxes,
  onFrameReady,
  onTyping,
  px,
  queueWrite,
  readTranslate,
  rememberOwnWrite,
  setBlockClip,
  setLastEditNode,
  startTyping,
  translateValue,
  typingNow,
  type BlockClip,
  type Box,
  type ElInfo,
  type Hit,
  type ResizePin,
  type Trial,
} from "./frameEdit";

/** A Mac: Ctrl+V sends no paste event there (only ⌘V does). */
const MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

/** The selected block: its node, the sha of the text the page shows, what the frame said about it. */
export type EditSel = { nodeId: string; sha: string; el: ElInfo };
type Handle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";
type Rect = { x: number; y: number; w: number; h: number };
type ScreenBox = { left: number; top: number; width: number; height: number };

/**
 * A block carried onto another page (drag-and-drop between pages): over another page a copy shows
 * where it would land; the drop writes it there. The source page never changes.
 */
type Carry = {
  clip: BlockClip;
  /** Where the pointer holds the block (page px from its top-left). */
  grab: { x: number; y: number };
  /** The page under the pointer (not the one it came from), its preview key and last answer. */
  over: string | null;
  key: string;
  trial: Trial | null;
  /** The copy's HTML per page (each page has its own folder). */
  html: Map<string, string | Promise<string | null>>;
  /** A preview is on its way; `next` = the newest point waiting for it. */
  busy: boolean;
  next: { x: number; y: number } | null;
  woken: Set<string>;
};
type Press =
  | { kind: "wait"; x: number; y: number; lx: number; ly: number; up: boolean; shift: boolean }
  | { kind: "pan"; x: number; y: number; vx: number; vy: number; moved: boolean; exitOnClick: boolean }
  | {
      kind: "move";
      x: number;
      y: number;
      moved: boolean;
      fromInSel: boolean;
      t0: { x: number; y: number };
      grab: { x: number; y: number };
      css?: Record<string, string>;
      box0?: Box;
      tx?: number[];
      ty?: number[];
      carry?: Carry;
    }
  | {
      kind: "size";
      x: number;
      y: number;
      moved: boolean;
      h: Handle;
      box0: Box;
      extraW: number;
      extraH: number;
      maxW: number;
      maxH: number;
      minW: number;
      minH: number;
      hadInlineMaxW: boolean;
      hadInlineMaxH: boolean;
      hadInlineMinW: boolean;
      hadInlineMinH: boolean;
      clearedMaxW: boolean;
      clearedMaxH: boolean;
      clearedMinW: boolean;
      clearedMinH: boolean;
      pin: ResizePin;
      css?: Record<string, string | null>;
    };

const fromOf = (c: BlockClip): BlockFrom => ({ node: c.node, at: c.at, tag: c.tag, sha: c.sha });
const newKey = () => Math.random().toString(36).slice(2);

export function EditLayer({
  page,
  isPage,
  onWake,
  onDone,
  onSel,
  project,
  boardRects,
}: {
  page: string;
  isPage: (id: string) => boolean;
  /** Make a page live (select it); `keep`: the selected ones stay selected. */
  onWake: (id: string, keep?: boolean) => void;
  /** Exit Edit mode back to the canvas Move tool. */
  onDone: () => void;
  onSel?: (s: EditSel | null) => void;
  /** The board's project: a copied block pastes only on its own board. */
  project: string;
  /** Full-page node boxes in GPU Canvas mode (where React Flow only mounts 0-4 DOM nodes). */
  boardRects?: ReadonlyMap<string, Rect>;
}) {
  const rf = useReactFlow();
  const [tx, ty, zoom] = useStore((s) => s.transform);
  const layer = useRef<HTMLDivElement>(null);
  const crumbsRef = useRef<HTMLDivElement>(null);
  const [sel, setSelState] = useState<EditSel | null>(null);
  const selRef = useRef<EditSel | null>(null);
  const selWin = useRef<Window | null>(null);
  const selFid = useRef<string | null>(null);
  /** Latest known file sha per node so flushed nudges commit even after selection changes. */
  const nodeShas = useRef(new Map<string, string>());
  const [hover, setHover] = useState<{ nodeId: string; box: Box; at: number; label: string } | null>(null);
  /** Stamp currently hovered in the top breadcrumb bar or child dropdown. */
  const [crumbHover, setCrumbHover] = useState<number | null>(null);
  /** Child picker popover open from the top breadcrumb bar. */
  const [kidsOpen, setKidsOpen] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  /** Where a move snapped (view px of that node's page), for the guide lines. */
  const [guides, setGuides] = useState<{ nodeId: string; x: number | null; y: number | null } | null>(null);
  /** Alt held: the distances from the selected block to its parent's edges. */
  const [alt, setAlt] = useState(false);
  /** Space held: pan anywhere in Edit mode, matching the main canvas's Space+drag hand pan. */
  const spaceRef = useRef(false);
  const [spaceHeld, setSpaceHeld] = useState(false);

  useEffect(() => {
    const isEd = (el: EventTarget | null) =>
      Boolean((el as HTMLElement | null)?.closest?.("input, textarea, select, [contenteditable]:not([contenteditable='false'])"));
    const on = (e: KeyboardEvent) => {
      setAlt(e.altKey);
      if (e.code === "Space" && !e.metaKey && !e.ctrlKey && !e.altKey && !typingNow() && !isEd(e.target)) {
        e.preventDefault();
        if (!spaceRef.current) {
          spaceRef.current = true;
          setSpaceHeld(true);
        }
      }
    };
    const upKey = (e: KeyboardEvent) => {
      setAlt(e.altKey);
      if (e.code === "Space" && spaceRef.current) {
        spaceRef.current = false;
        setSpaceHeld(false);
      }
    };
    const off = () => {
      setAlt(false);
      spaceRef.current = false;
      setSpaceHeld(false);
    };
    window.addEventListener("keydown", on);
    window.addEventListener("keyup", upKey);
    window.addEventListener("blur", off);
    return () => {
      window.removeEventListener("keydown", on);
      window.removeEventListener("keyup", upKey);
      window.removeEventListener("blur", off);
    };
  }, []);

  const noteTimer = useRef<ReturnType<typeof setTimeout>>();
  const say = useCallback((t: string) => {
    setNote(t);
    clearTimeout(noteTimer.current);
    noteTimer.current = setTimeout(() => setNote(null), 4000);
  }, []);
  useEffect(() => () => clearTimeout(noteTimer.current), []);

  const [, redraw] = useReducer((x: number) => x + 1, 0);
  useEffect(() => onBoxes(redraw), []);

  /** A node's box on the board now. */
  const rectOf = useCallback(
    (id: string): Rect | null => {
      const n = rf.getInternalNode(id);
      if (n) {
        return { x: n.internals.positionAbsolute.x, y: n.internals.positionAbsolute.y, w: n.measured?.width ?? n.width ?? 0, h: n.measured?.height ?? n.height ?? 0 };
      }
      return boardRects?.get(id) ?? null;
    },
    [rf, boardRects],
  );
  /** The topmost HTML page (a local file) under a board point. */
  const pageAt = useCallback(
    (fx: number, fy: number) => {
      if (boardRects) {
        for (const [id, r] of [...boardRects.entries()].reverse()) {
          if (!isPage(id)) continue;
          if (fx >= r.x && fx <= r.x + r.w && fy >= r.y && fy <= r.y + r.h) return { id, r };
        }
        return null;
      }
      for (const n of [...rf.getNodes()].reverse()) {
        if (n.type !== "html" || !isPage(n.id)) continue;
        const r = rectOf(n.id);
        if (r && fx >= r.x && fx <= r.x + r.w && fy >= r.y && fy <= r.y + r.h) return { id: n.id, r };
      }
      return null;
    },
    [rf, rectOf, isPage, boardRects],
  );

  // ---- writes: one at a time (queueWrite, shared with typed words), each with the sha the previous one left ----
  const nudge = useRef<{ nodeId: string; el: { at: number; tag: string }; t: { x: number; y: number }; timer?: ReturnType<typeof setTimeout> } | null>(null);
  const flushNudgeRef = useRef<() => void>(() => {});

  const setSel = useCallback(
    (s: EditSel | null) => {
      const old = selRef.current;
      if (old && (!s || old.nodeId !== s.nodeId || old.el.at !== s.el.at)) flushNudgeRef.current();
      if (old && old.nodeId !== s?.nodeId) editWatch(old.nodeId, null, null);
      if (s) nodeShas.current.set(s.nodeId, s.sha);
      selRef.current = s;
      selWin.current = s ? (frameOf(s.nodeId)?.contentWindow ?? null) : null;
      selFid.current = s ? frameFid(s.nodeId) : null;
      setCrumbHover(null);
      setKidsOpen(false);
      setSelState(s);
      onSel?.(s);
      if (s) editWatch(s.nodeId, s.el.at, null);
    },
    [onSel],
  );

  // Keep the watched hover stamp (from breadcrumb / child menu hover) synced with the frame.
  useEffect(() => {
    const s = sel;
    if (!s) return;
    editWatch(s.nodeId, s.el.at, crumbHover);
  }, [sel, crumbHover]);

  // Keep the active rightmost breadcrumb scrolled into view when selection changes.
  useLayoutEffect(() => {
    const el = crumbsRef.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [sel?.nodeId, sel?.el.at]);

  const select = useCallback(
    (nodeId: string, hit: Hit | null) => {
      if (hit && !hit.stamped) say("This page cannot be edited by hand: its file could not be read for positions.");
      else if (hit?.unstamped && !hit.el) say("These elements are rendered by a script and have no source tag to edit.");
      else if (hit?.el?.unstamped) say(`Script-rendered content inside ${hit.el.label} · editing the container`);
      if (hit?.sha) nodeShas.current.set(nodeId, hit.sha);
      setSel(hit?.el ? { nodeId, sha: hit.sha, el: hit.el } : null);
    },
    [setSel, say],
  );
  /** The same block again (its styles after a write), or another one by its stamp. */
  const reselect = useCallback(
    async (nodeId: string, at: number) => {
      const h = await editSelect(nodeId, at);
      if (h?.el) select(nodeId, h);
    },
    [select],
  );

  /**
   * Select the block at `at` when its page has read the file again (a paste's redo, or a paste the
   * page could not take in place): the frame's next load (a reload keeps the same window object).
   */
  const selectOnLoad = useCallback(
    (nodeId: string, at: number): (() => void) => {
      const fr = frameOf(nodeId);
      if (!fr) return () => {};
      const done = () => void editSelect(nodeId, at).then((h) => h?.el && select(nodeId, h));
      fr.addEventListener("load", done, { once: true });
      return () => fr.removeEventListener("load", done);
    },
    [select],
  );

  /**
   * After a write or an undo (the frame already has the file's style and words, and its stamps
   * moved): the selected block (maybe another one by now) is read again at its moved stamp.
   */
  const afterWrite = useCallback(
    async (nodeId: string, r: EditDone) => {
      setLastEditNode(nodeId);
      nodeShas.current.set(nodeId, r.sha);
      if (selRef.current?.nodeId === nodeId) selRef.current = { ...selRef.current, sha: r.sha };
      const n = nudge.current;
      if (n && n.nodeId === nodeId) n.el = { ...n.el, at: moveStamp(n.el.at, r.moves) };
      const s = selRef.current;
      // No moves: the page reloads, and the block is found again by its path (onFrameReady / onFrameChange).
      if (s?.nodeId === nodeId && r.moves) await reselect(nodeId, moveStamp(s.el.at, r.moves));
    },
    [reselect],
  );
  const applied = useCallback(
    async (nodeId: string, r: EditDone) => {
      editApply(nodeId, r);
      await afterWrite(nodeId, r);
    },
    [afterWrite],
  );
  const commit = useCallback(
    (nodeId: string, el: { at: number; tag: string }, set: Record<string, string | null>) =>
      queueWrite(async () => {
        const before = nodeShas.current.get(nodeId) ?? (selRef.current?.nodeId === nodeId ? selRef.current.sha : undefined);
        if (!before) return editCancel(nodeId, el.at);
        const r = await editStyle({ node: nodeId, at: el.at, tag: el.tag, sha: before, set });
        if (!r.ok) {
          editCancel(nodeId, el.at);
          return say(r.status === 409 ? "The page changed meanwhile (an agent?): it reloads, try again." : `Not saved: ${r.error}`);
        }
        if (!r.nothing) {
          rememberOwnWrite(r.sha, nodeId);
          followClip(nodeId, before, r);
        }
        await applied(nodeId, r);
      }),
    [applied, say],
  );

  const flushNudge = useCallback(() => {
    const n = nudge.current;
    if (!n) return;
    clearTimeout(n.timer);
    nudge.current = null;
    void commit(n.nodeId, n.el, { translate: translateValue(n.t.x, n.t.y) });
  }, [commit]);
  flushNudgeRef.current = flushNudge;

  const deleting = useRef(false);
  const removeBlock = useCallback(
    (nodeId: string, el: { at: number; tag: string; label: string }) => {
      if (deleting.current) return;
      // Drop any unsaved arrow nudge on the block being deleted; flush one belonging to another block.
      const n = nudge.current;
      if (n && n.nodeId === nodeId && n.el.at === el.at) {
        clearTimeout(n.timer);
        nudge.current = null;
      } else {
        flushNudge();
      }
      deleting.current = true;
      void queueWrite(async () => {
        try {
          const before = nodeShas.current.get(nodeId) ?? (selRef.current?.nodeId === nodeId ? selRef.current.sha : undefined);
          if (!before) return say("The page is not ready yet: try again.");
          const r = await editDelete({ node: nodeId, at: el.at, tag: el.tag, sha: before });
          if (!r.ok) return say(`Not deleted: ${r.error}`);
          rememberOwnWrite(r.sha, nodeId);
          followClip(nodeId, before, r);
          if (selRef.current?.nodeId === nodeId) setSel(null);
          setHover(null);
          await applied(nodeId, r);
          say(`Deleted ${el.label} · ⌘Z to undo`);
        } finally {
          deleting.current = false;
        }
      });
    },
    [applied, flushNudge, say, setSel],
  );

  const step = useCallback(
    (dir: "undo" | "redo") => {
      flushNudge();
      const nodeId = selRef.current?.nodeId ?? getLastEditNode();
      if (!nodeId) return say(dir === "undo" ? "Nothing to undo." : "Nothing to redo.");
      void queueWrite(async () => {
        const r = await editStep(nodeId, dir);
        if (!r.ok) return say(r.status === 409 ? "The file changed since your last hand edit, so undo stops here." : `Not done: ${r.error}`);
        if (r.nothing) return say(dir === "undo" ? "Nothing to undo." : "Nothing to redo.");
        rememberOwnWrite(r.sha, nodeId);
        // A pasted or deleted block: clear selection when gone, or re-select it once the reload puts it back.
        if (r.kind === "paste" || r.kind === "delete") {
          if (selRef.current?.nodeId === nodeId) setSel(null);
          if (!r.gone) selectOnLoad(nodeId, r.at);
        }
        await applied(nodeId, r);
      });
    },
    [applied, flushNudge, say, selectOnLoad, setSel],
  );

  // Switching board pages while Edit mode is active: flush pending work and drop the old page's selection.
  const pageInit = useRef(page);
  useEffect(() => {
    if (pageInit.current === page) return;
    pageInit.current = page;
    flushNudge();
    endTyping(true);
    setHover(null);
    setSel(null);
  }, [page, flushNudge, setSel]);

  // Leaving Edit mode: save pending nudge and typed words, stop watching frames.
  useEffect(
    () => () => {
      flushNudgeRef.current();
      endTyping(true);
      const old = selRef.current;
      if (old) editWatch(old.nodeId, null, null);
      selRef.current = null;
      onSel?.(null);
    },
    [onSel],
  );

  // ---- typing in a block ----
  const [typingNode, setTypingNode] = useState<string | null>(null);
  useEffect(
    () =>
      onTyping(async (ev) => {
        if (ev.kind === "start") return setTypingNode(ev.nodeId);
        if (ev.kind === "end") {
          setTypingNode(null);
          // Enter or Esc in the page: the canvas keys work again at once.
          if (document.activeElement === frameOf(ev.nodeId)) layer.current?.focus({ preventScroll: true });
          return;
        }
        if (ev.kind === "saved") return afterWrite(ev.nodeId, ev.r);
        if (ev.kind !== "failed") return;
        say(`The words were not saved: ${ev.error}.`);
      }),
    [afterWrite, say],
  );

  const startText = useCallback(
    async (cx: number, cy: number, all: boolean, targetSel?: EditSel) => {
      flushNudge();
      const s = targetSel ?? selRef.current;
      const r = s ? rectOf(s.nodeId) : null;
      if (!s || !r || !frameLive(s.nodeId)) return;
      if (!s.el.text) return say("No words in this block: double-click a title or a line of text.");
      setHover(null);
      setKidsOpen(false);
      const f = rf.screenToFlowPosition({ x: cx, y: cy });
      const msg = await startTyping(s.nodeId, s.el, s.sha, f.x - r.x, f.y - r.y, all);
      if (msg) say(msg);
    },
    [flushNudge, rf, rectOf, say],
  );

  // ---- a copied block put into a page (⌘V, or a drop from another page): src/handpaste.ts ----
  const pendingPaste = useRef<{ clip: BlockClip; nodeId: string; x: number; y: number; grab?: { x: number; y: number } } | null>(null);
  const placeBlock = useCallback(
    (c: BlockClip, nodeId: string, x: number, y: number, grab: { x: number; y: number } | null, key = newKey(), have?: string) =>
      queueWrite(async () => {
        const fail = (t: string) => {
          editTrialEnd(nodeId, key);
          say(t);
        };
        let html = have;
        if (html == null) {
          const k = await editClip(fromOf(c), nodeId);
          if (!k.ok) return fail(k.status === 409 ? `Not pasted: ${k.error}.` : `This block cannot be pasted: ${k.error}.`);
          html = k.html;
        }
        const t = await editTrial(nodeId, key, html, x, y, grab, { w: c.w, h: c.h });
        if (!t) return fail("The page did not answer: try again.");
        if ("error" in t) return fail(`Not pasted: ${t.error}.`);
        const h = await editSelect(nodeId, null); // the text the page shows (its sha)
        if (!h) return fail("The page did not answer: try again.");
        if (!h.stamped) return fail("This page cannot be edited by hand: its file could not be read for positions.");
        const r = await editPaste({ node: nodeId, sha: h.sha, into: t.into, from: fromOf(c), css: t.css });
        if (!r.ok) return fail(`Not pasted: ${r.error}`);
        rememberOwnWrite(r.sha, nodeId);
        followClip(nodeId, h.sha, r);
        setLastEditNode(nodeId);
        nodeShas.current.set(nodeId, r.sha);
        // The page has the copy already: its other stamps move, the copy gets its own (no reload;
        // when the copy there does not match the file, the page reloads and it is selected then).
        const stop = selectOnLoad(nodeId, r.at);
        editApply(nodeId, { sha: r.sha, at: -1, moves: r.moves, style: null });
        editTrialEnd(nodeId, key, { stamps: r.stamps ?? [], style: r.style });
        if (selRef.current?.nodeId === nodeId) selRef.current = { ...selRef.current, sha: r.sha };
        const n = await editSelect(nodeId, r.at);
        if (n?.el) {
          stop();
          select(nodeId, n);
        }
        say(`Pasted ${c.label}${t.into.tag === "body" ? "" : ` into ${t.into.tag}`} · drag it into place · ⌘Z takes it out`);
      }),
    [say, select, selectOnLoad],
  );
  const placeRef = useRef(placeBlock);
  placeRef.current = placeBlock;

  /** The selected block as a clip (its layout size, its words for the system clipboard). */
  const clipOf = useCallback(
    (s: EditSel): BlockClip => ({
      node: s.nodeId,
      at: s.el.at,
      tag: s.el.tag,
      sha: s.sha,
      project,
      w: s.el.ow ?? null,
      h: s.el.oh ?? null,
      label: s.el.label,
      pic: s.el.pic ?? null,
      text: `${s.el.label}${s.el.words ? ` "${s.el.words}"` : ""} · a block copied on the freym board (${newKey()})`,
    }),
    [project],
  );
  // The pointer, for ⌘V (the copy goes under it).
  const pointer = useRef<{ x: number; y: number } | null>(null);
  useEffect(() => {
    const move = (e: PointerEvent) => {
      if (e.pointerType !== "touch") pointer.current = { x: e.clientX, y: e.clientY };
    };
    window.addEventListener("pointermove", move, { capture: true, passive: true });
    return () => window.removeEventListener("pointermove", move, { capture: true });
  }, []);
  const pasteHere = useCallback(
    (c: BlockClip) => {
      const p = pointer.current;
      const f = p ? rf.screenToFlowPosition(p) : null;
      const n = f ? pageAt(f.x, f.y) : null;
      if (!f || !n) return say("Point at a page, then ⌘V: the copy goes under the pointer.");
      if (!frameLive(n.id)) {
        pendingPaste.current = { clip: c, nodeId: n.id, x: f.x - n.r.x, y: f.y - n.r.y };
        return onWake(n.id, true);
      }
      void placeBlock(c, n.id, f.x - n.r.x, f.y - n.r.y, null);
    },
    [rf, pageAt, say, onWake, placeBlock],
  );
  // ⌘C on a selected block, ⌘V of a copied block: before the canvas's own copy and paste of nodes.
  useEffect(() => {
    const inField = (e: Event) =>
      e.composedPath().some((t) => t instanceof Element && t.matches("input, textarea, select, [contenteditable]:not([contenteditable='false'])"));
    let copied = false;
    const onCopy = (e: ClipboardEvent) => {
      copied = true;
      const s = selRef.current;
      if (!s || typingNow() || inField(e) || window.getSelection()?.toString()) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const c = clipOf(s);
      e.clipboardData?.setData("text/plain", c.text);
      e.clipboardData?.setData(BLOCK_CLIP, JSON.stringify(c));
      setBlockClip(c);
      say(`Copied ${c.label} · ⌘V over a page puts it under the pointer`);
    };
    const onKey = (e: KeyboardEvent) => {
      // Ctrl+V on a Mac: the browser sends no paste event for it (only ⌘V), so the key pastes this tab's clip.
      if (MAC && e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && keyLetter(e) === "v" && !inField(e) && !typingNow()) {
        const c = lastBlockClip();
        if (!c || c.project !== project) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        return pasteHere(c);
      }
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || keyLetter(e) !== "c" || inField(e)) return;
      copied = false;
      setTimeout(() => {
        const s = selRef.current;
        if (copied || !s || typingNow() || window.getSelection()?.toString()) return;
        const c = clipOf(s);
        setBlockClip(c);
        void navigator.clipboard?.writeText(c.text).catch(() => {});
        say(`Copied ${c.label} · ⌘V over a page puts it under the pointer`);
      }, 0);
    };
    const onPaste = (e: ClipboardEvent) => {
      if (typingNow() || inField(e)) return;
      const mem = lastBlockClip();
      let c: BlockClip | null = null;
      const raw = e.clipboardData?.getData(BLOCK_CLIP);
      if (raw) {
        try {
          c = JSON.parse(raw) as BlockClip;
        } catch {
          c = null;
        }
      }
      const text = e.clipboardData?.getData("text/plain");
      if (mem && (c ? c.text === mem.text : text === mem.text)) c = mem;
      if (!c || c.project !== project || typeof c.node !== "string" || typeof c.at !== "number") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      pasteHere(c);
    };
    window.addEventListener("copy", onCopy, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("paste", onPaste, true);
    return () => {
      window.removeEventListener("copy", onCopy, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("paste", onPaste, true);
    };
  }, [clipOf, pasteHere, project, say]);

  // ---- a page that wakes up (a picture became live) or reloads (an agent wrote its file, or location.reload) ----
  const pending = useRef<{ nodeId: string; x: number; y: number } | null>(null);
  const lastScroll = useRef<{ nodeId: string; x: number; y: number } | null>(null);

  const handleReload = useCallback(
    (nodeId: string, fid: string) => {
      const s = selRef.current;
      if (!s || s.nodeId !== nodeId) return;
      if (selFid.current && selFid.current === fid) return;
      selFid.current = fid;
      selWin.current = frameOf(nodeId)?.contentWindow ?? null;
      const was = lastScroll.current;
      if (was && was.nodeId === s.nodeId && (was.x || was.y)) frameScrollTo(s.nodeId, was.x, was.y, true);
      void editSelect(s.nodeId, null, s.el.sel).then((h) => select(s.nodeId, h));
    },
    [select],
  );
  useEffect(() => onFrameReady(handleReload), [handleReload]);

  useEffect(
    () =>
      onFrameChange(() => {
        lostTyping();
        const p = pending.current;
        if (p && frameLive(p.nodeId)) {
          pending.current = null;
          void editHit(p.nodeId, p.x, p.y).then((h) => select(p.nodeId, h));
        }
        const pp = pendingPaste.current;
        if (pp && frameLive(pp.nodeId)) {
          pendingPaste.current = null;
          void placeRef.current?.(pp.clip, pp.nodeId, pp.x, pp.y, pp.grab ?? null);
        }
        const s = selRef.current;
        if (s && frameLive(s.nodeId)) {
          const w = frameOf(s.nodeId)?.contentWindow ?? null;
          const fid = frameFid(s.nodeId);
          if ((w && w !== selWin.current) || (fid && selFid.current && fid !== selFid.current)) {
            selWin.current = w;
            selFid.current = fid;
            const was = lastScroll.current;
            if (was && was.nodeId === s.nodeId && (was.x || was.y)) frameScrollTo(s.nodeId, was.x, was.y, true);
            void editSelect(s.nodeId, null, s.el.sel).then((h) => select(s.nodeId, h));
          } else if (w) {
            const sc = frameScroll(s.nodeId) ?? { x: 0, y: 0 };
            lastScroll.current = { nodeId: s.nodeId, ...sc };
          }
        }
      }),
    [select],
  );

  // ---- the pointer ----
  const press = useRef<Press | null>(null);
  const hoverSeq = useRef(0);
  const hoverQueued = useRef(0);
  const lastPoint = useRef({ x: 0, y: 0 });

  const hoverAt = useCallback(
    async (cx: number, cy: number) => {
      const seq = ++hoverSeq.current;
      const f = rf.screenToFlowPosition({ x: cx, y: cy });
      const n = pageAt(f.x, f.y);
      if (!n || !frameLive(n.id)) return setHover(null);
      const h = await editHit(n.id, f.x - n.r.x, f.y - n.r.y);
      if (seq !== hoverSeq.current) return;
      setHover(h?.el ? { nodeId: n.id, box: h.el.box, at: h.el.at, label: h.el.label } : null);
    },
    [rf, pageAt],
  );

  /** The selected block's box now (view px): the frame's last report, else what it said at the pick. */
  const selBox = (s: EditSel | null): Box | null => (s ? (frameBoxes(s.nodeId)?.sel ?? s.el.box) : null);
  const inSel = (cx: number, cy: number) => {
    const s = selRef.current;
    const b = selBox(s);
    const r = s ? rectOf(s.nodeId) : null;
    if (!s || !b || !r) return false;
    const f = rf.screenToFlowPosition({ x: cx, y: cy });
    // Also ensure the point lies inside the visible node bounds (not scrolled off-frame).
    if (f.x < r.x || f.x > r.x + r.w || f.y < r.y || f.y > r.y + r.h) return false;
    return f.x >= r.x + b.x && f.x <= r.x + b.x + b.w && f.y >= r.y + b.y && f.y <= r.y + b.y + b.h;
  };

  const startMove = (x: number, y: number, fromInSel: boolean): Press => {
    const s = selRef.current;
    const b = selBox(s);
    const r = s ? rectOf(s.nodeId) : null;
    const f = rf.screenToFlowPosition({ x, y });
    const grab = b && r ? { x: f.x - r.x - b.x, y: f.y - r.y - b.y } : { x: 0, y: 0 };
    const t0 = readTranslate(s?.el.cs.translate, s?.el.ow ?? b?.w, s?.el.oh ?? b?.h);
    return { kind: "move", x, y, moved: false, fromInSel, t0, grab };
  };

  // ---- carry: a block dragged onto another page; over another page a copy shows where it would go ----
  const [ghost, setGhost] = useState<{ x: number; y: number; w: number; h: number; pic: string | null } | null>(null);
  const [target, setTarget] = useState<{ nodeId: string; box: Box } | null>(null);
  const endCarry = (c: Carry | undefined) => {
    if (c?.over) editTrialEnd(c.over, c.key);
    if (c) {
      c.over = null;
      c.next = null;
      c.trial = null;
    }
    setGhost(null);
    setTarget(null);
  };
  /** The copy's HTML for a page (asked once per page and drag). */
  const htmlFor = (c: Carry, nodeId: string): Promise<string | null> => {
    const h = c.html.get(nodeId);
    if (typeof h === "string") return Promise.resolve(h);
    if (h) return h;
    const p = editClip(fromOf(c.clip), nodeId).then((k) => {
      if (!k.ok) {
        say(k.status === 409 ? `Cannot copy: ${k.error}.` : `This block cannot be copied: ${k.error}.`);
        return null;
      }
      c.html.set(nodeId, k.html);
      return k.html;
    });
    c.html.set(nodeId, p);
    return p;
  };
  /** The preview in the page under the pointer: one at a time, the newest point wins. */
  const preview = async (c: Carry, nodeId: string, x: number, y: number) => {
    if (c.busy) return void (c.next = { x, y });
    c.busy = true;
    try {
      const html = await htmlFor(c, nodeId);
      if (html == null || c.over !== nodeId) return;
      const t = await editTrial(nodeId, c.key, html, x, y, c.grab, { w: c.clip.w, h: c.clip.h });
      if (c.over !== nodeId) return;
      c.trial = t && !("error" in t) ? t : null;
      setTarget(c.trial ? { nodeId, box: c.trial.box } : null);
      if (c.trial) setGhost(null);
    } finally {
      c.busy = false;
      const n = c.next;
      c.next = null;
      if (n && c.over === nodeId) void preview(c, nodeId, n.x, n.y);
    }
  };
  /**
   * Cross-page drag-and-drop: only enters carry mode when the pointer enters ANOTHER HTML page
   * (so dragging a block near or slightly past the edge of its own page never cancels your move).
   * Once carrying, dragging onto empty canvas shows the ghost (release cancels), and dragging back
   * onto the source page seamlessly resumes moving.
   */
  const carryTo = (p: Extract<Press, { kind: "move" }>, cx: number, cy: number): boolean => {
    const s = selRef.current;
    const src = s ? rectOf(s.nodeId) : null;
    if (!s || !src) return false;
    const f = rf.screenToFlowPosition({ x: cx, y: cy });
    const inSrc = f.x >= src.x && f.x <= src.x + src.w && f.y >= src.y && f.y <= src.y + src.h;
    const n = inSrc ? null : pageAt(f.x, f.y);
    const over = n && n.id !== s.nodeId ? n.id : null;
    let c = p.carry;
    if (inSrc) {
      if (c) {
        endCarry(c);
        p.carry = undefined;
      }
      return false;
    }
    // Not over another page and not already carrying: keep moving normally (bleed / edge drags stay smooth).
    if (!c && !over) return false;
    if (!c) {
      if (s.el.at == null) return false;
      if (p.moved) editCancel(s.nodeId, s.el.at);
      setGuides(null);
      p.css = undefined;
      p.moved = true;
      c = p.carry = { clip: clipOf(s), grab: p.grab, over: null, key: newKey(), trial: null, html: new Map(), busy: false, next: null, woken: new Set() };
    }
    if (over !== c.over) {
      if (c.over) editTrialEnd(c.over, c.key);
      c.over = over;
      c.key = newKey();
      c.trial = null;
      c.next = null;
      setTarget(null);
    }
    const z = rf.getViewport().zoom;
    const showGhost = () =>
      setGhost({ x: cx - c.grab.x * z, y: cy - c.grab.y * z, w: (c.clip.w ?? s.el.box.w) * z, h: (c.clip.h ?? s.el.box.h) * z, pic: c.clip.pic });
    if (!over || !n) {
      showGhost();
      return true;
    }
    if (!frameLive(over)) {
      if (!c.woken.has(over)) {
        c.woken.add(over);
        onWake(over, true);
      }
      showGhost();
      return true;
    }
    if (!c.trial) showGhost();
    void preview(c, over, f.x - n.r.x, f.y - n.r.y);
    return true;
  };

  const down = (e: ReactPointerEvent<HTMLDivElement>) => {
    const isMiddlePan = e.button === 1;
    const isSpacePan = e.button === 0 && spaceRef.current;
    if (e.button !== 0 && !isMiddlePan) return;
    setKidsOpen(false);
    cancelPendingTyping();
    flushNudge();
    if (typingNow()) endTyping(true);
    layer.current?.focus({ preventScroll: true });
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* synthetic event */
    }
    const v = rf.getViewport();
    if (isMiddlePan || isSpacePan) {
      e.preventDefault();
      press.current = { kind: "pan", x: e.clientX, y: e.clientY, vx: v.x, vy: v.y, moved: false, exitOnClick: false };
      if (layer.current) layer.current.style.cursor = "grabbing";
      return;
    }
    const s = selRef.current;
    const handle = (e.target as HTMLElement).dataset?.h as Handle | undefined;
    if (handle && s) {
      const box0 = selBox(s)!;
      const w0 = parseFloat(s.el.cs.width);
      const h0 = parseFloat(s.el.cs.height);
      const t0 = readTranslate(s.el.cs.translate, s.el.ow ?? box0.w, s.el.oh ?? box0.h);
      const pin: ResizePin = {
        x: handle.includes("w") ? ["r", box0.x + box0.w] : handle.includes("e") ? ["l", box0.x] : undefined,
        y: handle.includes("n") ? ["b", box0.y + box0.h] : handle.includes("s") ? ["t", box0.y] : undefined,
        tx: t0.x,
        ty: t0.y,
        hadInline: hasInlineProp(s.el.style, "translate"),
      };
      press.current = {
        kind: "size",
        x: e.clientX,
        y: e.clientY,
        moved: false,
        h: handle,
        box0,
        extraW: Number.isFinite(w0) ? box0.w - w0 : 0,
        extraH: Number.isFinite(h0) ? box0.h - h0 : 0,
        maxW: parseFloat(s.el.cs["max-width"]),
        maxH: parseFloat(s.el.cs["max-height"]),
        minW: parseFloat(s.el.cs["min-width"]),
        minH: parseFloat(s.el.cs["min-height"]),
        hadInlineMaxW: hasInlineProp(s.el.style, "max-width"),
        hadInlineMaxH: hasInlineProp(s.el.style, "max-height"),
        hadInlineMinW: hasInlineProp(s.el.style, "min-width"),
        hadInlineMinH: hasInlineProp(s.el.style, "min-height"),
        clearedMaxW: false,
        clearedMaxH: false,
        clearedMinW: false,
        clearedMinH: false,
        pin,
      };
      return;
    }
    const pierce = e.metaKey || e.ctrlKey;
    // A press inside the selected block prepares to move immediately on drag; if released without
    // dragging, pointerup drills down to the child under the pointer (unless ⌘-click pierces below).
    if (s && !pierce && inSel(e.clientX, e.clientY)) {
      press.current = startMove(e.clientX, e.clientY, true);
      return;
    }
    const f = rf.screenToFlowPosition({ x: e.clientX, y: e.clientY });
    const n = pageAt(f.x, f.y);
    if (!n) {
      setSel(null);
      press.current = { kind: "pan", x: e.clientX, y: e.clientY, vx: v.x, vy: v.y, moved: false, exitOnClick: true };
      return;
    }
    if (!frameLive(n.id)) {
      pending.current = { nodeId: n.id, x: f.x - n.r.x, y: f.y - n.r.y };
      onWake(n.id);
      press.current = null;
      return;
    }
    const wait: Press = { kind: "wait", x: e.clientX, y: e.clientY, lx: e.clientX, ly: e.clientY, up: false, shift: e.shiftKey };
    press.current = wait;
    const below = pierce && s && s.nodeId === n.id ? s.el.at : undefined;
    void editHit(n.id, f.x - n.r.x, f.y - n.r.y, below).then((h) => {
      if (press.current !== wait) return;
      select(n.id, h);
      if (!h?.el) {
        press.current = wait.up ? null : { kind: "pan", x: wait.x, y: wait.y, vx: v.x, vy: v.y, moved: false, exitOnClick: false };
        return;
      }
      if (wait.up) return void (press.current = null);
      const m = startMove(wait.x, wait.y, false);
      press.current = m;
      dragTo(m, wait.lx, wait.ly, wait.shift);
    });
  };

  /** A move or resize to the pointer at cx, cy: a preview on the live page only. */
  const dragTo = (p: Press, cx: number, cy: number, shift: boolean, free = false) => {
    const s = selRef.current;
    if (!s || (p.kind !== "move" && p.kind !== "size")) return;
    const z = rf.getViewport().zoom;
    let dx = (cx - p.x) / z;
    let dy = (cy - p.y) / z;
    if (!p.moved && Math.hypot(cx - p.x, cy - p.y) < 3) return;
    p.moved = true;
    if (p.kind === "move") {
      if (shift) Math.abs(dx) >= Math.abs(dy) ? (dy = 0) : (dx = 0);
      if (!p.box0) {
        const b = frameBoxes(s.nodeId);
        p.box0 = b?.sel ?? s.el.box;
        p.tx = [];
        p.ty = [];
        for (const t of [b?.parent ?? s.el.parent?.box, ...(b?.sibs ?? [])]) {
          if (!t) continue;
          p.tx.push(t.x, t.x + t.w / 2, t.x + t.w);
          p.ty.push(t.y, t.y + t.h / 2, t.y + t.h);
        }
      }
      const snap = (start: number, size: number, d: number, targets: number[]) => {
        let best: { d: number; at: number } | null = null;
        for (const c of [start + d, start + d + size / 2, start + d + size])
          for (const t of targets) if (Math.abs(t - c) <= 5 / z && (!best || Math.abs(t - c) < Math.abs(best.d))) best = { d: t - c, at: t };
        return best;
      };
      const sx = free || (shift && dx === 0) ? null : snap(p.box0.x, p.box0.w, dx, p.tx ?? []);
      const sy = free || (shift && dy === 0) ? null : snap(p.box0.y, p.box0.h, dy, p.ty ?? []);
      if (sx) dx += sx.d;
      if (sy) dy += sy.d;
      setGuides(sx || sy ? { nodeId: s.nodeId, x: sx?.at ?? null, y: sy?.at ?? null } : null);
      p.css = { translate: translateValue(p.t0.x + dx, p.t0.y + dy) };
      editPreview(s.nodeId, s.el.at, p.css);
    } else {
      const { h, box0 } = p;
      let w = box0.w;
      let hh = box0.h;
      if (h.includes("e")) w = box0.w + dx;
      if (h.includes("w")) w = box0.w - dx;
      if (h.includes("s")) hh = box0.h + dy;
      if (h.includes("n")) hh = box0.h - dy;
      if (shift && h.length === 2 && box0.w > 0 && box0.h > 0) {
        const ratio = box0.w / box0.h;
        if (Math.abs(w - box0.w) / box0.w >= Math.abs(hh - box0.h) / box0.h) hh = w / ratio;
        else w = hh * ratio;
      }
      w = Math.max(1, w);
      hh = Math.max(1, hh);
      const css: Record<string, string | null> = {};
      if (h.includes("e") || h.includes("w")) {
        const tw = Math.max(0, w - p.extraW);
        css.width = px(tw);
        if (Number.isFinite(p.maxW) && tw > p.maxW) {
          css["max-width"] = "none";
          p.clearedMaxW = true;
        } else if (p.clearedMaxW) {
          css["max-width"] = null;
          p.clearedMaxW = false;
        }
        if (Number.isFinite(p.minW) && p.minW > 0 && tw < p.minW) {
          css["min-width"] = "0px";
          p.clearedMinW = true;
        } else if (p.clearedMinW) {
          css["min-width"] = null;
          p.clearedMinW = false;
        }
      }
      if (h.includes("n") || h.includes("s")) {
        const th = Math.max(0, hh - p.extraH);
        css.height = px(th);
        if (Number.isFinite(p.maxH) && th > p.maxH) {
          css["max-height"] = "none";
          p.clearedMaxH = true;
        } else if (p.clearedMaxH) {
          css["max-height"] = null;
          p.clearedMaxH = false;
        }
        if (Number.isFinite(p.minH) && p.minH > 0 && th < p.minH) {
          css["min-height"] = "0px";
          p.clearedMinH = true;
        } else if (p.clearedMinH) {
          css["min-height"] = null;
          p.clearedMinH = false;
        }
      }
      p.css = css;
      editPreview(s.nodeId, s.el.at, css, p.pin);
    }
  };

  const move = (e: ReactPointerEvent<HTMLDivElement>) => {
    lastPoint.current = { x: e.clientX, y: e.clientY };
    const p = press.current;
    if (!p) {
      if (layer.current) layer.current.style.cursor = spaceRef.current ? "grab" : inSel(e.clientX, e.clientY) ? "move" : "";
      if (spaceRef.current) return;
      hoverQueued.current ||= requestAnimationFrame(() => {
        hoverQueued.current = 0;
        void hoverAt(lastPoint.current.x, lastPoint.current.y);
      });
      return;
    }
    if (p.kind === "wait") {
      p.lx = e.clientX;
      p.ly = e.clientY;
      p.shift = e.shiftKey;
      return;
    }
    if (p.kind === "pan") {
      const dx = e.clientX - p.x;
      const dy = e.clientY - p.y;
      if (!p.moved && Math.hypot(dx, dy) < 5) return;
      p.moved = true;
      void rf.setViewport({ x: p.vx + dx, y: p.vy + dy, zoom: rf.getViewport().zoom });
      return;
    }
    setHover(null);
    if (p.kind === "move" && carryTo(p, e.clientX, e.clientY)) return;
    dragTo(p, e.clientX, e.clientY, e.shiftKey, e.metaKey);
  };

  /** A carried block let go: over another page its copy goes there; elsewhere nothing changes. */
  const drop = (c: Carry, cx: number, cy: number) => {
    setGhost(null);
    setTarget(null);
    const over = c.over;
    c.over = null;
    c.next = null;
    if (!over) return say("Drop it on another page to put a copy there.");
    const r = rectOf(over);
    if (!r) return;
    const f = rf.screenToFlowPosition({ x: cx, y: cy });
    if (!frameLive(over)) {
      pendingPaste.current = { clip: c.clip, nodeId: over, x: f.x - r.x, y: f.y - r.y, grab: c.grab };
      return onWake(over, true);
    }
    const h = c.html.get(over);
    const go = (html?: string) => void placeBlock(c.clip, over, f.x - r.x, f.y - r.y, c.grab, c.key, html);
    if (typeof h === "string") go(h);
    else if (h) void h.then((html) => (html == null ? editTrialEnd(over, c.key) : go(html)));
    else go();
  };

  const up = (e: ReactPointerEvent<HTMLDivElement>) => {
    const p = press.current;
    if (p?.kind === "wait") return void (p.up = true);
    press.current = null;
    setGuides(null);
    if (layer.current) layer.current.style.cursor = spaceRef.current ? "grab" : "";
    if (p?.kind === "pan" && !p.moved && p.exitOnClick) {
      flushNudge();
      endTyping(true);
      onDone();
      return;
    }
    const s = selRef.current;
    if (p?.kind === "move" && p.carry) return drop(p.carry, e.clientX, e.clientY);
    // Plain click (no drag) inside a selected container: drill down to the child under the pointer.
    if (p?.kind === "move" && !p.moved && p.fromInSel && s) {
      const r = rectOf(s.nodeId);
      if (r && frameLive(s.nodeId)) {
        const f = rf.screenToFlowPosition({ x: e.clientX, y: e.clientY });
        void editHit(s.nodeId, f.x - r.x, f.y - r.y).then((h) => {
          if (h?.el && h.el.at !== s.el.at) select(s.nodeId, h);
        });
      }
      return;
    }
    if (p?.kind === "move" && p.moved && p.css && s) {
      void commit(s.nodeId, s.el, p.css);
      return;
    }
    if (p?.kind === "size" && p.moved && p.css && s) {
      const nodeId = s.nodeId;
      const el = { at: s.el.at, tag: s.el.tag };
      const css: Record<string, string | null> = {};
      for (const [k, v] of Object.entries(p.css)) {
        // Only write null removals if that property was originally set inline.
        if (v === null) {
          if (
            (k === "max-width" && p.hadInlineMaxW) ||
            (k === "max-height" && p.hadInlineMaxH) ||
            (k === "min-width" && p.hadInlineMinW) ||
            (k === "min-height" && p.hadInlineMinH)
          ) {
            css[k] = null;
          }
        } else {
          css[k] = v;
        }
      }
      const pin = p.pin;
      void editPreviewResolve(nodeId, el.at, p.css, pin).then((tr) => {
        if (tr !== undefined) {
          if (tr !== null) css.translate = tr;
          else if (pin.hadInline) css.translate = null;
        }
        void commit(nodeId, el, css);
      });
    }
  };
  const cancel = () => {
    const p = press.current;
    press.current = null;
    setGuides(null);
    const s = selRef.current;
    if (p?.kind === "move" && p.carry) return endCarry(p.carry);
    if (p && (p.kind === "move" || p.kind === "size") && p.moved && s) editCancel(s.nodeId, s.el.at);
  };

  // Double-click: type in the block under the pointer (drills into a child text block even if a parent is selected).
  const onDblClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (typingNow()) return;
    const s = selRef.current;
    const f = rf.screenToFlowPosition({ x: e.clientX, y: e.clientY });
    const n = pageAt(f.x, f.y);
    if (!n || !frameLive(n.id)) return;
    if (s && s.nodeId === n.id && inSel(e.clientX, e.clientY) && s.el.text) {
      void startText(e.clientX, e.clientY, false, s);
      return;
    }
    void editHit(n.id, f.x - n.r.x, f.y - n.r.y).then((h) => {
      if (!h?.el) return;
      select(n.id, h);
      const picked: EditSel = { nodeId: n.id, sha: h.sha, el: h.el };
      if (h.el.text) void startText(e.clientX, e.clientY, false, picked);
      else say("No words in this block: double-click a title or a line of text.");
    });
  };

  // Wheel: over a live page it scrolls that page while it can go further; else pans the canvas.
  useEffect(() => {
    const el = layer.current;
    if (!el) return;
    let gesture: { page: string | null; at: number } | null = null;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      setHover(null);
      const v = rf.getViewport();
      const now = performance.now();
      if (!gesture || now - gesture.at > 160) {
        const f = rf.screenToFlowPosition({ x: e.clientX, y: e.clientY });
        const n = pageAt(f.x, f.y);
        gesture = { page: n && frameLive(n.id) && frameCanScroll(n.id, e.deltaX, e.deltaY) ? n.id : null, at: now };
      }
      gesture.at = now;
      if (gesture.page) return frameScrollBy(gesture.page, e.deltaX / v.zoom, e.deltaY / v.zoom);
      wheelPan(rf, e);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [rf, pageAt]);

  // ---- keys (before the canvas's own: Delete and the arrows never touch the node here) ----
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (t?.closest?.("input, textarea, select, [contenteditable]:not([contenteditable='false'])")) return;
      if (t?.closest?.(".bd-ag")) return; // a control of the agent's sidebar has its own keys
      const stop = () => {
        e.preventDefault();
        e.stopImmediatePropagation();
      };
      const s = selRef.current;
      const p = press.current;
      if (e.key === "Escape") {
        if (p?.kind === "move" && p.carry) {
          press.current = null;
          stop();
          return endCarry(p.carry);
        }
        if (kidsOpen) {
          stop();
          return setKidsOpen(false);
        }
        if (s) return stop(), setSel(null);
        stop();
        return onDone();
      }
      if ((e.metaKey || e.ctrlKey) && keyLetter(e) === "z") return stop(), step(e.shiftKey ? "redo" : "undo");
      if (e.key === "Backspace" || e.key === "Delete") {
        stop();
        if (s && !e.repeat && !e.metaKey && !e.ctrlKey && !e.altKey && !typingNow() && !p) {
          removeBlock(s.nodeId, { at: s.el.at, tag: s.el.tag, label: s.el.label });
        }
        return;
      }
      const arrow = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      if (arrow) {
        stop();
        if (!s) return;
        const k = e.shiftKey ? 10 : 1;
        let n = nudge.current;
        if (!n || n.nodeId !== s.nodeId || n.el.at !== s.el.at) {
          flushNudge();
          n = nudge.current = {
            nodeId: s.nodeId,
            el: { at: s.el.at, tag: s.el.tag },
            t: readTranslate(s.el.cs.translate, s.el.ow ?? s.el.box.w, s.el.oh ?? s.el.box.h),
          };
        }
        n.t = { x: n.t.x + arrow[0] * k, y: n.t.y + arrow[1] * k };
        editPreview(s.nodeId, s.el.at, { translate: translateValue(n.t.x, n.t.y) });
        clearTimeout(n.timer);
        const done = n;
        n.timer = setTimeout(() => {
          if (nudge.current === done) nudge.current = null;
          void commit(done.nodeId, done.el, { translate: translateValue(done.t.x, done.t.y) });
        }, 400);
        return;
      }
      if (e.key === "Tab" && s && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const to = e.shiftKey ? s.el.prev : s.el.next;
        stop();
        if (to != null) void reselect(s.nodeId, to);
        return;
      }
      if (e.key === "Enter" && s && !t?.closest?.(".bd-edit-bar")) {
        stop();
        const to = e.shiftKey ? s.el.chain[s.el.chain.length - 2]?.at : s.el.child;
        if (to != null) void reselect(s.nodeId, to);
        else if (!e.shiftKey && s.el.text) void startText(0, 0, true);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [setSel, step, commit, removeBlock, flushNudge, reselect, startText, kidsOpen, onDone]);

  // ---- drawing: screen px from board px, clipped to the page node's visible frame ----
  const nodeScreen = (nodeId: string) => {
    const r = rectOf(nodeId);
    if (!r) return null;
    return { left: r.x * zoom + tx, top: r.y * zoom + ty, right: (r.x + r.w) * zoom + tx, bottom: (r.y + r.h) * zoom + ty };
  };
  const toScreen = (nodeId: string, b: Box, clip = true): ScreenBox | null => {
    const r = rectOf(nodeId);
    if (!r) return null;
    const raw = { left: (r.x + b.x) * zoom + tx, top: (r.y + b.y) * zoom + ty, width: b.w * zoom, height: b.h * zoom };
    if (!clip) return raw;
    const ns = nodeScreen(nodeId)!;
    const l = Math.max(raw.left, ns.left);
    const t = Math.max(raw.top, ns.top);
    const ri = Math.min(raw.left + raw.width, ns.right);
    const bo = Math.min(raw.top + raw.height, ns.bottom);
    if (ri <= l || bo <= t) return null;
    return { left: l, top: t, width: ri - l, height: bo - t };
  };

  const sb = sel && frameLive(sel.nodeId) ? selBox(sel) : null;
  const selRect = sel && sb ? toScreen(sel.nodeId, sb) : null;

  // Hover outline: breadcrumb/child hover (from frameBoxes) takes priority over pointer hover.
  const crumbBox = sel && crumbHover != null ? frameBoxes(sel.nodeId)?.hover ?? null : null;
  const crumbLabel = sel && crumbHover != null ? frameBoxes(sel.nodeId)?.hoverLabel ?? null : null;
  const hoverOverlay =
    sel && crumbBox && crumbHover !== sel.el.at
      ? { rect: toScreen(sel.nodeId, crumbBox), label: crumbLabel }
      : hover && !(sel && hover.nodeId === sel.nodeId && hover.at === sel.el.at)
        ? { rect: toScreen(hover.nodeId, hover.box), label: hover.label }
        : null;

  // Snap guide lines across the page node.
  const gr = guides ? rectOf(guides.nodeId) : null;
  const guideLines =
    guides && gr
      ? [
          ...(guides.x != null ? [{ left: (gr.x + guides.x) * zoom + tx, top: gr.y * zoom + ty, width: 1, height: gr.h * zoom }] : []),
          ...(guides.y != null ? [{ left: gr.x * zoom + tx, top: (gr.y + guides.y) * zoom + ty, width: gr.w * zoom, height: 1 }] : []),
        ]
      : [];

  // Alt: gaps from the selected block to its parent's edges, in page px.
  const par = sel && sb && alt && !press.current ? (frameBoxes(sel.nodeId)?.parent ?? null) : null;
  const gaps: { box: Box; n: number; across: boolean }[] = [];
  if (sel && sb && par) {
    const my = sb.y + sb.h / 2;
    const mx = sb.x + sb.w / 2;
    const add = (box: Box, n: number, across: boolean) => n >= 0.5 && gaps.push({ box, n, across });
    add({ x: par.x, y: my, w: sb.x - par.x, h: 0 }, sb.x - par.x, true);
    add({ x: sb.x + sb.w, y: my, w: par.x + par.w - sb.x - sb.w, h: 0 }, par.x + par.w - sb.x - sb.w, true);
    add({ x: mx, y: par.y, w: 0, h: sb.y - par.y }, sb.y - par.y, false);
    add({ x: mx, y: sb.y + sb.h, w: 0, h: par.y + par.h - sb.y - sb.h }, par.y + par.h - sb.y - sb.h, false);
  }
  const parRect = sel && par ? toScreen(sel.nodeId, par) : null;

  // Typing: a hole in the layer over the clipped visible block, so the page takes clicks/keys there.
  const typingRect = sel && typingNode === sel.nodeId ? selRect : null;
  const hole = typingRect
    ? (() => {
        const l = typingRect.left - 2;
        const t = typingRect.top - 2;
        const r = typingRect.left + typingRect.width + 2;
        const b = typingRect.top + typingRect.height + 2;
        return `polygon(evenodd, 0 0, 100% 0, 100% 100%, 0 100%, 0 0, ${l}px ${t}px, ${l}px ${b}px, ${r}px ${b}px, ${r}px ${t}px, ${l}px ${t}px)`;
      })()
    : undefined;

  // Adaptive resize handles so tiny/zoomed-out elements stay easy to grab and drag in the middle.
  const visibleHandles = (r: ScreenBox): Handle[] => {
    if (r.width < 14 || r.height < 14) return ["se"];
    const out: Handle[] = ["nw", "ne", "se", "sw"];
    if (r.width >= 32) out.push("n", "s");
    if (r.height >= 32) out.push("e", "w");
    return out;
  };

  const crumbs = sel?.el.chain ?? [];
  const kids = sel?.el.kids ?? [];

  return (
    <>
      <div
        ref={layer}
        tabIndex={-1}
        className="bd-draw edit"
        style={{ ...(hole ? { clipPath: hole } : {}), ...(spaceHeld ? { cursor: "grab" } : {}) }}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={cancel}
        onPointerLeave={() => setHover(null)}
        onDoubleClick={onDblClick}
      >
        {hoverOverlay?.rect && (
          <div className="bd-edit-hover" style={hoverOverlay.rect}>
            {hoverOverlay.label && <span className="bd-edit-tag">{hoverOverlay.label}</span>}
          </div>
        )}
        {guideLines.map((g, i) => (
          <div key={i} className="bd-edit-guide" style={g} />
        ))}
        {parRect && <div className="bd-edit-parent" style={parRect} />}
        {target &&
          (() => {
            const r = toScreen(target.nodeId, target.box);
            return r && <div className="bd-edit-parent into" style={r} />;
          })()}
        {ghost && (
          <div className="bd-edit-ghost" style={{ left: ghost.x, top: ghost.y, width: ghost.w, height: ghost.h }}>
            {ghost.pic && <img src={ghost.pic} alt="" draggable={false} />}
          </div>
        )}
        {sel &&
          selRect &&
          gaps.map((g, i) => {
            const r = toScreen(sel.nodeId, g.box, false);
            return (
              r && (
                <div key={i} className={`bd-edit-gap${g.across ? " across" : ""}`} style={r}>
                  <span>{Math.round(g.n)}</span>
                </div>
              )
            );
          })}
        {selRect && sb && !typingRect && (
          <div className="bd-edit-sel" style={selRect}>
            {visibleHandles(selRect).map((h) => (
              <div key={h} data-h={h} className={`bd-edit-h ${h}`} />
            ))}
            <div className="bd-edit-size">
              {Math.round(sb.w)} × {Math.round(sb.h)}
            </div>
          </div>
        )}
      </div>

      {/* Outside the layer: the typing hole would cut it away. */}
      {typingRect && <div className="bd-edit-sel typing" style={typingRect} />}

      {/* Top Edit bar: full DOM breadcrumbs, child picker, Undo and Done. */}
      <div className="bd-edit-top" onPointerDown={(e) => e.stopPropagation()}>
        <div className="bd-edit-bar bd-panel">
          {typingRect ? (
            <span className="bd-edit-msg">Typing · Enter or Esc to finish</span>
          ) : sel ? (
            <>
              <div className="bd-edit-crumbs" ref={crumbsRef} onMouseLeave={() => setCrumbHover(null)}>
                {crumbs.map((c, i) => (
                  <span key={c.at} className="bd-edit-crumb-slot">
                    {i > 0 && <span className="bd-edit-sep" aria-hidden>›</span>}
                    <button
                      type="button"
                      className={`bd-edit-crumb${c.at === sel.el.at ? " on" : ""}`}
                      title="Select this block (Shift+Enter: parent · Enter: child · Tab: sibling)"
                      onMouseEnter={() => setCrumbHover(c.at)}
                      onClick={() => {
                        void reselect(sel.nodeId, c.at);
                        layer.current?.focus({ preventScroll: true });
                      }}
                    >
                      {c.label}
                    </button>
                  </span>
                ))}
              </div>
              {kids.length > 0 && (
                <div className="bd-edit-kids-wrap">
                  <button
                    type="button"
                    className={`bd-edit-icon${kidsOpen ? " on" : ""}`}
                    title={`Select a child inside ${sel.el.label} (Enter)`}
                    aria-expanded={kidsOpen}
                    onClick={() => setKidsOpen((o) => !o)}
                  >
                    <ChevronRight size={12} variant="outline" animate="none" />
                  </button>
                  {kidsOpen && (
                    <div className="bd-edit-kids bd-panel" onMouseLeave={() => setCrumbHover(null)}>
                      {kids.map((k) => (
                        <button
                          key={k.at}
                          type="button"
                          className="bd-edit-kid"
                          onMouseEnter={() => setCrumbHover(k.at)}
                          onClick={() => {
                            setKidsOpen(false);
                            void reselect(sel.nodeId, k.at);
                            layer.current?.focus({ preventScroll: true });
                          }}
                        >
                          {k.label}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </>
          ) : (
            <span className="bd-edit-msg">Click a block to move, resize, or double-click text</span>
          )}
          <span className="bd-edit-div" aria-hidden />
          <button
            type="button"
            className="bd-edit-icon"
            title="Undo last edit (⌘Z)"
            onClick={() => step("undo")}
          >
            <ArrowUndo size={14} variant="outline" animate="none" />
          </button>
          <button
            type="button"
            className="bd-edit-done"
            title="Leave Edit mode (Esc)"
            onClick={() => {
              flushNudge();
              endTyping(true);
              onDone();
            }}
          >
            Done
          </button>
        </div>
        {note && <div className="bd-edit-note bd-panel">{note}</div>}
      </div>
    </>
  );
}
