// Few pages in view run live.
// The canvas (ViewLive in ui/App.tsx) gives the page nodes in view each time the view stops moving; this
// module lets them in a few at a time (no burst of loads), never more than a few of unknown weight at once,
// and drops one at once when it turns out to move by itself. Each node reads only its own place in the
// set, so a change re-renders the nodes that came in or went out, not the whole canvas.
import { useSyncExternalStore } from "react";
import { ADMIT_MS, VIEW_ON, admitStep, pickLargeIds, type Weight } from "../src/livepages";
import { onWeightChange, weightOf } from "./pageWeight";

/** A page live this long with no word from its frame counts as still (its frame script did not run). */
const SILENT_MS = 12_000;

let inView: string[] = [];
let admitted: string[] = [];
let admittedSet = new Set<string>();
let largeInView: string[] = [];
let large: string[] = [];
let largeSet = new Set<string>();
let focusedCount = Infinity;
/** The page nearest to the middle of the view, large enough to look at (src/livepages.ts nearestPage). */
let near: string | null = null;
const since = new Map<string, number>();
let moving = false;
let timer = 0;
const subs = new Set<() => void>();
const subscribe = (f: () => void) => {
  subs.add(f);
  return () => {
    subs.delete(f);
  };
};

function weight(id: string): Weight | undefined {
  const w = weightOf(id);
  if (w) return w;
  const t = since.get(id);
  return t !== undefined && Date.now() - t > SILENT_MS ? "still" : undefined;
}

function sameSet(next: readonly string[], prev: ReadonlySet<string>): boolean {
  if (next.length !== prev.size) return false;
  for (const id of next) if (!prev.has(id)) return false;
  return true;
}

function step() {
  clearTimeout(timer);
  timer = 0;
  // While the view moves no page comes in; one that turns out to move by itself goes unless focus mode keeps it.
  // Admit 1 page per step on desktop so heavy iframes never stack shader/script compilation on one frame.
  const next = moving ? admitted.filter((id) => weight(id) !== "moving") : admitStep({ inView, weight, admitted, step: 1 });
  const nextLarge = moving
    ? pickLargeIds({ inView: large, weight, focused: focusedCount, admitted: large })
    : pickLargeIds({ inView: largeInView, weight, focused: focusedCount, admitted: large });
  const viewChanged = !sameSet(next, admittedSet);
  const largeChanged = !sameSet(nextLarge, largeSet);
  const nextSet = viewChanged ? new Set(next) : admittedSet;
  if (viewChanged) {
    const now = Date.now();
    for (const id of next) if (!since.has(id)) since.set(id, now);
    for (const id of [...since.keys()]) if (!nextSet.has(id)) since.delete(id);
    admitted = next;
    admittedSet = nextSet;
  }
  if (largeChanged) {
    large = nextLarge;
    largeSet = new Set(nextLarge);
  }
  if (viewChanged || largeChanged) {
    for (const f of subs) f();
  }
  if (moving) return;
  // More to let in: the step was full, or pages of unknown weight wait for a free place.
  const cands = inView.filter((id) => weight(id) !== "moving");
  if (cands.length <= VIEW_ON && cands.some((id) => !nextSet.has(id))) timer = window.setTimeout(step, ADMIT_MS);
}

onWeightChange(() => {
  if (inView.length || admitted.length || largeInView.length || large.length) step();
});

/** The view moves: no new page starts until it stops (a pan does not load the pages it flies over). */
export function viewMoving() {
  moving = true;
  clearTimeout(timer);
  timer = 0;
}

/** The view stopped: page nodes with a picture in view, nearest the middle first (small ruled, large, centered count). */
export function setInView(ids: string[], largeIds: string[] = [], focused = Infinity, nearId: string | null = null) {
  moving = false;
  if (near !== nearId) {
    near = nearId;
    for (const f of subs) f();
  }
  inView = ids;
  largeInView = largeIds;
  focusedCount = focused;
  step();
}

/** This node runs live because it is one of few still pages in view. */
export const useAutoLive = (id: string): boolean => useSyncExternalStore(subscribe, () => admittedSet.has(id));

/** This node holds one of the capped large-on-screen live slots (nearest center; up to MOVING_MAX in focus). */
export const useLargeLive = (id: string): boolean => useSyncExternalStore(subscribe, () => largeSet.has(id));

/** This node is the page the user looks at: it runs live also when it moves by itself. */
export const useNearLive = (id: string): boolean => useSyncExternalStore(subscribe, () => near === id);
