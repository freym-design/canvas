// The pages of this canvas that stay loaded and stand still. A page that ran live and lost its reason (the view moved on, it turned
// out to move by itself) comes here in place of going back to its picture; the oldest goes back when a new one comes.
// The last KEEP_OFF pages the user looked at stay loaded also when they leave the screen (`useKeptPages`: ui/App.tsx
// tells React Flow to draw them), so they are in place when the user comes back.
import { useSyncExternalStore } from "react";
import { KEEP_OFF, parkPages } from "../src/livepages";

/** Runs now → the user looked at it (or used it) since it was loaded; the last one that got its reason comes last. */
const running = new Map<string, boolean>();
let parked: { id: string; large: boolean; used: boolean }[] = [];
/** The pages that stay loaded off the screen, the last one the user looked at first. */
let kept: readonly string[] = [];
/** The page nodes that are off the screen since the view stopped (ui/ViewLive.tsx). */
let off: ReadonlySet<string> = new Set();
const subs = new Set<() => void>();
const subscribe = (f: () => void) => {
  subs.add(f);
  return () => {
    subs.delete(f);
  };
};
const notify = () => {
  for (const f of subs) f();
};
const rekeep = (): boolean => {
  const next = [...[...running].reverse().filter(([, used]) => used).map(([id]) => id), ...parked.filter((p) => p.used).map((p) => p.id)].slice(0, KEEP_OFF);
  if (next.length === kept.length && next.every((id, i) => id === kept[i])) return false;
  kept = next;
  return true;
};

/** This page runs live now; `used`: because the user looks at it or uses it, not only because it is in view. */
export function runPage(id: string, used: boolean) {
  const was = parked.find((p) => p.id === id);
  const now = used || Boolean(running.get(id) ?? was?.used);
  running.delete(id);
  running.set(id, now);
  if (was) parked = parked.filter((p) => p.id !== id);
  if (rekeep()) notify();
}

/** This page has no reason to run any more: it stays loaded, the newest of the stopped ones. */
export function restPage(id: string, large: boolean) {
  const used = running.get(id) ?? parked.find((p) => p.id === id)?.used ?? false;
  running.delete(id);
  const next = [{ id, large, used }, ...parked.filter((p) => p.id !== id)];
  const keep = new Set(parkPages(next));
  parked = next.filter((p) => keep.has(p.id));
  if (rekeep() || keep.size < next.length) notify();
}

/** This page is not loaded any more. */
export function dropPage(id: string) {
  if (!running.delete(id) && !parked.some((p) => p.id === id)) return;
  parked = parked.filter((p) => p.id !== id);
  if (rekeep()) notify();
}

/** The view stopped: the page nodes that are off the screen. */
export function setOffScreen(ids: ReadonlySet<string>) {
  if (ids.size === off.size && [...ids].every((id) => off.has(id))) return;
  off = ids;
  notify();
}
export const isOffScreen = (id: string): boolean => off.has(id);

/** Loaded now, running or stopped: a page with no reason to run stays as it is while this is true. */
export const useLoadedPage = (id: string): boolean => useSyncExternalStore(subscribe, () => running.has(id) || parked.some((p) => p.id === id));
/** This node is off the screen: a page kept there stands still. */
export const useOffScreen = (id: string): boolean => useSyncExternalStore(subscribe, () => off.has(id));
/** The pages that stay loaded when they leave the screen. */
export const useKeptPages = (): readonly string[] => useSyncExternalStore(subscribe, () => kept);
export const useKeptPage = (id: string): boolean => useSyncExternalStore(subscribe, () => kept.includes(id));
