// Live AI agent cursor gliding organically over an actively working placeholder or screen
//: one shared requestAnimationFrame loop drives every mounted cursor directly via
// GPU transform (zero per-frame React re-renders), scales inversely with `--inv` so the pointer
// stays a constant crisp screen size at every zoom, and pauses when hidden, out of view or on reduced motion.
import { memo, useEffect, useRef, type CSSProperties } from "react";
import { ViewportPortal, useStore } from "@xyflow/react";
import { createRng, nextCursorSegment, sampleBezier, seedFromId, type AgentCursorInfo, type CursorSegment } from "../src/agent-cursor";

type DriverEntry = {
  el: HTMLDivElement;
  rippleEl: HTMLSpanElement | null;
  w: number;
  h: number;
  anchor?: { x: number; y: number };
  rand: () => number;
  seg: CursorSegment;
  phase: "move" | "pause";
  phaseStart: number;
  /** Subtle micro-drift phase while inspecting/typing during a pause. */
  driftSeed: number;
  tapped: boolean;
  /** Out of view since this time: it stands still, and goes on from there when it comes back. */
  away?: number;
};

const REDUCED_MOTION =
  typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const entries = new Set<DriverEntry>();
let rafId = 0;
/** Around the view, for a label (up to ~215 px, right of its pointer) of a cursor whose zone ends just out of it. */
const VIEW_MARGIN = "240px";

function applyPos(e: DriverEntry, nx: number, ny: number) {
  const px = Math.round(nx * e.w * 10) / 10;
  const py = Math.round(ny * e.h * 10) / 10;
  e.el.style.transform = `translate3d(${px}px, ${py}px, 0)`;
}

function triggerRipple(e: DriverEntry) {
  const r = e.rippleEl;
  if (!r) return;
  r.classList.remove("pop");
  // Force a single cheap reflow on this tiny off-flow span so the CSS keyframe restarts cleanly.
  void r.offsetWidth;
  r.classList.add("pop");
}

function tick(now: number) {
  rafId = 0;
  if (!entries.size || document.hidden) return;
  let moving = false;
  for (const e of entries) {
    if (e.away !== undefined) continue;
    moving = true;
    const elapsed = Math.max(0, now - e.phaseStart);
    if (e.phase === "move") {
      if (elapsed >= e.seg.moveMs) {
        applyPos(e, e.seg.tx, e.seg.ty);
        e.phase = "pause";
        e.phaseStart = now;
        e.tapped = false;
        if (e.seg.tap) {
          e.tapped = true;
          triggerRipple(e);
        }
      } else {
        const pt = sampleBezier(e.seg, elapsed / e.seg.moveMs);
        applyPos(e, pt.x, pt.y);
      }
    } else {
      if (elapsed >= e.seg.pauseMs) {
        e.seg = nextCursorSegment(e.rand, { x: e.seg.tx, y: e.seg.ty }, e.anchor);
        e.phase = "move";
        e.phaseStart = now;
      } else {
        // Gentle 2–3 px breathing/micro-nudge while resting over an element.
        const k = elapsed / 1000;
        const dx = Math.sin(k * 2.4 + e.driftSeed) * (2.5 / Math.max(200, e.w));
        const dy = Math.cos(k * 1.9 + e.driftSeed * 1.3) * (2.5 / Math.max(200, e.h));
        applyPos(e, e.seg.tx + dx, e.seg.ty + dy);
      }
    }
  }
  // All of them are out of view: no frames until one comes back (the observer below starts the loop again).
  if (moving) rafId = requestAnimationFrame(tick);
}

function ensureLoop() {
  if (REDUCED_MOTION || rafId || !entries.size || document.hidden) return;
  rafId = requestAnimationFrame(tick);
}

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    } else if (entries.size) {
      const now = performance.now();
      for (const e of entries) {
        e.phaseStart = now;
        if (e.away !== undefined) e.away = now;
      }
      ensureLoop();
    }
  });
}

