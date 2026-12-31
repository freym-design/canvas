// The pen layer: strokes in board px, over everything (a live page cannot take the pointer).
// Two uses, apart:
//   the pen tool (P): a sketch. Every stroke of one use of the tool is one drawing (App.tsx
//     saves them as one sketch node when the tool is left, and selects it);
//   the pen in a comment box: the comment's drawing (App.tsx keeps it with the comment).
// Apple Pencil pressure comes through pointer events. Two fingers are a pinch (ui/pinch.ts zooms):
// the stroke so far is dropped, and nothing is drawn until every finger is up.
// A finger on a Mac's screen: a quick drag comes as a scroll with
// no press (ui/finger.ts), so the line follows that scroll. The trackpad's scroll still pans.
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useReactFlow, useStore } from "@xyflow/react";
import { strokeD, type Pt, type Stroke } from "./ink";
import { Fingers } from "../src/gesture";
import { inkPath, inkWidth } from "../src/inkline";
import { finger, knowsLift } from "./finger";

export function PenLayer({
  pending,
  color,
  size,
  hint,
  className = "",
  onStroke,
  onLive,
  strokes,
  onPick,
}: {
  /** Strokes drawn but not saved yet (board px): the sketch being made. */
  pending: Stroke[];
  color: string;
  /** A sketch: its line's width in board px. None: a comment's or a task's drawing, one width on the screen (src/inkline.ts). */
  size?: number;
  /** A line under the top bar while the layer is on (none: the tool's button says it, App.tsx INTRO). */
  hint?: string;
  className?: string;
  onStroke: (stroke: Stroke) => void;
  /** Live in-progress stroke points while drawing (null when pointer lifts or pinch cancels). */
  onLive?: (pts: Pt[] | null) => void;
  /**
   * The drawing's strokes now (board px), to clear one by hand (SPEC §4): a press on one picks it
   * (`hold` false; Delete removes it); a finger held still ~500 ms on one asks for the «Delete» chip
   * at the press (`hold` true). A press beside them: `onPick(null)` and a new stroke.
   */
  strokes?: Stroke[];
  onPick?: (index: number | null, at: { x: number; y: number }, hold: boolean) => void;
}) {
  const rf = useReactFlow();
  const [tx, ty, zoom] = useStore((s) => s.transform);
  const drawing = useRef<Pt[] | null>(null);
  const [live, setLive] = useState<Pt[] | null>(null);
  const fingers = useRef(new Fingers());

  const point = (e: { clientX: number; clientY: number; pressure: number; pointerType: string }): Pt => {
    const p = rf.screenToFlowPosition({ x: e.clientX, y: e.clientY });
    return [p.x, p.y, e.pointerType === "pen" ? Math.max(0.05, e.pressure) : 0.5];
  };

  const hold = useRef<{ t: ReturnType<typeof setTimeout>; x: number; y: number } | null>(null);
  const endHold = () => {
    if (hold.current) clearTimeout(hold.current.t);
    hold.current = null;
  };
  /** The drawing's stroke under a board point: within its width and 6 screen px. */
  const strokeAt = (x: number, y: number): number | null => {
    if (!strokes?.length) return null;
    const near = (inkWidth(zoom) / 2 + 6) / zoom;
    for (let i = strokes.length - 1; i >= 0; i--) {
      const pts = strokes[i].points;
      for (let k = 0; k < pts.length; k++) {
        const [ax, ay] = pts[k];
        const [bx, by] = pts[Math.min(k + 1, pts.length - 1)];
        const dx = bx - ax;
        const dy = by - ay;
        const t = dx || dy ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy))) : 0;
        if (Math.hypot(ax + t * dx - x, ay + t * dy - y) <= near) return i;
      }
    }
    return null;
  };

  const down = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    endHold();
    if (fingers.current.press(e.pointerId)) {
      drawing.current = null; // a second finger: a pinch, not a line
      setLive(null);
      onLive?.(null);
      return;
    }
    const p = point(e);
    const hit = onPick ? strokeAt(p[0], p[1]) : null;
    if (hit !== null && e.pointerType !== "touch") {
      // A mouse or a pen on a stroke: it is picked, nothing is drawn.
      drawing.current = null;
      setLive(null);
      onPick?.(hit, { x: e.clientX, y: e.clientY }, false);
      return;
    }
    onPick?.(null, { x: e.clientX, y: e.clientY }, false);
    if (hit !== null) {
      // A finger on a stroke: held still ~500 ms = the «Delete» chip (no line); a move draws as usual.
      const at = { x: e.clientX, y: e.clientY };
      hold.current = {
        x: e.clientX,
        y: e.clientY,
        t: setTimeout(() => {
          hold.current = null;
          drawing.current = null;
          setLive(null);
          onPick?.(hit, at, true);
        }, 500),
      };
    }
    drawing.current = [p];
    setLive([...drawing.current]);
    onLive?.(drawing.current);
  };
  const move = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (hold.current && Math.hypot(e.clientX - hold.current.x, e.clientY - hold.current.y) > 6) endHold();
    const pts = drawing.current;
    if (!pts) return;
    const events = e.nativeEvent.getCoalescedEvents?.() ?? [e.nativeEvent];
    for (const ev of events.length ? events : [e.nativeEvent]) {
      const p = point(ev);
      const last = pts[pts.length - 1];
      // Skip points closer than half a screen pixel: they add size, not shape.
      if (Math.hypot(p[0] - last[0], p[1] - last[1]) * zoom >= 0.5) pts.push(p);
    }
    setLive([...pts]);
    onLive?.(pts);
  };
  const up = (e: ReactPointerEvent<HTMLDivElement>) => {
    endHold();
    if (fingers.current.lift(e.pointerId)) return;
    const pts = drawing.current;
    drawing.current = null;
    setLive(null);
    onLive?.(null);
    if (pts) onStroke({ points: pts });
  };

  // A finger's scroll (a Mac's screen) draws. The line ends when the finger lifts: the first momentum event, or the
  // pointer that goes back to the cursor; after a second with no scroll it is kept too (a finger that goes on then
  // starts the next line where this one ends).
  const el = useRef<HTMLDivElement>(null);
  const cb = useRef({ onStroke, onLive, onPick });
  cb.current = { onStroke, onLive, onPick };
  useEffect(() => {
    const layer = el.current;
    if (!layer || !knowsLift) return;
    let pts: Pt[] | null = null;
    let idle: ReturnType<typeof setTimeout> | undefined;
    const board = (x: number, y: number): Pt => {
      const p = rf.screenToFlowPosition({ x, y });
      return [p.x, p.y, 0.5];
    };
    const finish = () => {
      clearTimeout(idle);
      const line = pts;
      pts = null;
      if (!line) return;
      setLive(null);
      cb.current.onLive?.(null);
      if (line.length > 1) cb.current.onStroke({ points: line });
    };
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || !finger.on) return finish();
      e.preventDefault(); // App.tsx: not a pan
      if (finger.lifted) return finish();
      if (!pts) {
        cb.current.onPick?.(null, { x: e.clientX, y: e.clientY }, false);
        pts = [board(finger.at.x + e.deltaX, finger.at.y + e.deltaY)];
      }
      const p = board(finger.at.x, finger.at.y);
      const last = pts[pts.length - 1];
      if (Math.hypot(p[0] - last[0], p[1] - last[1]) * rf.getViewport().zoom >= 0.5) pts.push(p);
      setLive([...pts]);
      cb.current.onLive?.(pts);
      clearTimeout(idle);
      idle = setTimeout(finish, 1000);
    };
    const onMove = () => {
      if (!finger.on) finish();
    };
    layer.addEventListener("wheel", onWheel, { passive: false });
    window.addEventListener("pointermove", onMove, true);
    return () => {
      // The tool is left with the finger still down: the line is dropped, as a mouse's is (the sketch is saved already).
      clearTimeout(idle);
      pts = null;
      layer.removeEventListener("wheel", onWheel);
      window.removeEventListener("pointermove", onMove, true);
    };
  }, [rf]);

  const line = (points: Pt[], c: string, key?: number) =>
    size ? <path key={key} d={strokeD(points, size)} fill={c} /> : <path key={key} className="bd-ink-line" d={inkPath(points)} stroke={c} />;
  return (
    <div ref={el} className={`bd-draw pen ${className}`} onMouseDown={(e) => e.preventDefault()} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
      <svg className="bd-pen-svg">
        <g transform={`translate(${tx} ${ty}) scale(${zoom})`} strokeWidth={size ? undefined : inkWidth(zoom)}>
          {pending.map((s, i) => line(s.points, s.color ?? color, i))}
          {live && line(live, color)}
        </g>
      </svg>
      {hint && <div className="bd-pen-hint bd-panel">{hint}</div>}
    </div>
  );
}
