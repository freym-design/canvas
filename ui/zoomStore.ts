// Shared zoom & selection external stores fed by one React Flow subscriber (ui/zoomVars.tsx).
// Unlike per-node `useStore((s) => s.transform[2] ...)`, zoom subscribers are ONLY notified when
// zoom actually changes (zero calls during pan!), and selection-count subscribers are ONLY notified
// when the number of selected nodes changes (zero calls during pan or zoom!).
import { useSyncExternalStore } from "react";
import { KEPT_PX, LIVE_PX } from "./api";
import { pageLargeSpan } from "../src/livepages";
import { PHONE } from "./phone";

export const LOD_FAR = 0.12;
/** Under this zoom a node's status (the pill its caption starts with) is a dot: the words have no room between two rows. */
export const STATUS_DOT = 0.2;
export const SHARP_AT = 0.6;
export const SHARP_OFF = 0.44;
export const TILE_SHOW_PX = 120;

let zoom = 1;
let zoomInit = false;
let sharpOn = true;
const dprNow = () => (typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1);
const zoomSubs = new Set<() => void>();
const subZoom = (f: () => void) => {
  zoomSubs.add(f);
  return () => {
    zoomSubs.delete(f);
  };
};
export const getZoom = () => zoom;

export function setZoomValue(next: number) {
  if (!(next > 0)) return;
  if (zoomInit && next === zoom) return;
  zoom = next;
  const eff = zoom * dprNow();
  if (!zoomInit) {
    zoomInit = true;
    sharpOn = eff > SHARP_AT;
  } else if (!sharpOn && eff > SHARP_AT) {
    sharpOn = true;
  } else if (sharpOn && eff < SHARP_OFF) {
    sharpOn = false;
  }
  for (const f of zoomSubs) f();
}

let selectedCount = 0;
const selSubs = new Set<() => void>();
const subSel = (f: () => void) => {
  selSubs.add(f);
  return () => {
    selSubs.delete(f);
  };
};

export function setSelectedCount(next: number) {
  if (next === selectedCount) return;
  selectedCount = next;
  for (const f of selSubs) f();
}

/** True when `zoom * span >= px`; zero selector invocations during pan. */
export function useZoomGate(span: number, px: number): boolean {
  return useSyncExternalStore(subZoom, () => zoom * span >= px);
}

/** True when zoomed far out (`zoom < LOD_FAR`); zero calls during pan. */
export function useIsFarLod(): boolean {
  return useSyncExternalStore(subZoom, () => zoom < LOD_FAR);
}

/** True when `selected` is true and this is the ONLY selected node on the canvas; zero calls on pan/zoom. */
export function useIsAloneSelected(active: boolean): boolean {
  return useSyncExternalStore(subSel, () => active && selectedCount === 1);
}

// Bit flags packed into one integer for HtmlNode (1 subscription instead of 8 per node, 0 calls on pan).
export const ZF_BIG = 1;
export const ZF_IMG_BIG = 2;
export const ZF_NEAR_KEPT = 4;
export const ZF_LABELLED = 8;
export const ZF_VIEWABLE = 16;
export const ZF_SHARP = 32;
export const ZF_TILES = 64;
export const ZF_BIG_PAGE = 128;
export const ZF_OVERVIEW = 256;

export function useHtmlZoomMask(w: number, h: number, isPage: boolean, hasTiles: boolean): number {
  const imgThreshold = PHONE ? 220 : LIVE_PX;
  const pageSpan = isPage ? pageLargeSpan(w, h) : 0;
  return useSyncExternalStore(subZoom, () => {
    const z = zoom;
    const sw = z * w;
    let m = 0;
    if (sw >= LIVE_PX) m |= ZF_BIG;
    if (sw >= imgThreshold) m |= ZF_IMG_BIG;
    if (sw >= KEPT_PX) m |= ZF_NEAR_KEPT;
    if (sw >= 56) m |= ZF_LABELLED;
    if (sw >= 120) m |= ZF_VIEWABLE;
    if (sharpOn) m |= ZF_SHARP;
    if (hasTiles && sw >= TILE_SHOW_PX) m |= ZF_TILES;
    if (isPage && z * pageSpan >= LIVE_PX) m |= ZF_BIG_PAGE;
    if (z < LOD_FAR) m |= ZF_OVERVIEW;
    return m;
  });
}
