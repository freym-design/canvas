import { useEffect, useSyncExternalStore } from "react";
import type { ReactFlowInstance } from "@xyflow/react";
import { finger } from "./finger";

let full = false;
const subs = new Set<() => void>();

export const panSpeed = () => (full ? 1 : 0.5);

export function setPanFull(on: boolean) {
  if (on === full) return;
  full = on;
  for (const f of subs) f();
}

const listen = (f: () => void) => {
  subs.add(f);
  return () => void subs.delete(f);
};
export const usePanSpeed = () => useSyncExternalStore(listen, panSpeed);

/**
 * A wheel over a layer that lies on the canvas moves the view, as the canvas itself does. A finger on the Mac's
 * screen always moves it all the way: the canvas stays under the finger.
 */
export function wheelPan(rf: ReactFlowInstance, e: WheelEvent) {
  const k = (e.deltaMode === 1 ? 20 : e.deltaMode === 2 ? 400 : 1) * (finger.on ? 1 : panSpeed());
  const v = rf.getViewport();
  void rf.setViewport({ x: v.x - e.deltaX * k, y: v.y - e.deltaY * k, zoom: v.zoom });
}

/**
 * A finger's scroll over the canvas: the canvas stays under the finger. React Flow has one speed for every
 * scroll (a prop), so it never sees this one. A box that scrolls by itself («nowheel») and the panels keep theirs;
 * the tools' layers pan by `wheelPan` in their own listeners.
 */
export function useFingerPan(rf: ReactFlowInstance) {
  useEffect(() => {
    const onWheel = (e: WheelEvent) => {
      if (!finger.on || e.ctrlKey || !(e.target instanceof Element)) return;
      if (!e.target.closest(".react-flow__renderer") || e.target.closest(".nowheel")) return;
      e.preventDefault();
      e.stopPropagation();
      wheelPan(rf, e);
    };
    const opts = { capture: true, passive: false } as const;
    window.addEventListener("wheel", onWheel, opts);
    return () => window.removeEventListener("wheel", onWheel, opts);
  }, [rf]);
}
