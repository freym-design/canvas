// The page nodes in view, for the «few pages in view» rule. Inside <ReactFlow>: it reads the view from the store without re-rendering
// the canvas on each pan step, and gives the list only when the view has stopped for SETTLE_MS.
import { useEffect, useRef } from "react";
import { useStoreApi } from "@xyflow/react";
import { LIVE_PX, type BoardNode } from "./api";
import { nearestPage, pageLargeSpan } from "../src/livepages";
import { isPageNode } from "./pinModel";
import { setInView, viewMoving } from "./autoLive";
import { setOffScreen } from "./parkedPages";
import { LOD_FAR } from "./zoomStore";

/** The view must hold still this long before new pages start. */
const SETTLE_MS = 220;
/** Minimum projected screen span (px) for a page to auto-admit into the `view` live pool. */
const AUTO_LIVE_MIN_PX = 140;

/** A page the rule may run: an HTML file of the board (a web address has no frame script: its weight is never known). */
const ruled = (n: BoardNode) => isPageNode(n) && Boolean(n.src) && !/^https?:\/\//i.test(n.src!) && /\.html?(?:[?#].*)?$/i.test(n.src!);

export function ViewLive({ on, largeOnly = false, nodes, page, snaps }: { on: boolean; largeOnly?: boolean; nodes: BoardNode[]; page: string; snaps: Record<string, string> }) {
  const store = useStoreApi();
  const pageList = useRef<BoardNode[]>([]);
  const list = useRef<BoardNode[]>([]);
  const largeList = useRef<BoardNode[]>([]);
  pageList.current = on && !largeOnly ? nodes.filter((n) => n.page === page && isPageNode(n)) : [];
  list.current = on && !largeOnly ? nodes.filter((n) => n.page === page && ruled(n) && snaps[n.id]) : [];
  largeList.current = on ? nodes.filter((n) => n.page === page && isPageNode(n) && snaps[n.id]) : [];

  useEffect(() => {
    if (!on) {
      setInView([], [], Infinity);
      setOffScreen(new Set());
      return;
    }
    let timer = 0;
    const compute = () => {
      timer = 0;
      const { transform, width, height } = store.getState();
      const [tx, ty, z] = transform;
      if (!width || !height || !z) return setInView([], [], Infinity);
      // Hard overview zoom floor (< 12%): keep the entire board on snapshots, zero auto-live iframes.
      if (z < LOD_FAR) {
        if (!largeOnly) setOffScreen(new Set(pageList.current.map((n) => n.id)));
        return setInView([], [], Infinity, null);
      }
      const x0 = -tx / z;
      const y0 = -ty / z;
      const x1 = x0 + width / z;
      const y1 = y0 + height / z;
      const cx = (x0 + x1) / 2;
      const cy = (y0 + y1) / 2;
      const inBox = (n: BoardNode) => n.x < x1 && n.x + n.w > x0 && n.y < y1 && n.y + n.h > y0;
      const centered = (n: BoardNode) => {
        const nx = n.x + n.w / 2;
        const ny = n.y + n.h / 2;
        return nx >= x0 && nx <= x1 && ny >= y0 && ny <= y1;
      };
      const isLarge = (n: BoardNode) => z * pageLargeSpan(n.w, n.h) >= LIVE_PX;
      const isAutoEligible = (n: BoardNode) => z * pageLargeSpan(n.w, n.h) >= AUTO_LIVE_MIN_PX;
      const d = (n: BoardNode) => (n.x + n.w / 2 - cx) ** 2 + (n.y + n.h / 2 - cy) ** 2;
      const focused = largeOnly ? Infinity : pageList.current.reduce((k, n) => k + (centered(n) ? 1 : 0), 0);
      // Large-on-screen pages compete in the capped `large` pool instead of spilling into `view`.
      const seen = largeOnly ? [] : list.current.filter((n) => inBox(n) && !isLarge(n) && isAutoEligible(n)).sort((a, b) => d(a) - d(b)).map((n) => n.id);
      const seenLarge = largeList.current.filter((n) => inBox(n) && isLarge(n)).sort((a, b) => d(a) - d(b)).map((n) => n.id);
      const near = largeOnly ? null : nearestPage(list.current.filter(inBox), cx, cy, z);
      const offIds = largeOnly ? null : new Set(pageList.current.filter((n) => !inBox(n)).map((n) => n.id));
      if (offIds) setOffScreen(offIds);
      setInView(seen, seenLarge, focused, near);
    };
    // Not at once: the first fit of the view comes after the first render, and the count of a view
    // before it would keep its pages live (between VIEW_ON and VIEW_OFF the live ones stay).
    timer = window.setTimeout(compute, SETTLE_MS);
    let last = store.getState();
    const stop = store.subscribe((s) => {
      // The size too: a wider canvas (the sidebar closes) brings pages into view with no move.
      if (s.transform === last.transform && s.width === last.width && s.height === last.height) return;
      last = s;
      viewMoving();
      clearTimeout(timer);
      timer = window.setTimeout(compute, SETTLE_MS);
    });
    return () => {
      stop();
      clearTimeout(timer);
    };
    // The list changes with the board, the page and the pictures: compute again (the ref holds it).
  }, [store, on, largeOnly, nodes, page, snaps]);

  useEffect(
    () => () => {
      setInView([], [], Infinity);
      setOffScreen(new Set());
    },
    [],
  );
  return null;
}
