// The zoom as CSS variables on the canvas. During active zoom, camera movement stays
// transform-only: --zoom, --inv, data-lod, and zoomStore stay frozen and flush once zoom settles
// (or on large >= 2.2x zoom-in octave steps so borders/labels never scale excessively).
import { useEffect, useRef } from "react";
import { useStoreApi } from "@xyflow/react";
import { pulseCanvasMoving } from "./pinch";
import { PHONE } from "./phone";
import { setMotionPaused } from "./frameScroll";
import { LOD_FAR, STATUS_DOT, setSelectedCount, setZoomValue } from "./zoomStore";

export { LOD_FAR };

const MOTION_SETTLE_MS = 140;
const ZOOM_SETTLE_MS = 80;
const ZOOM_IN_OCTAVE = 2.0;

export function ZoomVars({ selectedCountOverride }: { selectedCountOverride?: number } = {}) {
  const store = useStoreApi();
  useEffect(() => {
    if (selectedCountOverride !== undefined) setSelectedCount(selectedCountOverride);
  }, [selectedCountOverride]);
  const overrideRef = useRef(selectedCountOverride);
  overrideRef.current = selectedCountOverride;
  useEffect(() => {
    let lastX = NaN;
    let lastY = NaN;
    let lastZ = -1;
    let flushedZ = -1;
    let lastFar: boolean | null = null;
    let lastNodes: unknown = null;
    let raf = 0;
    let moveTimer = 0;
    let zoomTimer = 0;
    let moving = false;
    let zooming = false;

    const flushCss = () => {
      raf = 0;
      const el = store.getState().domNode;
      if (!el || !(lastZ > 0)) return;
      if (lastZ !== flushedZ) {
        flushedZ = lastZ;
        el.style.setProperty("--zoom", String(lastZ));
        el.style.setProperty("--inv", String(1 / lastZ));
        setZoomValue(lastZ);
      }
      el.toggleAttribute("data-status-dot", lastZ < STATUS_DOT);
      const far = lastZ < LOD_FAR;
      if (far !== lastFar) {
        lastFar = far;
        if (far) el.dataset.lod = "far";
        else delete el.dataset.lod;
      }
    };

    const endMove = () => {
      moveTimer = 0;
      if (!moving) return;
      moving = false;
      const el = store.getState().domNode;
      if (el) delete el.dataset.moving;
      if (!PHONE) setMotionPaused(false);
    };

    const endZoom = () => {
      zoomTimer = 0;
      if (zooming) {
        zooming = false;
        const el = store.getState().domNode;
        if (el) delete el.dataset.zooming;
      }
      if (!raf) raf = requestAnimationFrame(flushCss);
    };

    const write = (x: number, y: number, z: number, initial = false) => {
      const moved = x !== lastX || y !== lastY || z !== lastZ;
      const zoomed = z > 0 && z !== lastZ;
      if (moved) {
        if (!initial) {
          pulseCanvasMoving();
          const el = store.getState().domNode;
          if (!moving) {
            moving = true;
            if (el) el.dataset.moving = "1";
            if (!PHONE) setMotionPaused(true);
          }
          clearTimeout(moveTimer);
          moveTimer = window.setTimeout(endMove, MOTION_SETTLE_MS);
        }
        lastX = x;
        lastY = y;
      }
      if (!zoomed) return;
      lastZ = z;
      if (initial) {
        flushCss();
      } else {
        const el = store.getState().domNode;
        if (!zooming) {
          zooming = true;
          if (el) el.dataset.zooming = "1";
        }
        clearTimeout(zoomTimer);
        zoomTimer = window.setTimeout(endZoom, ZOOM_SETTLE_MS);
        // Only flush mid-gesture on large zoom-in octave jumps (>2.2x) so borders/labels never blow up.
        // Do NOT flush overview (< LOD_FAR) mid-motion: animated `setViewport` flights dip zoom below
        // 0.12 transiently via d3.interpolateZoom and must not evict kept pages mid-flight.
        const hugeZoomIn = flushedZ > 0 && z / flushedZ >= ZOOM_IN_OCTAVE;
        if (hugeZoomIn && !raf) raf = requestAnimationFrame(flushCss);
      }
    };

    const syncSelection = (nodes: readonly { selected?: boolean }[]) => {
      if (overrideRef.current !== undefined) return;
      if (nodes === lastNodes) return;
      lastNodes = nodes;
      let count = 0;
      for (let i = 0; i < nodes.length; i++) if (nodes[i].selected) count++;
      setSelectedCount(count);
    };

    const s0 = store.getState();
    syncSelection(s0.nodes);
    write(s0.transform[0], s0.transform[1], s0.transform[2], true);

    const stop = store.subscribe((s) => {
      if (s.nodes !== lastNodes) syncSelection(s.nodes);
      write(s.transform[0], s.transform[1], s.transform[2]);
    });
    return () => {
      stop();
      if (raf) cancelAnimationFrame(raf);
      clearTimeout(moveTimer);
      clearTimeout(zoomTimer);
      if (moving && !PHONE) setMotionPaused(false);
    };
  }, [store]);
  return null;
}
