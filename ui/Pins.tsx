// The comment pins of the open page, over the canvas (ui/pinModel.ts has the model). Each pin keeps
// one screen size at every zoom, its point at the bubble's sharp corner (bottom left), as in
// Figma. A pin on a live page follows the page as it scrolls (the frame says where it is); out of
// the page's view it waits at the node's top or bottom edge, faded, with an arrow.
// Shown: pins with something open, answered or new, the open thread and the one being written.
// Closed pins show only with the comment tool (faded), the way Figma hides resolved comments.
import { canvasW } from "./side";
import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { useReactFlow, useStoreApi } from "@xyflow/react";
import { wheelPan } from "./pan";
import { Checkmark } from "./icons";
import { Spinner } from "./Activity";
import { ASK_LABEL } from "./AskMark";
import { framePins, frameScroll, frameLive, onFrameChange, setFramePins, type FramePin } from "./frameScroll";
import { inkToBoard, pinPoint, type Ink, type Off, type PinGroup, type PinLook, type Rect } from "./pinModel";
import { MARK_COLOR } from "./ink";
import { inkPath, inkWidth } from "../src/inkline";
import { isAgentNote } from "../src/working";

/** The bubble's size on screen (CSS px): keep in step with .bd-pin in styles.css. */
export const PIN_PX = 28;

export type ShownPin = { g: PinGroup; look: PinLook | "new" };

