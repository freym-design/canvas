// The layer of the text tool (T): a click places a title, a drag draws a note of that width.
// Two fingers are a pinch
// (ui/pinch.ts zooms): no title and no note from them.
import { useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useReactFlow, useStore } from "@xyflow/react";
import { Fingers } from "../src/gesture";

type Rect = { x: number; y: number; w: number; h: number };

/** onBox: the rect in canvas units; click = the press did not move (r is its point, w = h = 0). */
export function BoxLayer({ onBox }: { onBox: (r: Rect, click: boolean) => void }) {
  const rf = useReactFlow();
  const [tx, ty, zoom] = useStore((s) => s.transform);
  const start = useRef<{ x: number; y: number } | null>(null);
  const [rect, setRect] = useState<Rect | null>(null);
  const fingers = useRef(new Fingers());
  const flow = (e: { clientX: number; clientY: number }) => rf.screenToFlowPosition({ x: e.clientX, y: e.clientY });
  const toRect = (a: { x: number; y: number }, b: { x: number; y: number }): Rect => ({
    x: Math.min(a.x, b.x),
    y: Math.min(a.y, b.y),
    w: Math.abs(b.x - a.x),
    h: Math.abs(b.y - a.y),
  });

  const down = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    if (fingers.current.press(e.pointerId)) {
      start.current = null; // a second finger: a pinch
      setRect(null);
      return;
    }
    start.current = flow(e);
    setRect({ ...start.current, w: 0, h: 0 });
  };
  const move = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (start.current) setRect(toRect(start.current, flow(e)));
  };
  const up = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (fingers.current.lift(e.pointerId)) return;
    const a = start.current;
    start.current = null;
    setRect(null);
    if (!a) return;
    const r = toRect(a, flow(e));
    const click = r.w * zoom < 8 && r.h * zoom < 8;
    onBox(click ? { x: a.x, y: a.y, w: 0, h: 0 } : r, click);
  };

  return (
    <div className="bd-draw text" onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={(e) => (fingers.current.lift(e.pointerId), (start.current = null), setRect(null))}>
      {rect && (
        <div
          className="bd-box-preview"
          style={{ left: rect.x * zoom + tx, top: rect.y * zoom + ty, width: rect.w * zoom, height: rect.h * zoom }}
        />
      )}
      <div className="bd-pen-hint bd-panel">Click for a title · drag for a note</div>
    </div>
  );
}
