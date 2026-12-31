import { useEffect } from "react";
import type { ReactFlowInstance } from "@xyflow/react";
import { onFrameMessage } from "./frameScroll";
import { OneFingerZoom, pinchViewport, type Point } from "../src/gesture";

/** When the last finger pinch started (ms): a node drag that a pinch took over is not a move (App.tsx). */
let pinchStart = 0;
export const pinchedSince = (t: number) => pinchStart >= t;

// Canvas motion settle: while the user is panning or pinching, snapshot-backed iframes wait
// SETTLE_MS after motion stops before mounting, preventing throwaway iframe/WebGL boots mid-gesture.
const SETTLE_MS = 200;
const movingKeys = new Set<string>();
const stillWaiters = new Set<() => void>();
let stillTimer: ReturnType<typeof setTimeout> | null = null;
let stillAt = 0;

function scheduleStill() {
  if (stillTimer) {
    clearTimeout(stillTimer);
    stillTimer = null;
  }
  if (movingKeys.size || !stillWaiters.size) return;
  const wait = Math.max(0, stillAt - Date.now());
  stillTimer = setTimeout(() => {
    stillTimer = null;
    if (movingKeys.size) return;
    const left = stillAt - Date.now();
    if (left > 0) return scheduleStill();
    const list = [...stillWaiters];
    stillWaiters.clear();
    for (const fn of list) fn();
  }, wait);
}

/** Mark an active pan or pinch gesture (`key`: "rf" | "pinch" | "hand"); releasing starts the settle timer. */
export function setCanvasMoving(key: string, on: boolean) {
  if (on) {
    movingKeys.add(key);
    if (stillTimer) {
      clearTimeout(stillTimer);
      stillTimer = null;
    }
  } else {
    movingKeys.delete(key);
    stillAt = Math.max(stillAt, Date.now() + SETTLE_MS);
    scheduleStill();
  }
}

/** Extend the settle window whenever the viewport moves (called from ZoomVars on transform changes). */
export function pulseCanvasMoving(ms = SETTLE_MS) {
  stillAt = Math.max(stillAt, Date.now() + ms);
  if (stillWaiters.size) scheduleStill();
}

export const canvasIsMoving = () => movingKeys.size > 0 || Date.now() < stillAt;

/** Run `fn` once the canvas is still; returns a cancel function. */
export function whenCanvasStill(fn: () => void): () => void {
  if (!canvasIsMoving()) {
    fn();
    return () => {};
  }
  stillWaiters.add(fn);
  scheduleStill();
  return () => {
    stillWaiters.delete(fn);
  };
}

export const MIN_ZOOM = 0.02;
export const MAX_ZOOM = 16;
const mac = typeof navigator !== "undefined" && navigator.userAgent.includes("Mac");

/** React Flow's pinch step (@xyflow/system `wheelDelta`): the zoom is multiplied by 2 ** step. */
const pinchStep = (deltaY: number, deltaMode: number) => -deltaY * (deltaMode === 1 ? 0.05 : deltaMode ? 1 : 0.002) * (mac ? 10 : 1);

/**
 * Safari on a Mac: its trackpad pinch has gesture events (GestureEvent) and no touches. An iPhone or iPad
 * has both: there the fingers (touch events below) zoom, and the gesture events are only stopped.
 */
const macGestures = typeof window !== "undefined" && "GestureEvent" in window && (navigator.maxTouchPoints ?? 0) === 0;

/** Zooms waiting for the next frame: the steps add up, the last point counts. */
let queued: { rf: ReactFlowInstance; x: number; y: number; step: number } | null = null;
let queuedFrame = 0;

/** Zoom the canvas by 2 ** step at the next frame, with the screen point (x, y) staying where it is. */
function zoomAt(rf: ReactFlowInstance, x: number, y: number, step: number) {
  if (!Number.isFinite(step) || !step) return;
  queued = queued && queued.rf === rf ? { rf, x, y, step: queued.step + step } : { rf, x, y, step };
  queuedFrame ||= requestAnimationFrame(() => {
    queuedFrame = 0;
    const q = queued;
    queued = null;
    if (q) zoomNow(q.rf, q.x, q.y, q.step);
  });
}

/** Cached `.react-flow` screen origin so pinch zoom never forces synchronous style/layout (615 forced layouts in trace-20261228-212847). */
let flowOriginCache: { el: Element; left: number; top: number } | null = null;
function invalidateFlowOrigin() {
  flowOriginCache = null;
}
function getFlowOrigin(): { left: number; top: number } {
  const el = document.querySelector(".react-flow");
  if (!el) return { left: 0, top: 0 };
  if (flowOriginCache && flowOriginCache.el === el) return flowOriginCache;
  const r = el.getBoundingClientRect();
  flowOriginCache = { el, left: r.left, top: r.top };
  return flowOriginCache;
}