export function Pins({
  pins,
  rects,
  pageNodes,
  inks = [],
  openKey,
  onOpen,
  onMove,
  children,
}: {
  /** The pins to draw (the caller picks which), with their look; "new" = the one being written. */
  pins: ShownPin[];
  /** Node id → its box now (board px), also while it is dragged. */
  rects: Map<string, Rect>;
  /** The page's HTML page nodes: their frames get their pins (only these). */
  pageNodes: string[];
  /** The drawings to show: the open thread's comments (faint) and the one being made. */
  inks?: Ink[];
  openKey: string | null;
  onOpen: (g: PinGroup, off: Off) => void;
  /**
   * A pin dragged and let go (none: pins do not move). `from`:
   * where it was (board px); the drop point is on screen.
   */
  onMove?: (g: PinGroup, from: { x: number; y: number }, clientX: number, clientY: number) => Promise<unknown>;
  /** The thread box, placed by the open pin's point on screen (null: the pin is not drawn). */
  children?: (at: { x: number; y: number } | null) => ReactNode;
}) {
  const store = useStoreApi();
  // Two fingers that pass over a pin keep panning: the pins sit outside React
  // Flow's pane, so their wheel never reached it. The layer pans as the pane does (ui/pan.ts);
  // a pinch (ctrl + wheel) is zoomed by ui/pinch.ts before it comes here.
  const rf = useReactFlow();
  const layer = useRef<HTMLDivElement>(null);
  const inkG = useRef<SVGGElement>(null);
  const btnMap = useRef(new Map<string, HTMLButtonElement>());
  useEffect(() => {
    const el = layer.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.defaultPrevented) return;
      e.preventDefault();
      wheelPan(rf, e);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [rf]);
  const [frameTick, redraw] = useReducer((n: number) => n + 1, 0);
  useEffect(() => onFrameChange(redraw), []);

  // A drag: a press that moves more than 4 px. The pin follows the pointer, and after the drop it
  // waits there (`held`) until the board shows it at its new place. The move and the drop are
  // read on the window, not by pointer capture: the pin's button can move in the DOM while the
  // board updates, and that drops a capture. Live pages ignore the pointer meanwhile (bd-busy).
  const [dragAt, setDragAt] = useState<{ key: string; x: number; y: number } | null>(null);
  const [held, setHeld] = useState<{ key: string; x: number; y: number } | null>(null);
  const [openAt, setOpenAt] = useState<{ x: number; y: number } | null>(null);
  /** When the last drag ended: the click that may follow it is not an open. */
  const droppedAt = useRef(0);
  useEffect(() => {
    if (held && !pins.some((s) => s.g.key === held.key)) setHeld(null);
  }, [pins, held]);
  const startDrag = (e: ReactPointerEvent, g: PinGroup, from: { x: number; y: number }) => {
    const id = e.pointerId;
    const x0 = e.clientX;
    const y0 = e.clientY;
    let moved = false;
    const move = (ev: PointerEvent) => {
      if (ev.pointerId !== id || (!moved && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 4)) return;
      if (!moved) document.body.classList.add("bd-busy");
      moved = true;
      setDragAt({ key: g.key, x: ev.clientX, y: ev.clientY });
    };
    const end = (ev: PointerEvent) => {
      if (ev.pointerId !== id) return;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      document.body.classList.remove("bd-busy");
      setDragAt(null);
      if (!moved || ev.type === "pointercancel" || !onMove) return;
      droppedAt.current = Date.now();
      setHeld({ key: g.key, x: ev.clientX, y: ev.clientY });
      void onMove(g, from, ev.clientX, ev.clientY).finally(() => setTimeout(() => setHeld((h) => (h?.key === g.key ? null : h)), 3000));
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
  };

  // Each live page gets its pins: it says where they are on every scroll (ui/frameScroll.ts).
  const given = useRef(new Set<string>());
  useEffect(() => {
    const per = new Map<string, FramePin[]>(pageNodes.map((id) => [id, []]));
    for (const { g } of pins) {
      const p = g.pin;
      if (!g.nodeId || p?.in !== "page" || !per.has(g.nodeId)) continue;
      per.get(g.nodeId)!.push({ k: g.key, x: p.x, y: p.y, ...(p.el ? { sel: p.el.sel, fx: p.el.fx, fy: p.el.fy } : {}) });
    }
    for (const id of given.current) if (!per.has(id)) setFramePins(id, []);
    for (const [id, list] of per) setFramePins(id, list);
    given.current = new Set(per.keys());
  }, [pins, pageNodes]);

  // The drawings of the open thread, under the pins; memoized so panning/zooming never recomputes a path
  // (`placeRef` below sets the width of the lines, one of the screen).
  const lines = useMemo(() => {
    const out: ReactNode[] = [];
    inks.forEach((ink, i) => {
      const id = ink.nodeId;
      const page = Boolean(id && pageNodes.includes(id));
      const b = inkToBoard(ink, id ? rects.get(id) : undefined, page, page && frameLive(id!) ? frameScroll(id!) : undefined);
      if (!b) return;
      const clip = b.clip ? `bd-ink-clip-${i}` : undefined;
      out.push(
        <g key={i} opacity={ink.faint ? 0.45 : 1} clipPath={clip ? `url(#${clip})` : undefined}>
          {b.clip && (
            <clipPath id={clip}>
              <rect x={b.clip.x} y={b.clip.y} width={b.clip.w} height={b.clip.h} />
            </clipPath>
          )}
          {/* A stroke picked with the pen on (SPEC §4): lighter, Delete removes it. */}
          {b.strokes.map((s, k) => (
            <path key={k} className="bd-ink-line" d={inkPath(s.points)} stroke={s.color ?? MARK_COLOR} opacity={ink.picked === k ? 0.35 : undefined} />
          ))}
        </g>,
      );
    });
    return out;
  }, [inks, rects, pageNodes, frameTick]);

  // Board-space pin positions, recomputed only when pins/rects/frame scrolls/drag change (never on pan/zoom).
  const items = useMemo(() => {
    const out: {
      g: PinGroup;
      look: PinLook | "new";
      p: NonNullable<ReturnType<typeof pinPoint>>;
      at: { x: number; y: number } | null;
      label: string;
      movable: boolean;
      glyph: ReactNode;
    }[] = [];
    for (const { g, look } of pins) {
      const id = g.nodeId;
      const live = id && g.pin?.in === "page" && frameLive(id);
      const p = pinPoint(g, id ? rects.get(id) : undefined, live ? framePins(id)?.[g.key] : undefined, live ? frameScroll(id) : undefined);
      if (!p) continue;
      const at = dragAt?.key === g.key ? dragAt : held?.key === g.key ? held : null;
      const people = g.comments.filter((c) => !isAgentNote(c));
      const first = people[0] ?? g.comments[0];
      const words = first ? `${first.text.slice(0, 120)}${g.comments.length > 1 ? ` (+${g.comments.length - 1})` : ""}` : "New comment";
      const label = look === "asks" ? `${ASK_LABEL}: ${words}` : words;
      const movable = Boolean(onMove) && look !== "new" && g.comments.length > 0;
      const glyph =
        look === "new"
          ? null
          : look === "working"
            ? <Spinner />
            : look === "asks"
              ? "?"
              : look === "replied" || look === "done"
                ? <Checkmark size={12} />
                : people.length || 1;
      out.push({ g, look, p, at, label, movable, glyph });
    }
    return out;
  }, [pins, rects, frameTick, dragAt, held, onMove]);

  const itemsRef = useRef(items);
  itemsRef.current = items;
  const openKeyRef = useRef(openKey);
  openKeyRef.current = openKey;

  // One direct viewport-transform subscriber: updates GPU `translate` on pin elements & ink `<g>` with
  // ZERO React re-renders and ZERO Layout during pan/zoom (only updates `openAt` when a thread box is open).
  const placeRef = useRef<(tx: number, ty: number, zoom: number) => void>(() => {});
  placeRef.current = (tx: number, ty: number, zoom: number) => {
    if (inkG.current) {
      inkG.current.setAttribute("transform", `translate(${tx} ${ty}) scale(${zoom})`);
      // Not `var(--zoom)`: it is on the React Flow box beside this layer, and it stands still while a zoom runs.
      const w = String(inkWidth(zoom));
      if (inkG.current.getAttribute("stroke-width") !== w) inkG.current.setAttribute("stroke-width", w);
    }
    const cur = itemsRef.current;
    const oKey = openKeyRef.current;
    const w = canvasW();
    const h = window.innerHeight;
    let nextOpen: { x: number; y: number } | null = null;
    for (let i = 0; i < cur.length; i++) {
      const { g, p, at } = cur[i];
      const sx = at ? at.x : p.x * zoom + tx - (p.corner ? PIN_PX + 6 : 0);
      const sy = at ? at.y : p.y * zoom + ty + (p.off === "up" || p.corner ? PIN_PX + 6 : 0);
      if (g.key === oKey) nextOpen = { x: sx, y: sy };
      const btn = btnMap.current.get(g.key);
      if (!btn) continue;
      if (sx < -PIN_PX || sy < -PIN_PX || sx > w + PIN_PX || sy > h + PIN_PX) {
        if (btn.style.visibility !== "hidden") btn.style.visibility = "hidden";
      } else {
        if (btn.style.visibility) btn.style.visibility = "";
        btn.style.translate = `${sx}px ${sy}px`;
      }
    }
    if (oKey !== null) {
      setOpenAt((prev) =>
        nextOpen
          ? prev && Math.abs(prev.x - nextOpen.x) < 0.5 && Math.abs(prev.y - nextOpen.y) < 0.5
            ? prev
            : nextOpen
          : prev === null
            ? prev
            : null,
      );
    } else {
      setOpenAt((prev) => (prev === null ? prev : null));
    }
  };

  useLayoutEffect(() => {
    const [tx, ty, zoom] = store.getState().transform;
    placeRef.current(tx, ty, zoom);
  }, [store, items, lines.length, openKey]);

  useEffect(() => {
    let lastT = store.getState().transform;
    return store.subscribe((s) => {
      if (s.transform === lastT) return;
      lastT = s.transform;
      if (!itemsRef.current.length && !inkG.current) return;
      placeRef.current(lastT[0], lastT[1], lastT[2]);
    });
  }, [store]);

  return (
    <>
      <div className="bd-pins" ref={layer}>
        {lines.length > 0 && (
          <svg className="bd-ink">
            <g ref={inkG}>{lines}</g>
          </svg>
        )}
        {items.map(({ g, look, p, at, label, movable, glyph }) => (
          <button
            key={g.key}
            ref={(el) => {
              if (el) btnMap.current.set(g.key, el);
              else btnMap.current.delete(g.key);
            }}
            className={`bd-pin ${look}${g.key === openKey ? " on" : ""}${p.off && !at ? ` off ${p.off}` : ""}${dragAt?.key === g.key ? " dragging" : ""}`}
            style={{ left: 0, top: 0 }}
            aria-label={look === "asks" ? label : undefined}
            title={p.off ? `${label} · ${p.off === "up" ? "above" : "below"} what the page shows: press to scroll to it` : `${label}${movable ? " · drag to move it" : ""}`}
            onPointerDown={(e) => {
              if (movable && e.button === 0) startDrag(e, g, { x: p.x, y: p.y });
            }}
            onClick={(e) => {
              e.stopPropagation();
              if (Date.now() - droppedAt.current < 400) return; // the end of a drag
              onOpen(g, p.off);
            }}
          >
            {glyph}
          </button>
        ))}
      </div>
      {children?.(openAt)}
    </>
  );
}
