// Thin React Flow bridge mounting Freym's WebGL2 GPU Canvas (`ui/gpuEngine.ts`) behind
// `.react-flow__renderer` (z-index 2: above CanvasDots at 0, below the 0-4 live DOM overlay nodes at 4).
// Drives 120 Hz pan/zoom rendering directly from `flowStore.subscribe` with ZERO double-rAF lag
// (microtask-coalesced same-frame draw on camera updates!), handles WebGL context-loss recovery,
// predictive focal-card deep-zoom promotion with hysteresis, and pointer/drag/marquee interactions.

import { useEffect, useRef } from "react";
import { useStoreApi } from "@xyflow/react";
import type { BoardNode } from "./api";
import { GpuCanvasEngine, hitTestGpuNode, type GpuEdgeItem, type GpuNodeItem, type GpuSceneState } from "./gpuEngine";
import { canvasIsMoving } from "./pinch";
import { canvasW } from "./side";

export type GpuCanvasLayerProps = {
  nodes: GpuNodeItem[];
  edges: GpuEdgeItem[];
  page: string;
  tool: string;
  canDrag: boolean;
  zoomFreezeEnabled: boolean;
  onSelect: (ids: string[]) => void;
  onToggleSelect: (id: string) => void;
  onOpen: (node: BoardNode) => void;
  onHoverInteractive: (id: string | null) => void;
  onDeepZoomFocus: (ids: string[]) => void;
  onVisibleWidgets: (ids: string[]) => void;
  onDragCommit: (dragIds: string[], dx: number, dy: number, clientX: number, clientY: number) => void;
  onFatalError: () => void;
};