export const AgentCursor = memo(function AgentCursor({
  nodeId,
  w,
  h,
  cursor,
}: {
  nodeId: string;
  w: number;
  h: number;
  cursor: AgentCursorInfo;
}) {
  const curRef = useRef<HTMLDivElement>(null);
  const rippleRef = useRef<HTMLSpanElement>(null);
  const entryRef = useRef<DriverEntry | null>(null);

  useEffect(() => {
    const el = curRef.current;
    if (!el) return;
    const seed = seedFromId(nodeId);
    const rand = createRng(seed);
    const start = cursor.anchor
      ? { x: cursor.anchor.x, y: cursor.anchor.y }
      : { x: 0.24 + rand() * 0.44, y: 0.22 + rand() * 0.46 };
    const seg = nextCursorSegment(rand, start, cursor.anchor);
    const entry: DriverEntry = {
      el,
      rippleEl: rippleRef.current,
      w,
      h,
      anchor: cursor.anchor,
      rand,
      seg,
      phase: "move",
      phaseStart: performance.now(),
      driftSeed: (seed % 360) * 0.01745,
      tapped: false,
    };
    entryRef.current = entry;
    applyPos(entry, start.x, start.y);
    if (REDUCED_MOTION) return;
    entries.add(entry);
    ensureLoop();
    // One agent at work kept 60 frames a second running with its cursor far out of view. Its zone is observed,
    // not the pointer: a pointer that waits out of view would never come in.
    const zone = el.parentElement!;
    const seen = new IntersectionObserver(
      (list) => {
        const now = performance.now();
        if (!list[list.length - 1].isIntersecting) entry.away ??= now;
        else if (entry.away !== undefined) {
          entry.phaseStart += now - entry.away;
          entry.away = undefined;
          ensureLoop();
        }
      },
      { root: zone.closest(".react-flow"), rootMargin: VIEW_MARGIN },
    );
    seen.observe(zone);
    return () => {
      seen.disconnect();
      entries.delete(entry);
      if (entryRef.current === entry) entryRef.current = null;
      if (!entries.size && rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };
    // Keep flight continuous when size or anchor updates; those are patched in place below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nodeId]);

  useEffect(() => {
    const e = entryRef.current;
    if (!e) return;
    e.w = w;
    e.h = h;
    e.anchor = cursor.anchor;
    if (REDUCED_MOTION) {
      const pt = cursor.anchor ?? { x: e.seg.sx, y: e.seg.sy };
      applyPos(e, pt.x, pt.y);
    }
  }, [w, h, cursor.anchor?.x, cursor.anchor?.y]);

  return (
    <div className="bd-ai-cur-layer" aria-hidden="true">
      <div ref={curRef} className="bd-ai-cur" data-brand={cursor.brand} style={{ "--c": cursor.color } as CSSProperties}>
        <div className="bd-cursor-in bd-ai-cur-in">
          <span ref={rippleRef} className="bd-ai-cur-ripple" />
          <svg width="18" height="20" viewBox="0 0 18 20" aria-hidden="true">
            <path d="M2 1.6v14.6l3.9-3.5 2.6 5.6 2.4-1.1-2.5-5.5h5.4z" fill="var(--c)" stroke="#fff" strokeWidth="1.5" strokeLinejoin="round" />
          </svg>
          <span className="bd-cursor-label bd-ai-cur-label">
            <span className="bd-ai-cur-dot" />
            {cursor.label}
          </span>
        </div>
      </div>
    </div>
  );
});

/**
 * The cursor of one node, drawn over all nodes. A node is its
 * own stacking context, so in there its pointer and its label went under each node that comes later. Same place as
 * before: a zone as large as the node, that follows it in a drag.
 */
export function NodeAgentCursor({ nodeId, w, h, cursor }: { nodeId: string; w: number; h: number; cursor: AgentCursorInfo }) {
  const x = useStore((s) => s.nodeLookup.get(nodeId)?.internals.positionAbsolute.x ?? 0);
  const y = useStore((s) => s.nodeLookup.get(nodeId)?.internals.positionAbsolute.y ?? 0);
  return (
    <ViewportPortal>
      <div className="bd-ai-cur-canvas-root" aria-hidden="true">
        <div className="bd-ai-cur-zone" style={{ left: x, top: y, width: w, height: h }}>
          <AgentCursor nodeId={nodeId} w={w} h={h} cursor={cursor} />
        </div>
      </div>
    </ViewportPortal>
  );
}

export type CanvasAgentCursorItem = {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  cursor: AgentCursorInfo;
};

/**
 * Board-space AI cursors for working processes without a single target node
 * (empty-canvas comments, general-agent page tasks, terminal jobs, or active terminal sessions).
 */
export const CanvasAgentCursors = memo(function CanvasAgentCursors({ items }: { items: readonly CanvasAgentCursorItem[] }) {
  if (!items.length) return null;
  return (
    <ViewportPortal>
      <div className="bd-ai-cur-canvas-root" aria-hidden="true">
        {items.map((it) => (
          <div key={it.id} className="bd-ai-cur-zone" style={{ left: it.x, top: it.y, width: it.w, height: it.h }}>
            <AgentCursor nodeId={it.id} w={it.w} h={it.h} cursor={it.cursor} />
          </div>
        ))}
      </div>
    </ViewportPortal>
  );
});
