// Saved viewport sanity check: when reopening a board or switching pages, reject any saved
// viewport where no node visibly overlaps the unobstructed canvas area (e.g. a viewport copied
// from far down another page when a page was empty, tucked behind the page list, panned into
// blank space, or orphaned after nodes were moved away) so the canvas auto-fits instead of
// landing on a blank screen.
export type SavedViewport = { x: number; y: number; zoom: number };
export type NodeRect = { x: number; y: number; w: number; h: number };
export type ViewSize = { width: number; height: number };

/** Unobstructed canvas area in screen px (clears the page list on desktop, toolbar, and bottom dock). */
function safeRect(view: ViewSize) {
  const wide = view.width >= 760;
  const left = wide ? 220 : 12;
  const right = view.width - (wide ? 24 : 12);
  const top = 64;
  const bottom = view.height - (wide ? 80 : 88);
  return right > left + 40 && bottom > top + 40
    ? { left, top, right, bottom }
    : { left: 0, top: 0, right: view.width, bottom: view.height };
}

/**
 * True when `vp` is valid and at least one node visibly overlaps the unobstructed canvas area
 * (not off-screen, not a thin edge sliver, and not tucked entirely behind the page list or chrome).
 */
export function viewportShowsAny(
  vp: SavedViewport | null | undefined,
  nodes: readonly NodeRect[],
  view: ViewSize,
): boolean {
  if (!vp || !Number.isFinite(vp.x) || !Number.isFinite(vp.y) || !Number.isFinite(vp.zoom) || vp.zoom <= 0) return false;
  if (!nodes.length || view.width <= 0 || view.height <= 0) return true;
  const safe = safeRect(view);
  return nodes.some((n) => {
    const sx = n.x * vp.zoom + vp.x;
    const sy = n.y * vp.zoom + vp.y;
    const sw = Math.max(n.w || 0, 1) * vp.zoom;
    const sh = Math.max(n.h || 0, 1) * vp.zoom;
    const ox = Math.min(sx + sw, safe.right) - Math.max(sx, safe.left);
    const oy = Math.min(sy + sh, safe.bottom) - Math.max(sy, safe.top);
    const needX = Math.min(24, sw * 0.5);
    const needY = Math.min(24, sh * 0.5);
    return ox >= needX && oy >= needY;
  });
}