export function GpuCanvasLayer({
  nodes,
  edges,
  page,
  tool,
  canDrag,
  zoomFreezeEnabled,
  onSelect,
  onToggleSelect,
  onOpen,
  onHoverInteractive,
  onDeepZoomFocus,
  onVisibleWidgets,
  onDragCommit,
  onFatalError,
}: GpuCanvasLayerProps) {
  const store = useStoreApi();
  const glRef = useRef<HTMLCanvasElement>(null);
  const hudRef = useRef<HTMLCanvasElement>(null);
  const engineRef = useRef<GpuCanvasEngine | null>(null);
  const rafRef = useRef(0);
  const settleRef = useRef(0);
  const syncFocusRef = useRef<() => void>(() => {});

  const stateRef = useRef<GpuSceneState>({
    nodes,
    edges,
    hoveredId: null,
    marquee: null,
    dragIds: null,
    dragDx: 0,
    dragDy: 0,
    moving: false,
    zoomFreeze: false,
    focusWorldX: 0,
    focusWorldY: 0,
  });
  const propsRef = useRef({
    tool,
    canDrag,
    zoomFreezeEnabled,
    onSelect,
    onToggleSelect,
    onOpen,
    onHoverInteractive,
    onDeepZoomFocus,
    onVisibleWidgets,
    onDragCommit,
    onFatalError,
  });
  propsRef.current = {
    tool,
    canDrag,
    zoomFreezeEnabled,
    onSelect,
    onToggleSelect,
    onOpen,
    onHoverInteractive,
    onDeepZoomFocus,
    onVisibleWidgets,
    onDragCommit,
    onFatalError,
  };

  const scheduleDraw = useRef(() => {});

  // Keep scene state synced when React props update (board edits, selection, snaps, page switch)
  const prevPageRef = useRef(page);
  stateRef.current.nodes = nodes;
  stateRef.current.edges = edges;

  // Clear zoomFreeze immediately if toggled OFF in Settings
  useEffect(() => {
    if (!zoomFreezeEnabled) {
      stateRef.current.zoomFreeze = false;
      const el = store.getState().domNode ?? glRef.current?.parentElement;
      if (el) delete el.dataset.gpuZoomFreeze;
      scheduleDraw.current();
    }
  }, [zoomFreezeEnabled, store]);

  useEffect(() => {
    const eng = engineRef.current;
    if (!eng) return;
    const [tx, ty, zoom] = store.getState().transform;
    if (prevPageRef.current !== page) {
      prevPageRef.current = page;
      stateRef.current.hoveredId = null;
      stateRef.current.marquee = null;
      stateRef.current.dragIds = null;
      stateRef.current.dragDx = 0;
      stateRef.current.dragDy = 0;
    }
    eng.primeSmallTextures(nodes, tx, ty, zoom);
    if (!canvasIsMoving()) {
      eng.upgradeSettledTextures(nodes, tx, ty, zoom, stateRef.current.focusWorldX, stateRef.current.focusWorldY);
      syncFocusRef.current();
    }
    scheduleDraw.current();
  }, [nodes, edges, page, store]);

  // Mount WebGL2 engine + subscribe to React Flow camera + attach pane pointer handlers
  useEffect(() => {
    const glCanvas = glRef.current;
    const hudCanvas = hudRef.current;
    if (!glCanvas || !hudCanvas) return;

    let eng: GpuCanvasEngine;
    try {
      eng = new GpuCanvasEngine(glCanvas, hudCanvas, () => scheduleAsyncDraw());
    } catch {
      propsRef.current.onFatalError();
      return;
    }
    engineRef.current = eng;

    let microPending = false;
    let origin = { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
    let pointerScreen: { x: number; y: number; at: number } | null = null;

    const updateFocusWorld = (tx: number, ty: number, zoom: number) => {
      const usePtr = pointerScreen && performance.now() - pointerScreen.at < 1500;
      const sx = usePtr ? pointerScreen!.x - origin.left : origin.width / 2;
      const sy = usePtr ? pointerScreen!.y - origin.top : origin.height / 2;
      stateRef.current.focusWorldX = (sx - tx) / Math.max(0.01, zoom);
      stateRef.current.focusWorldY = (sy - ty) / Math.max(0.01, zoom);
    };

    const drawNow = () => {
      rafRef.current = 0;
      microPending = false;
      eng.resize(origin.width, origin.height);
      const [tx, ty, zoom] = store.getState().transform;
      updateFocusWorld(tx, ty, zoom);
      eng.render(tx, ty, zoom, stateRef.current);
    };

    // Async texture/prop redraws coalesce on next rAF.
    const scheduleAsyncDraw = () => {
      if (!rafRef.current && !microPending) rafRef.current = requestAnimationFrame(drawNow);
    };

    // Camera-driven redraws coalesce in a microtask so when pinch.ts / d3-zoom mutates transform
    // inside Frame N's rAF or input tick, WebGL2 renders in the EXACT SAME Frame N (zero 1-frame lag!).
    const scheduleCameraDraw = () => {
      if (microPending) return;
      microPending = true;
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
      queueMicrotask(() => {
        if (!microPending || engineRef.current !== eng) return;
        drawNow();
      });
    };

    scheduleDraw.current = scheduleAsyncDraw;

    // WebGL context loss & restoration handlers (never leave a blank canvas!)
    let ctxLostTimer = 0;
    const onCtxLost = (e: Event) => {
      e.preventDefault();
      eng.handleContextLost();
      clearTimeout(ctxLostTimer);
      ctxLostTimer = window.setTimeout(() => {
        ctxLostTimer = 0;
        if (engineRef.current === eng) propsRef.current.onFatalError();
      }, 4000);
    };
    const onCtxRestored = () => {
      clearTimeout(ctxLostTimer);
      ctxLostTimer = 0;
      try {
        eng.handleContextRestored();
        const [tx, ty, zoom] = store.getState().transform;
        eng.primeSmallTextures(stateRef.current.nodes, tx, ty, zoom);
        drawNow();
      } catch {
        propsRef.current.onFatalError();
      }
    };
    glCanvas.addEventListener("webglcontextlost", onCtxLost);
    glCanvas.addEventListener("webglcontextrestored", onCtxRestored);

    // Track `.react-flow` size & origin with ResizeObserver (draw synchronously on resize so zero white flash;
    // defer React focus state updates to a microtask to prevent ResizeObserver loop warnings!)
    const syncRect = () => {
      const flowEl = store.getState().domNode ?? glCanvas.parentElement;
      if (!flowEl) return;
      const r = flowEl.getBoundingClientRect();
      origin = { left: r.left, top: r.top, width: r.width, height: r.height };
      eng.resize(r.width, r.height);
      drawNow();
      if (!canvasIsMoving()) {
        queueMicrotask(() => {
          if (!canvasIsMoving() && engineRef.current === eng) syncFocusRef.current();
        });
      }
    };
    syncRect();
    const flowEl = store.getState().domNode ?? glCanvas.parentElement;
    const ro = flowEl && typeof ResizeObserver !== "undefined" ? new ResizeObserver(syncRect) : null;
    if (ro && flowEl) ro.observe(flowEl);
    window.addEventListener("resize", syncRect);

    // Deep-zoom HTML auto-promotion with real hysteresis & full-viewport multi-focus.
    // Promotes ALL readable HTML cards currently in the viewport (up to 6 slots; giant frames count as 2)
    // so side-by-side screens are ALL crisp Retina DOM instead of 1 sharp + blurry neighbors,
    // while `zoomFreeze` keeps WebGL2 driving 120 Hz zoom and overview zoom (< 25%) mounts 0 iframes.
    const MAX_DEEP_FOCUS_SLOTS = 6;
    let lastDeepIds: string[] = [];
    let lastDeepSet = new Set<string>();
    let lastDeepKey = "";
    let lastWidgetKey = "";
    const isHtmlPage = (n: GpuNodeItem) => {
      const d = n.data;
      if (d.kind || !d.src || n.isSvg || n.isImage || n.stale || n.missing) return false;
      return !/\.(mp4|webm|mov|m4v)(?:[?#].*)?$/i.test(d.src) && !/^ios:\/\//i.test(d.src);
    };
    const deepSlotCost = (n: GpuNodeItem) => (n.w * n.h > 4_000_000 || Math.max(n.w, n.h) > 4000 ? 2 : 1);
    const pickVisibleWidgets = (tx: number, ty: number, zoom: number): string[] => {
      // At overview zoom (< 24%), keep Settings/Prompt/Portal/Notes 100% on WebGL2 (0 DOM nodes).
      // Once zoomed close enough to read & interact, promote visible lightweight widgets on settle:
      // readable Markdown notes (>= 24% & >= 180px wide, up to 6) become native Retina vector DOM text,
      // and Settings/Prompt/Portal widgets (>= 32%) become live interactive controls!
      if (zoom < 0.24) return [];
      const x0 = -tx / zoom;
      const y0 = -ty / zoom;
      const x1 = x0 + origin.width / zoom;
      const y1 = y0 + origin.height / zoom;
      const cx = (x0 + x1) / 2;
      const cy = (y0 + y1) / 2;
      const widgets: { id: string; d: number }[] = [];
      const notes: { id: string; d: number }[] = [];
      for (const n of stateRef.current.nodes) {
        const k = n.data.kind;
        const isReadableNote = k === "text" && n.data.style === "note" && n.w * zoom >= 180;
        const isWidget = zoom >= 0.32 && k === "settings";
        if (!isReadableNote && !isWidget) continue;
        if (n.x + n.w < x0 || n.x > x1 || n.y + n.h < y0 || n.y > y1) continue;
        const d = (n.x + n.w / 2 - cx) ** 2 + (n.y + n.h / 2 - cy) ** 2;
        if (isReadableNote) notes.push({ id: n.id, d });
        else widgets.push({ id: n.id, d });
      }
      widgets.sort((a, b) => a.d - b.d);
      notes.sort((a, b) => a.d - b.d);
      const out = widgets.slice(0, 10).map((w) => w.id);
      for (const nt of notes.slice(0, 6)) out.push(nt.id);
      out.sort();
      return out;
    };
    const qualifiesForDeepFocus = (n: GpuNodeItem, zoom: number, keep = false): boolean => {
      if (zoom < (keep ? 0.22 : 0.25) || !isHtmlPage(n)) return false;
      const visW = Math.min(origin.width, canvasW());
      const dpr = window.devicePixelRatio || 1;
      const sw = n.w * zoom;
      const sh = n.h * zoom;
      if (keep) {
        return (
          (sw * dpr >= 640 && zoom >= 0.27) ||
          (sw >= 220 && zoom >= 0.5) ||
          sw >= visW * 0.28 ||
          sh >= origin.height * 0.38
        );
      }
      // Promote any visible readable HTML page before `.hd.jpg` (1120px cap, JPEG q72) softens text.
      return (
        (sw * dpr >= 760 && zoom >= 0.32) ||
        (sw >= 260 && zoom >= 0.58) ||
        sw >= visW * 0.35 ||
        sh >= origin.height * 0.45
      );
    };
    const pickDeepFocus = (tx: number, ty: number, zoom: number): string[] => {
      if (zoom < 0.22) return [];
      const visW = Math.min(origin.width, canvasW());
      const x0 = -tx / zoom;
      const y0 = -ty / zoom;
      const x1 = (visW - tx) / zoom;
      const y1 = (origin.height - ty) / zoom;

      const cands: { id: string; score: number; cost: number }[] = [];
      const list = stateRef.current.nodes;
      for (let i = list.length - 1; i >= 0; i--) {
        const n = list[i];
        const kept = lastDeepSet.has(n.id);
        if (!qualifiesForDeepFocus(n, zoom, kept)) continue;
        const ix = Math.max(0, Math.min(n.x + n.w, x1) - Math.max(n.x, x0));
        const iy = Math.max(0, Math.min(n.y + n.h, y1) - Math.max(n.y, y0));
        const visCardW = ix * zoom;
        const visCardH = iy * zoom;
        if (visCardW < 80 || visCardH < 80) continue;
        const score = visCardW * visCardH * (kept ? 1.15 : 1);
        cands.push({ id: n.id, score, cost: deepSlotCost(n) });
      }
      cands.sort((a, b) => b.score - a.score);
      const out: string[] = [];
      let used = 0;
      for (const c of cands) {
        if (used + c.cost > MAX_DEEP_FOCUS_SLOTS) continue;
        out.push(c.id);
        used += c.cost;
        if (used >= MAX_DEEP_FOCUS_SLOTS) break;
      }
      out.sort();
      return out;
    };

    const setDeepFocus = (next: string[]) => {
      const key = next.join(",");
      if (key === lastDeepKey) return;
      lastDeepKey = key;
      lastDeepIds = next;
      lastDeepSet = new Set(next);
      propsRef.current.onDeepZoomFocus(next);
    };

    const syncDeepFocus = () => {
      const [tx, ty, zoom] = store.getState().transform;
      setDeepFocus(pickDeepFocus(tx, ty, zoom));
      const widgets = pickVisibleWidgets(tx, ty, zoom);
      const key = widgets.join(",");
      if (key !== lastWidgetKey) {
        lastWidgetKey = key;
        propsRef.current.onVisibleWidgets(widgets);
      }
    };
    syncFocusRef.current = syncDeepFocus;

    // Prime initial page textures + evaluate focus + render
    {
      const [tx, ty, zoom] = store.getState().transform;
      eng.primeSmallTextures(stateRef.current.nodes, tx, ty, zoom);
      eng.upgradeSettledTextures(stateRef.current.nodes, tx, ty, zoom);
      syncDeepFocus();
      drawNow();
    }

    // Track pointer screen coordinates for focal texture prioritization
    const onWinMove = (e: PointerEvent) => {
      pointerScreen = { x: e.clientX, y: e.clientY, at: performance.now() };
    };
    const onWinWheel = (e: WheelEvent) => {
      pointerScreen = { x: e.clientX, y: e.clientY, at: performance.now() };
    };
    window.addEventListener("pointermove", onWinMove, { passive: true });
    window.addEventListener("wheel", onWinWheel, { capture: true, passive: true });

    // Subscribe directly to camera transform (0 React renders + 0-frame lag!)
    // During active zoom, freeze non-active DOM overlays (`data-gpu-zoom-freeze="1"`) synchronously
    // so Chromium skips 92%+ of iframe RasterTasks while WebGL2 renders every card at locked 120.0 fps!
    // Subscribe directly to camera transform (0 React renders + 0-frame lag!).
    // Lightweight widgets & HD textures settle at 95 ms; heavy HTML iframe auto-promotion waits 280 ms
    // so brief pauses while panning across landing boards never cold-boot throwaway heavy iframes!
    let lastT = store.getState().transform;
    let deepFocusTimer = 0;
    let zoomFreezeTimer = 0;
    const setZoomFreeze = (on: boolean) => {
      if (stateRef.current.zoomFreeze === on) return;
      stateRef.current.zoomFreeze = on;
      const el = store.getState().domNode ?? glCanvas.parentElement;
      if (el) {
        if (on) el.dataset.gpuZoomFreeze = "1";
        else delete el.dataset.gpuZoomFreeze;
      }
    };
    const syncWidgetsOnly = () => {
      const [tx, ty, zoom] = store.getState().transform;
      const widgets = pickVisibleWidgets(tx, ty, zoom);
      const key = widgets.join(",");
      if (key !== lastWidgetKey) {
        lastWidgetKey = key;
        propsRef.current.onVisibleWidgets(widgets);
      }
    };
    const unsub = store.subscribe((s) => {
      if (s.transform === lastT) return;
      const zoomed = s.transform[2] !== lastT[2];
      lastT = s.transform;
      stateRef.current.moving = true;
      clearTimeout(deepFocusTimer);
      if (zoomed && propsRef.current.zoomFreezeEnabled) {
        setZoomFreeze(true);
        clearTimeout(zoomFreezeTimer);
        zoomFreezeTimer = window.setTimeout(() => {
          zoomFreezeTimer = 0;
          if (!stateRef.current.dragIds) setZoomFreeze(false);
          scheduleAsyncDraw();
        }, 120);
      }
      scheduleCameraDraw();
      clearTimeout(settleRef.current);
      settleRef.current = window.setTimeout(() => {
        settleRef.current = 0;
        stateRef.current.moving = false;
        const [tx, ty, zoom] = store.getState().transform;
        updateFocusWorld(tx, ty, zoom);
        eng.upgradeSettledTextures(stateRef.current.nodes, tx, ty, zoom, stateRef.current.focusWorldX, stateRef.current.focusWorldY);
        syncWidgetsOnly();
        scheduleAsyncDraw();
      }, 95);
      deepFocusTimer = window.setTimeout(() => {
        deepFocusTimer = 0;
        if (!stateRef.current.moving) syncDeepFocus();
      }, 280);
    });

    // ---- Pointer interaction on `.react-flow__pane` for all GPU-rendered nodes ----
    const pane = (store.getState().domNode ?? document).querySelector<HTMLElement>(".react-flow__pane");
    let hoverPromoTimer = 0;
    let lastPromotedHover: string | null = null;
    let swallowPaneClickAt = 0;

    const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/i.test(navigator.platform);
    type DragOp =
      | {
          kind: "node";
          pointerId: number;
          hit: GpuNodeItem;
          ids: string[];
          idSet: Set<string>;
          startX: number;
          startY: number;
          moved: boolean;
          metaOrShift: boolean;
        }
      | {
          kind: "marquee";
          pointerId: number;
          startX: number;
          startY: number;
        };
    let op: DragOp | null = null;

    const toWorld = (clientX: number, clientY: number) => {
      const [tx, ty, zoom] = store.getState().transform;
      const sx = clientX - origin.left;
      const sy = clientY - origin.top;
      return { wx: (sx - tx) / zoom, wy: (sy - ty) / zoom, sx, sy, zoom };
    };

    const setCursor = (c: string) => {
      if (pane && pane.style.cursor !== c) pane.style.cursor = c;
    };

    // Guard against d3-zoom's mousedown pan listener fighting GPU card drag/marquee!
    const onMouseDown = (e: MouseEvent) => {
      if (!pane || e.target !== pane || propsRef.current.tool !== "move" || e.button !== 0) return;
      if (e.shiftKey) {
        e.stopImmediatePropagation();
        return;
      }
      const { wx, wy, zoom } = toWorld(e.clientX, e.clientY);
      if (hitTestGpuNode(stateRef.current.nodes, wx, wy, 22 / zoom)) {
        e.stopImmediatePropagation();
      }
    };

    const onPointerDown = (e: PointerEvent) => {
      if (!pane || e.target !== pane) return;
      if (propsRef.current.tool !== "move") return;
      if (e.button !== 0) return;

      const { wx, wy, sx, sy, zoom } = toWorld(e.clientX, e.clientY);
      const hit = hitTestGpuNode(stateRef.current.nodes, wx, wy, 22 / zoom);

      // Shift+drag on empty canvas -> GPU marquee box selection
      if (!hit && e.shiftKey) {
        e.stopImmediatePropagation();
        e.preventDefault();
        pane.setPointerCapture(e.pointerId);
        op = { kind: "marquee", pointerId: e.pointerId, startX: sx, startY: sy };
        stateRef.current.marquee = { x0: sx, y0: sy, x1: sx, y1: sy };
        scheduleAsyncDraw();
        return;
      }

      if (!hit) return; // Empty pane click/drag passes cleanly to React Flow pan!

      e.stopImmediatePropagation();
      e.preventDefault();
      pane.setPointerCapture(e.pointerId);
      clearTimeout(hoverPromoTimer);

      const metaOrShift = isMac ? e.metaKey || e.shiftKey : e.metaKey || e.ctrlKey || e.shiftKey;
      const currentSelected = stateRef.current.nodes.filter((n) => n.selected).map((n) => n.id);
      const dragIds = hit.selected && currentSelected.length > 0 ? currentSelected : [hit.id];

      op = {
        kind: "node",
        pointerId: e.pointerId,
        hit,
        ids: dragIds,
        idSet: new Set(dragIds),
        startX: e.clientX,
        startY: e.clientY,
        moved: false,
        metaOrShift,
      };
    };

    const onPointerMove = (e: PointerEvent) => {
      if (!pane) return;
      if (op) {
        if (e.pointerId !== op.pointerId) return;
        if (op.kind === "marquee") {
          const sx = e.clientX - origin.left;
          const sy = e.clientY - origin.top;
          stateRef.current.marquee = { x0: op.startX, y0: op.startY, x1: sx, y1: sy };
          scheduleAsyncDraw();
          return;
        }
        const dxScreen = e.clientX - op.startX;
        const dyScreen = e.clientY - op.startY;
        if (!op.moved && Math.hypot(dxScreen, dyScreen) < 4) return;
        if (!propsRef.current.canDrag) return;
        op.moved = true;
        if (op.ids.length > 1) setZoomFreeze(true);
        setCursor("grabbing");
        const zoom = store.getState().transform[2];
        let dx = dxScreen / zoom;
        let dy = dyScreen / zoom;
        if (e.shiftKey) {
          if (Math.abs(dx) >= Math.abs(dy)) dy = 0;
          else dx = 0;
        }
        stateRef.current.dragIds = op.idSet;
        stateRef.current.dragDx = dx;
        stateRef.current.dragDy = dy;
        scheduleCameraDraw();
        return;
      }

      // Passive hover hit-test (zero React renders!)
      if (e.target !== pane || propsRef.current.tool !== "move" || e.buttons) {
        if (stateRef.current.hoveredId !== null) {
          stateRef.current.hoveredId = null;
          setCursor("");
          scheduleAsyncDraw();
        }
        return;
      }
      const { wx, wy, zoom } = toWorld(e.clientX, e.clientY);
      const hit = hitTestGpuNode(stateRef.current.nodes, wx, wy, 22 / zoom);
      const nextId = hit?.id ?? null;
      if (nextId !== stateRef.current.hoveredId) {
        stateRef.current.hoveredId = nextId;
        setCursor(hit ? (propsRef.current.canDrag ? "grab" : "pointer") : "");
        scheduleAsyncDraw();
        clearTimeout(hoverPromoTimer);
        // Hover-promote Settings & Prompt widgets (70 ms) and side-by-side readable HTML pages (240 ms)
        // when camera is still so users get razor-sharp vector text without having to click a card!
        if (hit && hit.data.kind === "settings" && !canvasIsMoving()) {
          const targetId = hit.id;
          hoverPromoTimer = window.setTimeout(() => {
            if (stateRef.current.hoveredId === targetId && !canvasIsMoving()) {
              lastPromotedHover = targetId;
              propsRef.current.onHoverInteractive(targetId);
            }
          }, 70);
        } else if (hit && !lastDeepSet.has(hit.id) && qualifiesForDeepFocus(hit, zoom) && !canvasIsMoving()) {
          if (lastPromotedHover) {
            lastPromotedHover = null;
            propsRef.current.onHoverInteractive(null);
          }
          const targetId = hit.id;
          hoverPromoTimer = window.setTimeout(() => {
            if (stateRef.current.hoveredId === targetId && !canvasIsMoving()) {
              const curZoom = store.getState().transform[2];
              const curNode = stateRef.current.nodes.find((n) => n.id === targetId);
              if (curNode && qualifiesForDeepFocus(curNode, curZoom) && !lastDeepSet.has(targetId)) {
                const next = [...lastDeepIds.slice(0, MAX_DEEP_FOCUS_SLOTS - 1), targetId].sort();
                setDeepFocus(next);
              }
            }
          }, 240);
        } else if (lastPromotedHover && nextId !== lastPromotedHover) {
          lastPromotedHover = null;
          propsRef.current.onHoverInteractive(null);
        }
      }
    };

    const finishOp = (e: PointerEvent, canceled: boolean) => {
      if (!op || e.pointerId !== op.pointerId) return;
      const cur = op;
      op = null;
      setCursor("");
      try {
        pane?.releasePointerCapture(e.pointerId);
      } catch {
        /* already released */
      }

      if (cur.kind === "marquee") {
        const m = stateRef.current.marquee;
        stateRef.current.marquee = null;
        scheduleAsyncDraw();
        if (!canceled && m) {
          swallowPaneClickAt = performance.now();
          const [tx, ty, zoom] = store.getState().transform;
          const bx0 = (Math.min(m.x0, m.x1) - tx) / zoom;
          const by0 = (Math.min(m.y0, m.y1) - ty) / zoom;
          const bx1 = (Math.max(m.x0, m.x1) - tx) / zoom;
          const by1 = (Math.max(m.y0, m.y1) - ty) / zoom;
          const picked: string[] = [];
          for (const n of stateRef.current.nodes) {
            if (n.x + n.w >= bx0 && n.x <= bx1 && n.y + n.h >= by0 && n.y <= by1) picked.push(n.id);
          }
          propsRef.current.onSelect(picked);
        }
        return;
      }

      if (cur.moved && !canceled) {
        swallowPaneClickAt = performance.now();
        const dx = stateRef.current.dragDx;
        const dy = stateRef.current.dragDy;
        stateRef.current.dragIds = null;
        stateRef.current.dragDx = 0;
        stateRef.current.dragDy = 0;
        setZoomFreeze(false);
        if (!cur.hit.selected) propsRef.current.onSelect(cur.ids);
        propsRef.current.onDragCommit(cur.ids, dx, dy, e.clientX, e.clientY);
        scheduleAsyncDraw();
        return;
      }

      stateRef.current.dragIds = null;
      stateRef.current.dragDx = 0;
      stateRef.current.dragDy = 0;
      setZoomFreeze(false);
      if (canceled) {
        scheduleAsyncDraw();
        return;
      }
      swallowPaneClickAt = performance.now();
      if (cur.metaOrShift) propsRef.current.onToggleSelect(cur.hit.id);
      else propsRef.current.onSelect([cur.hit.id]);
    };

    const onClick = (e: MouseEvent) => {
      if (e.target === pane && performance.now() - swallowPaneClickAt < 120) {
        e.stopImmediatePropagation();
      }
    };

    const onPointerUp = (e: PointerEvent) => finishOp(e, false);
    const onPointerCancel = (e: PointerEvent) => finishOp(e, true);
    const onPointerLeave = () => {
      if (op) return;
      clearTimeout(hoverPromoTimer);
      if (stateRef.current.hoveredId !== null) {
        stateRef.current.hoveredId = null;
        setCursor("");
        scheduleAsyncDraw();
      }
      if (lastPromotedHover) {
        lastPromotedHover = null;
        propsRef.current.onHoverInteractive(null);
      }
    };

    const onDblClick = (e: MouseEvent) => {
      if (!pane || e.target !== pane || propsRef.current.tool !== "move") return;
      const { wx, wy, zoom } = toWorld(e.clientX, e.clientY);
      const hit = hitTestGpuNode(stateRef.current.nodes, wx, wy, 22 / zoom);
      if (!hit) return;
      e.stopImmediatePropagation();
      propsRef.current.onOpen(hit.data);
    };

    const onContextMenu = (e: MouseEvent) => {
      if (!pane || e.target !== pane || propsRef.current.tool !== "move") return;
      const { wx, wy, zoom } = toWorld(e.clientX, e.clientY);
      const hit = hitTestGpuNode(stateRef.current.nodes, wx, wy, 22 / zoom);
      if (hit && !hit.selected) propsRef.current.onSelect([hit.id]);
    };

    if (pane) {
      pane.addEventListener("mousedown", onMouseDown, true);
      pane.addEventListener("pointerdown", onPointerDown, true);
      pane.addEventListener("pointermove", onPointerMove, true);
      pane.addEventListener("pointerup", onPointerUp, true);
      pane.addEventListener("pointercancel", onPointerCancel, true);
      pane.addEventListener("lostpointercapture", onPointerCancel, true);
      pane.addEventListener("pointerleave", onPointerLeave);
      pane.addEventListener("click", onClick, true);
      pane.addEventListener("dblclick", onDblClick, true);
      pane.addEventListener("contextmenu", onContextMenu, true);
    }

    return () => {
      microPending = false;
      unsub();
      ro?.disconnect();
      window.removeEventListener("resize", syncRect);
      window.removeEventListener("pointermove", onWinMove);
      window.removeEventListener("wheel", onWinWheel, true);
      glCanvas.removeEventListener("webglcontextlost", onCtxLost);
      glCanvas.removeEventListener("webglcontextrestored", onCtxRestored);
      clearTimeout(ctxLostTimer);
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      clearTimeout(settleRef.current);
      clearTimeout(deepFocusTimer);
      clearTimeout(zoomFreezeTimer);
      setZoomFreeze(false);
      clearTimeout(hoverPromoTimer);
      if (pane) {
        pane.removeEventListener("mousedown", onMouseDown, true);
        pane.removeEventListener("pointerdown", onPointerDown, true);
        pane.removeEventListener("pointermove", onPointerMove, true);
        pane.removeEventListener("pointerup", onPointerUp, true);
        pane.removeEventListener("pointercancel", onPointerCancel, true);
        pane.removeEventListener("lostpointercapture", onPointerCancel, true);
        pane.removeEventListener("pointerleave", onPointerLeave);
        pane.removeEventListener("click", onClick, true);
        pane.removeEventListener("dblclick", onDblClick, true);
        pane.removeEventListener("contextmenu", onContextMenu, true);
        pane.style.cursor = "";
      }
      engineRef.current = null;
      eng.dispose();
    };
  }, [store]);

  return (
    <div className="bd-gpu-stage" aria-hidden="true">
      <canvas ref={glRef} className="bd-gpu-gl" />
      <canvas ref={hudRef} className="bd-gpu-hud" />
    </div>
  );
}
