// What each page did when it was live: it kept drawing by itself («moving»: a playing video, an animation
// loop, an endless CSS animation), or not («still»). A page that moves stays a picture unless the user uses it
// (selected, double-clicked, large on screen, used lately).
//
// The verdict sticks: a page sent back to its picture cannot be measured again. It is kept by the name of
// the node's picture (src/snaps.ts: a hash of the file, its size and the files it uses), so an edit of the
// page gives a new name and the page is measured again. «moving» wins: a later «still» (a video that
// ended) does not undo it. Per viewer and project in localStorage (`board:page-weight:<project>`).
import { useSyncExternalStore } from "react";
import type { Weight } from "../src/livepages";
import { nodeOfWindow, onFrameMessage } from "./frameScroll";

/** Kept names at most (the oldest go first). */
const KEEP = 3000;

let storeKey = "";
let verdicts = new Map<string, Weight>();
/** node id → the name of its picture now. */
let pictureOf = new Map<string, string>();
const subs = new Set<() => void>();

const notify = () => {
  for (const f of subs) f();
};
const subscribe = (f: () => void) => {
  subs.add(f);
  return () => {
    subs.delete(f);
  };
};

/** The name of a picture from its URL ("/snap/<key>.jpg", "#hd" or not). */
export const pictureName = (url: string | undefined): string | undefined => (url ? /\/snap\/([0-9a-f]{20})\.jpg/.exec(url)?.[1] : undefined);

/** Read this project's verdicts (once per canvas). */
export function loadWeights(project: string) {
  const key = `board:page-weight:${project}`;
  if (key === storeKey) return;
  storeKey = key;
  verdicts = new Map();
  try {
    const o = JSON.parse(localStorage.getItem(key) ?? "null") as Record<string, unknown> | null;
    if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) if (v === "still" || v === "moving") verdicts.set(k, v);
  } catch {
    /* no storage, or not JSON */
  }
  notify();
}

/** The nodes' pictures now (the canvas's `snaps`): a node's verdict follows its picture. */
export function setWeightPictures(snaps: Record<string, string>) {
  const next = new Map<string, string>();
  for (const [id, url] of Object.entries(snaps)) {
    const name = pictureName(url);
    if (name) next.set(id, name);
  }
  let same = next.size === pictureOf.size;
  if (same) for (const [id, n] of next) if (pictureOf.get(id) !== n) same = false;
  pictureOf = next;
  if (!same) notify();
}

/** What the page of this node did when it was live, or undefined (never live since its file changed). */
export function weightOf(id: string): Weight | undefined {
  const name = pictureOf.get(id);
  return name ? verdicts.get(name) : undefined;
}

export function onWeightChange(f: () => void): () => void {
  return subscribe(f);
}

/** For the node's `data-weight` (the perf log and the checks read it). */
export const useWeight = (id: string): Weight | undefined => useSyncExternalStore(subscribe, () => weightOf(id));

/** At once: verdicts are few (one per page and file change), and a reload must not lose the last one. */
function save() {
  if (!storeKey) return;
  while (verdicts.size > KEEP) verdicts.delete(verdicts.keys().next().value as string);
  try {
    localStorage.setItem(storeKey, JSON.stringify(Object.fromEntries(verdicts)));
  } catch {
    /* private mode or full */
  }
}

/** Record what a node's page said. «moving» is never undone for the same picture. */
export function setWeight(id: string, moving: boolean) {
  const name = pictureOf.get(id);
  if (!name) return;
  const had = verdicts.get(name);
  const next: Weight = moving ? "moving" : "still";
  if (had === next || had === "moving") return;
  verdicts.delete(name); // the newest last: pruning drops the oldest
  verdicts.set(name, next);
  save();
  notify();
}

/** The node whose frame holds this window (a page inside a node page counts for that node). */
function nodeAbove(w: Window): string | undefined {
  let cur: Window | null = w;
  for (let i = 0; cur && i < 6; i++) {
    const id = nodeOfWindow(cur);
    if (id) return id;
    if (cur === window || cur.parent === cur) return undefined;
    cur = cur.parent;
  }
  return undefined;
}

/** Listen to the frames' «weight» messages (the files origin only: ui/frameScroll.ts checks it). */
export function listenWeights(): () => void {
  return onFrameMessage((d, w) => {
    const m = d as { freym?: unknown; moving?: unknown } | null;
    if (!m || typeof m !== "object" || m.freym !== "weight" || typeof m.moving !== "boolean") return;
    const id = nodeAbove(w);
    if (id) setWeight(id, m.moving);
  });
}
