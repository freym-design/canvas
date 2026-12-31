// The page nodes this tab used last (src/livepages.ts): they stay live after they are let go. One list per
// tab (a reload starts it again). Each node reads only its own place in it, so a new use re-renders the
// node that came in and the one that went out, not the whole canvas.
import { useSyncExternalStore } from "react";
import { RecentPages } from "../src/livepages";

const recent = new RecentPages();
const subs = new Set<() => void>();
const subscribe = (f: () => void) => {
  subs.add(f);
  return () => {
    subs.delete(f);
  };
};

export function touchPage(id: string) {
  if (recent.touch(id)) for (const f of subs) f();
}

export const useRecentPage = (id: string): boolean => useSyncExternalStore(subscribe, () => recent.has(id));