function zoomNow(rf: ReactFlowInstance, x: number, y: number, step: number) {
  const v = rf.getViewport();
  const zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, v.zoom * 2 ** step));
  if (zoom === v.zoom || !Number.isFinite(zoom)) return;
  // The viewport is in px of the canvas box; the pointer in px of the window.
  const box = getFlowOrigin();
  const px = x - box.left;
  const py = y - box.top;
  const k = zoom / v.zoom;
  void rf.setViewport({ x: px - (px - v.x) * k, y: py - (py - v.y) * k, zoom });
}

/** Every pinch on this window, and on its live pages, zooms the canvas. */
export function usePinchZoom(rf: ReactFlowInstance) {
  useEffect(() => {
    /** Safari's gesture now (its scale at the last event), and when the last one ended. */
    let gesture: { scale: number } | null = null;
    let gestureEnd = 0;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return; // a plain wheel still scrolls a panel and pans the canvas
      e.preventDefault(); // never the browser's page zoom
      e.stopImmediatePropagation(); // nor a second zoom by React Flow or a tool's layer
      if (gesture || Date.now() - gestureEnd < 200) return; // Safari: the gesture events zoom this pinch
      zoomAt(rf, e.clientX, e.clientY, pinchStep(e.deltaY, e.deltaMode));
    };
    type Gesture = Event & { scale?: number; clientX?: number; clientY?: number };
    const gStart = (e: Event) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      gesture = { scale: 1 };
    };
    const gChange = (e: Event) => {
      const g = e as Gesture;
      e.preventDefault();
      e.stopImmediatePropagation();
      const k = Number(g.scale);
      if (!gesture || !(k > 0) || !Number.isFinite(g.clientX) || !Number.isFinite(g.clientY)) return;
      zoomAt(rf, g.clientX!, g.clientY!, Math.log2(k / gesture.scale));
      gesture.scale = k;
    };
    const gEnd = (e: Event) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      gesture = null;
      gestureEnd = Date.now();
    };
    const gOpts = { capture: true, passive: false } as const;
    if (macGestures) {
      document.addEventListener("gesturestart", gStart, gOpts);
      document.addEventListener("gesturechange", gChange, gOpts);
      document.addEventListener("gestureend", gEnd, gOpts);
    }
    // Keep cached `.react-flow` origin fresh on window resize or sidebar layout shifts.
    invalidateFlowOrigin();
    window.addEventListener("resize", invalidateFlowOrigin);
    const flowEl = document.querySelector(".react-flow");
    const ro = flowEl && typeof ResizeObserver !== "undefined" ? new ResizeObserver(invalidateFlowOrigin) : null;
    if (ro && flowEl) ro.observe(flowEl);
    // Not passive: a window's wheel listener is passive by default, and then preventDefault does nothing.
    window.addEventListener("wheel", onWheel, { capture: true, passive: false });
    const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
    const offFrame = onFrameMessage((d, w) => {
      const m = d as { freym?: unknown; x?: unknown; y?: unknown; dy?: unknown; dm?: unknown; ds?: unknown } | null;
      if (m?.freym !== "pinch" || !num(m.x) || !num(m.y) || !(num(m.dy) || (num(m.ds) && m.ds > 0))) return;
      const frame = [...document.querySelectorAll<HTMLIFrameElement>(".react-flow__node iframe")].find((f) => f.contentWindow === w);
      if (!frame?.clientWidth) return;
      const r = frame.getBoundingClientRect();
      const k = r.width / frame.clientWidth; // the frame's CSS px → screen px (the canvas zoom)
      // Safari's gesture in the frame: the scale since its last event (at most ×4 or ÷4 in one).
      const step = num(m.ds) ? Math.max(-2, Math.min(2, Math.log2(m.ds))) : pinchStep(Math.max(-500, Math.min(500, m.dy as number)), m.dm === 1 ? 1 : m.dm === 2 ? 2 : 0);
      zoomAt(rf, r.left + m.x * k, r.top + m.y * k, step);
    });
    return () => {
      window.removeEventListener("resize", invalidateFlowOrigin);
      ro?.disconnect();
      invalidateFlowOrigin();
      window.removeEventListener("wheel", onWheel, { capture: true });
      if (macGestures) {
        document.removeEventListener("gesturestart", gStart, true);
        document.removeEventListener("gesturechange", gChange, true);
        document.removeEventListener("gestureend", gEnd, true);
      }
      offFrame();
    };
  }, [rf]);

  // Two-finger pinch (with seamless handoff to 1-finger pan when one finger lifts) and Google Maps–style
  // one-finger double-tap-and-drag zoom (tap, then quick second tap + drag down to zoom in / up to zoom out).
  useEffect(() => {
    /** The pinch now: its two fingers, where they started (px of the canvas box), the view then, and the cached canvas box. */
    let g: { ids: [number, number]; a0: Point; b0: Point; v0: { x: number; y: number; zoom: number }; r?: DOMRect } | null = null;
    /** Remaining single finger after lifting one finger of a pinch: smoothly pans the canvas instead of stalling. */
    let pan1: { id: number; x0: number; y0: number; v0: { x: number; y: number; zoom: number }; r?: DOMRect } | null = null;
    /** From the second finger until every finger is up: the window owns the touch moves. */
    let owned = false;
    /** One-finger double-tap-and-drag zoom state machine (active only on canvas / Hand tool, never on UI controls). */
    const oneFinger = new OneFingerZoom();
    const ONE_FINGER_BLOCK =
      "input, textarea, select, button, a, label, [contenteditable=''], [contenteditable='true'], .nodrag, .nopan:not(.react-flow__node), .nowheel, .bd-pin, .bd-label, .bd-panel, .bd-menu, .bd-resize, .react-flow__resize-control";
    const canOneFingerZoom = (target: EventTarget | null) =>
      target instanceof Element && Boolean(target.closest(".react-flow, .bd-draw.hand")) && !target.closest(ONE_FINGER_BLOCK);
    /** Coalesce high-frequency touchmove updates to one setViewport per animation frame (matching wheel pinch). */
    let pendingVp: { x: number; y: number; zoom: number } | null = null;
    let touchRaf = 0;
    const flushVp = () => {
      if (touchRaf) {
        cancelAnimationFrame(touchRaf);
        touchRaf = 0;
      }
      const v = pendingVp;
      pendingVp = null;
      if (v) void rf.setViewport(v);
    };
    const box = () => document.querySelector(".react-flow")?.getBoundingClientRect();
    const at = (t: Touch, r?: DOMRect): Point => ({ x: t.clientX - (r?.left ?? 0), y: t.clientY - (r?.top ?? 0) });
    const find = (list: TouchList, id: number) => {
      for (let i = 0; i < list.length; i++) if (list[i].identifier === id) return list[i];
      return undefined;
    };
    const start = (e: TouchEvent) => {
      if (e.touches.length < 2) {
        if (!owned && e.touches.length === 1) {
          const t = e.touches[0];
          oneFinger.down(t.identifier, { x: t.clientX, y: t.clientY }, Date.now(), canOneFingerZoom(e.target), () => ({
            anchor: at(t, box()),
            viewport: rf.getViewport(),
          }));
        }
        return;
      }
      // Second finger down: hand off cleanly from any 1-finger tap/zoom state into 2-finger pinch.
      oneFinger.cancel();
      flushVp();
      pan1 = null;
      const [a, b] = [e.touches[0], e.touches[1]];
      const r = box();
      g = { ids: [a.identifier, b.identifier], a0: at(a, r), b0: at(b, r), v0: rf.getViewport(), r };
      if (!owned) {
        pinchStart = Date.now();
        setCanvasMoving("pinch", true);
      }
      owned = true;
      if (e.cancelable) e.preventDefault(); // never the page's own zoom
      e.stopImmediatePropagation();
    };
    const move = (e: TouchEvent) => {
      if (!owned) {
        const id = oneFinger.touchId;
        if (id === null) return;
        const t = find(e.touches, id);
        if (!t) return;
        const res = oneFinger.move(id, { x: t.clientX, y: t.clientY }, MIN_ZOOM, MAX_ZOOM);
        if (res.kind === "none") return;
        if (res.kind === "pending") {
          // Hold pan/drag steady during the small deadzone without preventDefault so a plain double-tap still clicks.
          e.stopImmediatePropagation();
          return;
        }
        if (res.started) {
          pinchStart = Date.now();
          setCanvasMoving("pinch", true);
        }
        if (e.cancelable) e.preventDefault();
        e.stopImmediatePropagation();
        if (!Number.isFinite(res.viewport.x) || !Number.isFinite(res.viewport.y) || !Number.isFinite(res.viewport.zoom)) return;
        pendingVp = res.viewport;
        touchRaf ||= requestAnimationFrame(flushVp);
        return;
      }
      if (e.cancelable) e.preventDefault();
      e.stopImmediatePropagation();
      if (g) {
        const a = find(e.touches, g.ids[0]);
        const b = find(e.touches, g.ids[1]);
        if (!a || !b) return;
        const pa = at(a, g.r);
        const pb = at(b, g.r);
        // Guard against near-zero initial finger separation causing a violent zoom jump.
        if (Math.hypot(g.b0.x - g.a0.x, g.b0.y - g.a0.y) < 16) {
          if (Math.hypot(pb.x - pa.x, pb.y - pa.y) >= 16) {
            g.a0 = pa;
            g.b0 = pb;
            g.v0 = pendingVp ?? rf.getViewport();
          }
          return;
        }
        const v = pinchViewport(g.v0, g.a0, g.b0, pa, pb, MIN_ZOOM, MAX_ZOOM);
        if (!Number.isFinite(v.x) || !Number.isFinite(v.y) || !Number.isFinite(v.zoom)) return;
        pendingVp = v;
        touchRaf ||= requestAnimationFrame(flushVp);
        return;
      }
      if (pan1) {
        const t = find(e.touches, pan1.id);
        if (!t) return;
        const pt = at(t, pan1.r);
        pendingVp = { x: pan1.v0.x + (pt.x - pan1.x0), y: pan1.v0.y + (pt.y - pan1.y0), zoom: pan1.v0.zoom };
        touchRaf ||= requestAnimationFrame(flushVp);
      }
    };
    let pinchEnd = 0;
    const end = (e: TouchEvent) => {
      if (!owned) {
        if (e.type === "touchcancel") {
          flushVp();
          if (oneFinger.cancel().zoomed) {
            pinchEnd = Date.now();
            setCanvasMoving("pinch", false);
          }
          return;
        }
        const id = oneFinger.touchId;
        if (id === null) return;
        const t = find(e.changedTouches, id);
        if (!t) return;
        const { zoomed } = oneFinger.up(id, { x: t.clientX, y: t.clientY }, Date.now());
        if (zoomed) {
          flushVp();
          if (e.cancelable) e.preventDefault(); // never synthesize a tap/dblclick after one-finger zoom
          pinchEnd = Date.now();
          setCanvasMoving("pinch", false);
        }
        return;
      }
      flushVp();
      if (e.cancelable) e.preventDefault(); // never synthesize a tap/click that selects a node after a pinch
      // One finger of the pair lifted while another remains: hand off seamlessly to 1-finger pan.
      if (g && !(find(e.touches, g.ids[0]) && find(e.touches, g.ids[1]))) {
        g = null;
        if (e.touches.length === 1) {
          const rem = e.touches[0];
          const r = box();
          const pt = at(rem, r);
          pan1 = { id: rem.identifier, x0: pt.x, y0: pt.y, v0: rf.getViewport(), r };
          e.stopImmediatePropagation();
          return;
        }
      }
      if (e.touches.length === 0) {
        g = null;
        pan1 = null;
        owned = false;
        pinchEnd = Date.now();
        setCanvasMoving("pinch", false);
      }
    };
    const onPointerMove = (e: PointerEvent) => {
      // Keep pointer-based tool layers (e.g. HandLayer) from panning while one-finger zoom is armed/active.
      if (e.pointerType === "touch" && (owned || oneFinger.armed || oneFinger.active)) {
        e.stopImmediatePropagation();
      }
    };
    const swallowClick = (e: MouseEvent) => {
      if (owned || oneFinger.active || Date.now() - pinchEnd < 350) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    };
    const gesture = (e: Event) => e.preventDefault(); // Safari's page pinch (GestureEvent)
    const opts = { capture: true, passive: false } as const;
    window.addEventListener("touchstart", start, opts);
    window.addEventListener("touchmove", move, opts);
    window.addEventListener("touchend", end, opts);
    window.addEventListener("touchcancel", end, true);
    window.addEventListener("pointermove", onPointerMove, true);
    window.addEventListener("click", swallowClick, true);
    window.addEventListener("dblclick", swallowClick, true);
    document.addEventListener("gesturestart", gesture, opts);
    document.addEventListener("gesturechange", gesture, opts);
    return () => {
      if (touchRaf) cancelAnimationFrame(touchRaf);
      pendingVp = null;
      if (owned || oneFinger.active) setCanvasMoving("pinch", false);
      oneFinger.cancel();
      window.removeEventListener("touchstart", start, true);
      window.removeEventListener("touchmove", move, true);
      window.removeEventListener("touchend", end, true);
      window.removeEventListener("touchcancel", end, true);
      window.removeEventListener("pointermove", onPointerMove, true);
      window.removeEventListener("click", swallowClick, true);
      window.removeEventListener("dblclick", swallowClick, true);
      document.removeEventListener("gesturestart", gesture, true);
      document.removeEventListener("gesturechange", gesture, true);
    };
  }, [rf]);
}
