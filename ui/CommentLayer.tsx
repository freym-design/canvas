// The layer of the comment tool (C): a click anywhere puts a comment there (on a node, on a page at
// the element under the pointer, or on the empty canvas). It sits over everything, so a live page
// cannot take the click. The canvas still moves: a drag pans it, the wheel pans, a pinch zooms; the
// wheel over the open page (double-clicked) scrolls that page, so a pin can go anywhere on it.
// Two fingers are a pinch (ui/pinch.ts zooms): the press so far is dropped, no pin and no pan, until
// every finger is up. How the tool works shows by its button for 3 s (App.tsx INTRO).
import { useEffect, useRef, type PointerEvent as ReactPointerEvent } from "react";
import { useReactFlow } from "@xyflow/react";
import { frameScrollBy } from "./frameScroll";
import { Fingers } from "../src/gesture";

export function CommentLayer({ activeId, onPlace }: { activeId: string | null; onPlace: (clientX: number, clientY: number) => void }) {
  const rf = useReactFlow();
  const el = useRef<HTMLDivElement>(null);
  const press = useRef<{ x: number; y: number; vx: number; vy: number; moved: boolean } | null>(null);
  const fingers = useRef(new Fingers());

  // The wheel, not passive: it scrolls the open page or pans. A pinch never comes here: ui/pinch.ts
  // zooms the canvas first.
  const active = useRef(activeId);
  active.current = activeId;
  useEffect(() => {
    const layer = el.current;
    if (!layer) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const id = active.current;
      if (id) {
        const box = document.querySelector<HTMLElement>(`.react-flow__node[data-id="${CSS.escape(id)}"]`)?.getBoundingClientRect();
        if (box && e.clientX >= box.left && e.clientX <= box.right && e.clientY >= box.top && e.clientY <= box.bottom) {
          const z = rf.getViewport().zoom;
          return frameScrollBy(id, e.deltaX / z, e.deltaY / z);
        }
      }
      const v = rf.getViewport();
      void rf.setViewport({ x: v.x - e.deltaX, y: v.y - e.deltaY, zoom: v.zoom });
    };
    layer.addEventListener("wheel", onWheel, { passive: false });
    return () => layer.removeEventListener("wheel", onWheel);
  }, [rf]);

  const down = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    if (fingers.current.press(e.pointerId)) {
      press.current = null; // a second finger: a pinch, not a pin
      return;
    }
    const v = rf.getViewport();
    press.current = { x: e.clientX, y: e.clientY, vx: v.x, vy: v.y, moved: false };
  };
  const move = (e: ReactPointerEvent<HTMLDivElement>) => {
    const p = press.current;
    if (!p || fingers.current.multi) return;
    const dx = e.clientX - p.x;
    const dy = e.clientY - p.y;
    if (!p.moved && Math.hypot(dx, dy) < 5) return;
    p.moved = true;
    void rf.setViewport({ x: p.vx + dx, y: p.vy + dy, zoom: rf.getViewport().zoom });
  };
  const up = (e: ReactPointerEvent<HTMLDivElement>) => {
    const p = press.current;
    if (fingers.current.lift(e.pointerId)) return;
    press.current = null;
    if (p && !p.moved) onPlace(e.clientX, e.clientY);
  };
  const cancel = (e: ReactPointerEvent<HTMLDivElement>) => {
    fingers.current.lift(e.pointerId);
    press.current = null;
  };

  return <div ref={el} className="bd-draw comment" onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={cancel} />;
}
