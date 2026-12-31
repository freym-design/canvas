// The layer of the Hand tool: a drag anywhere moves the
// view. It lies over the nodes, the live pages and the pins, so a drag that starts on one of them moves the
// view too, and a click does nothing: no node moves, no selection changes. The wheel pans (the window
// listener in App.tsx), a pinch zooms (ui/pinch.ts); two fingers drop the drag, as in the other layers.
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useReactFlow } from "@xyflow/react";
import { setCanvasMoving } from "./pinch";
import { Fingers } from "../src/gesture";

export function HandLayer() {
  const rf = useReactFlow();
  const from = useRef<{ x: number; y: number; vx: number; vy: number } | null>(null);
  const to = useRef<{ x: number; y: number } | null>(null);
  const frame = useRef(0);
  const fingers = useRef(new Fingers());
  const [held, setHeld] = useState(false);

  /** The view goes to the pointer: at most once for each picture of the screen. */
  const go = () => {
    frame.current = 0;
    const p = to.current;
    to.current = null;
    if (p) void rf.setViewport({ ...p, zoom: rf.getViewport().zoom });
  };
  const end = () => {
    if (!from.current) return;
    from.current = null;
    cancelAnimationFrame(frame.current);
    go();
    setHeld(false);
    setCanvasMoving("hand", false);
  };
  // The tool can change while the button is down (a key): the drag ends there.
  const last = useRef(end);
  last.current = end;
  useEffect(() => () => last.current(), []);

  const down = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button > 1) return; // the left button, and the wheel's button as on the canvas
    e.preventDefault(); // the middle button: no scroll mark of the browser
    e.currentTarget.setPointerCapture(e.pointerId);
    if (fingers.current.press(e.pointerId)) return end(); // a second finger: a pinch
    const v = rf.getViewport();
    from.current = { x: e.clientX, y: e.clientY, vx: v.x, vy: v.y };
    setHeld(true);
    setCanvasMoving("hand", true);
  };
  const move = (e: ReactPointerEvent<HTMLDivElement>) => {
    const p = from.current;
    if (!p || fingers.current.multi) return;
    to.current = { x: p.vx + e.clientX - p.x, y: p.vy + e.clientY - p.y };
    frame.current ||= requestAnimationFrame(go);
  };
  const up = (e: ReactPointerEvent<HTMLDivElement>) => {
    fingers.current.lift(e.pointerId);
    end();
  };

  return <div className={`bd-draw hand${held ? " held" : ""}`} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} />;
}
