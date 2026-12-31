
/** The last pages the user used stay live after they are let go. */
export const RECENT_PAGES = 5;

/**
 * Live-iframe size guards against OOM crashes on mobile WebKit (iOS Chrome/Safari) and giant full-scroll strips
 *.
 */
export const MOBILE_MAX_FRAME_SIDE = 4096;
export const MOBILE_MAX_FRAME_AREA = 6_000_000;
export const NOPIC_MAX_SIDE = 8192;
export const NOPIC_MAX_AREA = 16_000_000;
/** Desktop allows up to this many tall/long unsnapped pages to run live at once without a grey placeholder. */
export const NOPIC_LONG_DESKTOP = 3;
/** True when a page node is too large to mount as a live transformed iframe on mobile/touch browsers. */
export const isMobileOversizedFrame = (w: number, h: number): boolean => Math.max(w, h) > MOBILE_MAX_FRAME_SIDE || w * h > MOBILE_MAX_FRAME_AREA;
/** True when an unsnapped page node is too large to auto-boot live on load before its snapshot arrives. */
export const isNopicOversizedFrame = (w: number, h: number): boolean => Math.max(w, h) > NOPIC_MAX_SIDE || w * h > NOPIC_MAX_AREA;

/**
 * Choose which unsnapped/stale HTML pages in view may auto-boot live (nearest the viewport center first).
 * Mobile/touch skips all oversized frames to prevent WebKit OOM crashes; desktop allows up to
 * NOPIC_LONG_DESKTOP (3) long/tall unsnapped pages within the `limit` budget.
 */
export function pickNopicIds(
  candidates: readonly { id: string; w: number; h: number }[],
  opts: { coarse: boolean; limit: number; longDesktopLimit?: number },
): string[] {
  const { coarse, limit, longDesktopLimit = NOPIC_LONG_DESKTOP } = opts;
  const pick: string[] = [];
  let longPicked = 0;
  for (const n of candidates) {
    if (pick.length >= limit) break;
    if (coarse && isMobileOversizedFrame(n.w, n.h)) continue;
    if (isNopicOversizedFrame(n.w, n.h)) {
      if (coarse || longPicked >= longDesktopLimit) continue;
      longPicked++;
    }
    pick.push(n.id);
  }
  return pick;
}

/** Max pixel height per vertical snapshot tile (keeps each decoded RGBA tile <= ~14 MB on iOS WebKit). */
export const TILE_PX_H = 3072;
/** Single-image sharp snapshots cap their longest side here; taller pages use vertical tiles. */
export const MAX_SINGLE_SNAP_SIDE = 8192;
/** Cap total tiles per ultra-tall page so capture & upload stay fast (1440×45000 = 12 tiles). */
export const MAX_SNAP_TILES = 24;

export type TilePlan = {
  count: number;
  /** CSS height of tiles 0..count-2 (last tile gets exact remainder). */
  tileCssH: number;
  /** Device scale for each tile capture. */
  scale: number;
  slices: { index: number; y: number; h: number }[];
};

/**
 * Vertical tile layout for tall HTML/URL pages whose sharp reading scale (up to 2×, max 1120 px wide)
 * would exceed MAX_SINGLE_SNAP_SIDE (8192 px) tall. Returns null for normal-height pages.
 */
export function planSnapTiles(w: number, h: number): TilePlan | null {
  const cw = Math.max(1, Math.round(w));
  const ch = Math.max(1, Math.round(h));
  const wantScale = Math.min(2, 1120 / cw);
  if (ch * wantScale <= MAX_SINGLE_SNAP_SIDE) return null;
  const scale = Math.min(wantScale, (MAX_SNAP_TILES * TILE_PX_H) / ch);
  const tileCssH = Math.max(1, Math.floor(TILE_PX_H / scale));
  const slices: { index: number; y: number; h: number }[] = [];
  for (let y = 0, index = 0; y < ch && index < MAX_SNAP_TILES; y += tileCssH, index++) {
    const remaining = ch - y;
    const isLast = index === MAX_SNAP_TILES - 1 || remaining <= tileCssH;
    slices.push({ index, y, h: isLast ? remaining : tileCssH });
    if (isLast) break;
  }
  if (slices.length < 2) return null;
  return { count: slices.length, tileCssH, scale, slices };
}

export type SnapTilesMeta = { base: string; count: number; tileCssH: number };

