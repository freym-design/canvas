// What a page loaded for its last picture. src/refs.ts reads the text of a page and its CSS, so it does not know a
// file that a script loads: a landing loaded 109 local files and freym watched 33 of them. After an edit in one of the
// other files the old picture stayed as if it was right, and the live page did not load again. The Chrome that makes
// the picture knows each file: its tab tells every address it asks for (src/cdp.ts onRequest), also from the frames
// in the page. The list is next to the pictures, one per look of a page (its file, its size, its own settings):
//   .board/snaps/<20 hex>.loads.json = { v, src, key, files }
// `files`: paths in the folder the page is served from, sorted. `key`: the picture this list came with.
// snapKey (src/snaps.ts) counts those files too, and the server watches them (syncFileWatch).
//
// Only what the page asked for before its picture is in the list. A file that it asks for later (a scroll, a click) is
// not in the picture, so it must not change the picture's name.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { FileNode } from "./store.js";
import { FRAME_PATH, presetSet } from "./snapshot.js";

export type PageLook = Pick<FileNode, "src" | "root" | "w" | "h" | "preset">;
type Loads = { v: 1; src: string; key: string; files: string[] };

/** Files of one page at most: a page that asks for more is no page to look at. */
const MAX_FILES = 500;
export const LOADS_NAME = /^[0-9a-f]{20}\.loads\.json$/;

/** The list's file name for this look of the page. */
export const loadsName = (n: PageLook): string =>
  `${crypto.createHash("sha1").update([n.src, n.root ?? "", `${n.w}x${n.h}`, presetSet(n)].join("|")).digest("hex").slice(0, 20)}.loads.json`;

const cache = new Map<string, { stamp: string; loads: Loads | null }>();

/** The list of this look of the page, or null: no picture was made since freym keeps lists. One stat when it is known. */
export function readLoads(dir: string, n: PageLook): Loads | null {
  const file = path.join(dir, loadsName(n));
  const st = fs.statSync(file, { throwIfNoEntry: false });
  if (!st) return null;
  const stamp = `${st.ino}:${st.mtimeMs}:${st.size}`;
  const hit = cache.get(file);
  if (hit?.stamp === stamp) return hit.loads;
  let loads: Loads | null = null;
  try {
    const o = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<Loads>;
    if (o.v === 1 && Array.isArray(o.files)) loads = { v: 1, src: n.src, key: String(o.key ?? ""), files: o.files.filter((f) => typeof f === "string" && okPath(f)).slice(0, MAX_FILES) };
  } catch {
    /* cut off or not JSON: as if there was none */
  }
  if (cache.size > 5000) cache.clear();
  cache.set(file, { stamp, loads });
  return loads;
}

/** Keep the list. True when the files are not the same as before (the server must watch others). */
export function writeLoads(dir: string, n: PageLook, key: string, files: string[]): boolean {
  const had = readLoads(dir, n);
  const same = had !== null && had.files.join("\n") === files.join("\n");
  if (same && had.key === key) return false;
  const file = path.join(dir, loadsName(n));
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ v: 1, src: n.src, key, files } satisfies Loads));
  fs.renameSync(tmp, file);
  return !same;
}

/** A path in the served folder, never out of it, hidden, or in node_modules (as src/refs.ts has it). */
const okPath = (rel: string) => rel !== "" && !path.isAbsolute(rel) && !rel.split("/").some((s) => s === "" || s.startsWith(".") || s === "node_modules");

/**
 * Collects the files behind the addresses of one page. `base`: the server's origin. `own`: the page's path there
 * (`/<path>`, or `/~<id>/<path>` for a page outside the project: only files of its own folder count).
 */
export function requestList(base: string, own: string) {
  const prefix = /^\/~[^/]+\//.exec(own)?.[0] ?? "/";
  const seen = new Set<string>();
  let any = false;
  const relOf = (pathname: string): string | null => {
    if (!pathname.startsWith(prefix) || pathname === FRAME_PATH || pathname === "/favicon.ico" || (prefix === "/" && pathname.startsWith("/~"))) return null;
    try {
      return decodeURIComponent(pathname.slice(prefix.length));
    } catch {
      return null;
    }
  };
  const self = relOf(own);
  return {
    add(url: string) {
      if (!url.startsWith(`${base}/`)) return;
      let rel: string | null;
      try {
        rel = relOf(new URL(url).pathname);
      } catch {
        return;
      }
      if (rel === null) return;
      any = true;
      if (rel !== self && path.extname(rel) && okPath(rel) && seen.size < MAX_FILES) seen.add(rel);
    },
    /** null: the page itself was not asked for through this list (no warm Chrome): nothing is known. */
    files: (): string[] | null => (any ? [...seen].sort() : null),
  };
}