/** Parse `/snap/<key>.jpg#tiles=<count>,<tileCssH>` (or `snap/<id>.jpg#tiles=...`), else null. */
export function parseSnapTiles(url: string | null | undefined): SnapTilesMeta | null {
  if (!url) return null;
  const m = /^(.*)#tiles=(\d+),(\d+)$/.exec(url);
  if (!m) return null;
  const count = Number(m[2]);
  const tileCssH = Number(m[3]);
  if (!Number.isInteger(count) || count < 2 || count > MAX_SNAP_TILES || !Number.isInteger(tileCssH) || tileCssH < 1) return null;
  return { base: m[1], count, tileCssH };
}

/** URL of tile `index` from the base small-snap URL (preserves optional `?query` cache-buster). */
export function snapTileUrl(base: string, index: number): string {
  return base.replace(/\.jpg(\?[^#]*)?$/, `.t${index}.jpg$1`);
}

export const VIEW_ON = 10;
export const VIEW_OFF = 14;
/** New pages per step of the admission (ui/autoLive.ts runs a step every ADMIT_MS): no burst of loads. */
export const ADMIT_STEP = 2;
export const ADMIT_MS = 250;
/** Pages whose weight is not known yet (never live in this browser since their file changed) live at once. */
export const UNKNOWN_MAX = 4;
/** Max large-on-screen pages (zoom × span ≥ LIVE_PX) auto-running live at once, nearest the viewport center first. */
export const LARGE_MAX = 4;
/** Max `moving` pages auto-running inside LARGE_MAX when zoomed in to a few boards in focus. */
export const MOVING_MAX = 2;
/** Focus-mode hysteresis: start `moving` auto-play at ≤ FOCUS_ON centered page boards; stop past FOCUS_OFF. */
export const FOCUS_ON = 4;
export const FOCUS_OFF = 6;

/**
 * Effective screen-size span for page auto-live: uses width for desktop/mega-tall cards, and height up to
 * min(2.2×w, 900) so tall phone boards (e.g. 390×844) qualify once zoomed in without triggering on thin strips.
 */
export const pageLargeSpan = (w: number, h: number): number => Math.max(w, Math.min(h, w * 2.2, 900));

/** The page nearest to the middle of the view runs live from this size on screen (its span × zoom), at any weight. */
export const NEAR_PX = 200;

/** The page node nearest to the middle of the view (0 = the middle is in it), large enough on screen; else null. */
export function nearestPage(nodes: readonly { id: string; x: number; y: number; w: number; h: number }[], cx: number, cy: number, zoom: number): string | null {
  let best: { id: string; d: number; c: number } | null = null;
  for (const n of nodes) {
    if (zoom * pageLargeSpan(n.w, n.h) < NEAR_PX) continue;
    // To its nearest edge, not to its centre: a landing of 18,000 px has its centre far below what the user looks at.
    const dx = Math.max(n.x - cx, 0, cx - (n.x + n.w));
    const dy = Math.max(n.y - cy, 0, cy - (n.y + n.h));
    const d = dx * dx + dy * dy;
    const c = (n.x + n.w / 2 - cx) ** 2 + (n.y + n.h / 2 - cy) ** 2;
    if (!best || d < best.d || (d === best.d && c < best.c)) best = { id: n.id, d, c };
  }
  return best?.id ?? null;
}

/** Pages that stay loaded and stand still, at most; of them the very tall or wide ones (`isNopicOversizedFrame`). */
export const PARKED_MAX = 4;
export const PARKED_LARGE_MAX = 2;
/** The last pages the user looked at that stay loaded, stopped, also when they leave the screen (of the ones above). */
export const KEEP_OFF = 2;

/**
 * The stopped pages to keep, newest first: the others go back to their pictures. `used`: the user looked at it or used
 * it. Those come first: a page that ran only because few pages were in view never takes the place of one of them.
 */
export function parkPages(newestFirst: readonly { id: string; large: boolean; used: boolean }[], max = PARKED_MAX, largeMax = PARKED_LARGE_MAX): string[] {
  const out: string[] = [];
  let large = 0;
  for (const p of [...newestFirst.filter((x) => x.used), ...newestFirst.filter((x) => !x.used)]) {
    if (out.length >= max) break;
    if (p.large && ++large > largeMax) continue;
    out.push(p.id);
  }
  return out;
}

/** What a page did when it was live: it kept drawing by itself (a video, a loop, an endless animation), or not. */
export type Weight = "still" | "moving";

/**
 * One step of the admission. `inView`: the page nodes with a picture in view, the nearest to the middle
 * first. Returns the pages that run live because they are few in view: the ones live already that still
 * qualify, plus up to `step` new ones (never more than `unknownMax` of unknown weight at a time).
 */
export function admitStep(o: {
  inView: readonly string[];
  weight: (id: string) => Weight | undefined;
  admitted: readonly string[];
  on?: number;
  off?: number;
  step?: number;
  unknownMax?: number;
}): string[] {
  const { on = VIEW_ON, off = VIEW_OFF, step = ADMIT_STEP, unknownMax = UNKNOWN_MAX } = o;
  const cands = o.inView.filter((id) => o.weight(id) !== "moving");
  if (cands.length > off) return [];
  const had = new Set(o.admitted);
  const keep = cands.filter((id) => had.has(id));
  if (cands.length > on) return keep;
  let unknown = keep.filter((id) => o.weight(id) === undefined).length;
  const out = [...keep];
  let added = 0;
  for (const id of cands) {
    if (added >= step) break;
    if (had.has(id)) continue;
    if (o.weight(id) === undefined) {
      if (unknown >= unknownMax) continue;
      unknown++;
    }
    out.push(id);
    added++;
  }
  return out;
}

/**
 * Pick up to `max` large-on-screen page nodes (nearest the viewport center first) that may auto-run live.
 * Pages known to keep drawing by themselves (`moving`) are skipped at overview zoom; when zoomed in to
 * `focused <= focusOn` page boards (held with hysteresis up to `focusOff` for `admitted` pages), up to
 * `movingMax` nearest `moving` pages may auto-run inside the `max` budget.
 */
export function pickLargeIds(o: {
  inView: readonly string[];
  weight: (id: string) => Weight | undefined;
  focused?: number;
  admitted?: readonly string[];
  max?: number;
  movingMax?: number;
  focusOn?: number;
  focusOff?: number;
}): string[] {
  const { max = LARGE_MAX, movingMax = MOVING_MAX, focusOn = FOCUS_ON, focusOff = FOCUS_OFF } = o;
  const count = o.focused ?? Infinity;
  const canStartMoving = count <= focusOn;
  const canKeepMoving = count <= focusOff;
  const had = o.admitted ? new Set(o.admitted) : null;
  const out: string[] = [];
  let movingCount = 0;
  for (const id of o.inView) {
    if (out.length >= max) break;
    if (o.weight(id) === "moving") {
      if (movingCount >= movingMax) continue;
      if (!canStartMoving && !(canKeepMoving && had?.has(id))) continue;
      movingCount++;
    }
    out.push(id);
  }
  return out;
}

export type LiveWhy = "nopic" | "active" | "selected" | "settings" | "oldpic" | "near" | "large" | "recent" | "view";

/** Why a page node runs live now, or null: it shows its picture. The first reason that holds is named. */
export function pageLiveWhy(o: {
  snap: boolean;
  active: boolean;
  selected: boolean;
  kept?: boolean;
  oldpic?: boolean;
  big: boolean;
  moving?: boolean;
  focus?: boolean;
  near?: boolean;
  recent: boolean;
  view: boolean;
}): LiveWhy | null {
  if (!o.snap) return "nopic";
  if (o.active) return "active";
  if (o.selected) return "selected";
  if (o.kept) return "settings";
  if (o.oldpic) return "oldpic";
  if (o.near) return "near";
  if (o.big && (!o.moving || o.focus)) return "large";
  if (o.recent) return "recent";
  if (o.view && !o.moving) return "view";
  return null;
}

/**
 * The page nodes the user used last, newest first: one selected alone, or double-clicked (a selection of
 * many, a marquee, is not a use). The oldest goes when a new one comes past `max`.
 */
export class RecentPages {
  ids: string[] = [];
  constructor(readonly max = RECENT_PAGES) {}
  /** True when the list changed. */
  touch(id: string): boolean {
    if (this.ids[0] === id) return false;
    this.ids = [id, ...this.ids.filter((x) => x !== id)].slice(0, this.max);
    return true;
  }
  has(id: string): boolean {
    return this.ids.includes(id);
  }
}
