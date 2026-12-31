// Pictures for `freym serve` (perf-plan Phase 2). Each page, URL, video and image node gets a
// picture in .board/snaps/<hash>.jpg; the canvas shows it and runs a node live only when it
// is selected, double-clicked or large on screen (an image node shows its own file only when it is
// large on screen or the one selected node). The hash covers the src, the size and the content
// hashes (SHA-256) of the file and of the files it refers to, so only real byte edits make a new
// picture (rebuilds that touch mtimes without changing bytes reuse existing pictures). The old
// picture stays on screen until the new one is ready, and a burst of saves makes one capture.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { pageShot, pageShotDual, pageShotTiled, videoShot, imageShot, isPicturedImage, resizeJpeg, hdScale, smallScale, frameUrl, presetSet, presetMore, wantsMotion, type PageShotOptions } from "./snapshot.js";
import { closeSharedChrome } from "./cdp.js";
import { MAX_SNAP_TILES, planSnapTiles } from "./livepages.js";
import { directRefs, mayLoadDynamically } from "./refs.js";
import { LOADS_NAME, loadsName, readLoads, requestList, writeLoads } from "./loads.js";
import { fileSha } from "./filehash.js";
import { isUrl } from "./paths.js";
import { mediaKind } from "./media.js";
import type { FileNode } from "./store.js";

// The files that only a script of the page loads count too: the capture notes each file its
// tab asked for, and the picture's name covers them. So a name is known only after the shot (`capture` returns it).

// Two pictures per node: <key>.jpg at half scale for a far zoom-out (light on a
// phone; the hub's covers), and <key>.hd.jpg, sharp up to the size where the node goes live.
// The URL in the map ends in "#hd" once the sharp one exists (the canvas asks for it only then).
// A node with only the old small picture keeps it and gets its sharp one in the background.
const KEY_VERSION = "1";
/**
 * Headless Chrome's narrowest window (macOS). A page node narrower than this got a 500 px layout in
 * its picture; since then pageShot loads it in a frame of the node's size.
 */
const MIN_WINDOW_W = 500;
export { hdScale, presetSet, presetMore };
const DEBOUNCE_MS = 1200;
/** A capture that failed is tried again after these waits, then at the next change. */
const RETRY_MS = [5000, 20_000, 60_000];
/** Tall tiled pages (e.g. long landings) wait longer after edits so headless Chrome doesn't fight active iteration. */
const TALL_DEBOUNCE_MS = 5000;
/** A quick sync (a board change) skips the nodes that did not change; at the latest after this time one looks at all. */
const FULL_SYNC_MS = 60_000;
/** Process-wide concurrent capture limit across all projects in the daemon (uses 2 tabs in the 1 warm Chrome pool, leaving 1 tab for comments). */
const GLOBAL_WORKERS = 2;
const globalWorkerLimit = () => GLOBAL_WORKERS;
const activeSnaps = new Set<Snaps>();
/** Process-wide in-flight deduplication keyed by `<resolvedSnapsDir>\0<snapKey>`. */
const inFlightByKey = new Map<string, Promise<boolean>>();
let globalRunning = 0;
/** Between two looks at the pages with no list (`Snaps.learn`). */
const LEARN_MS = 3000;

/**
  * Coalesce concurrent captures of the same `(dir, key)`, so two never photograph the same dirty screen twice.
 */
export async function runSnapKey(
  dir: string,
  key: string,
  work: () => Promise<boolean>,
  signal?: AbortSignal,
): Promise<boolean> {
  const id = `${path.resolve(dir)}\0${key}`;
  while (true) {
    const existing = inFlightByKey.get(id);
    if (!existing) break;
    const ok = signal
      ? await new Promise<boolean>((resolve) => {
          if (signal.aborted) return resolve(false);
          const onAbort = () => resolve(false);
          signal.addEventListener("abort", onAbort, { once: true });
          void existing
            .catch(() => false)
            .then((v) => {
              signal.removeEventListener("abort", onAbort);
              resolve(signal.aborted ? false : v);
            });
        })
      : await existing.catch(() => false);
    if (ok) return true;
    if (signal?.aborted) return false;
  }
  if (signal?.aborted) return false;
  const p = work().catch(() => false);
  inFlightByKey.set(id, p);
  try {
    return await p;
  } finally {
    if (inFlightByKey.get(id) === p) inFlightByKey.delete(id);
  }
}


function pumpGlobal() {
  while (globalRunning < globalWorkerLimit()) {
    let best: Snaps | null = null;
    let bestPrio = -Infinity;
    for (const s of activeSnaps) {
      const p = s.topPriority();
      if (p === null) {
        activeSnaps.delete(s);
        continue;
      }
      if (p > bestPrio) {
        bestPrio = p;
        best = s;
      }
    }
    if (!best) break;
    if (!best.startNext()) break;
  }
}
const NAME = /^[0-9a-f]{20}(?:\.hd|\.t\d{1,2})?\.jpg$/;
const TILES_META = /^[0-9a-f]{20}\.tiles\.json$/;

/** Read and verify cached vertical tiles (`<key>.tiles.json` + `<key>.t0..t<N-1>.jpg`) for `key`, else null. */
export function readSnapTiles(dir: string, key: string): { count: number; tileCssH: number; files: string[] } | null {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, `${key}.tiles.json`), "utf8")) as { count?: unknown; tileCssH?: unknown };
    const count = Number(raw?.count);
    const tileCssH = Number(raw?.tileCssH);
    if (!Number.isInteger(count) || count < 2 || count > MAX_SNAP_TILES || !Number.isInteger(tileCssH) || tileCssH < 1) return null;
    const files: string[] = [];
    for (let i = 0; i < count; i++) {
      const f = path.join(dir, `${key}.t${i}.jpg`);
      if (!fs.existsSync(f)) return null;
      files.push(f);
    }
    return { count, tileCssH, files };
  } catch {
    return null;
  }
}
// Image files that get pictures: png/jpg/webp/avif get small + sharp
// JPEGs with sips (no Chrome); gif, svg and web URLs stay their own picture.

type SnapNode = Pick<FileNode, "id" | "src" | "root" | "w" | "h" | "page" | "preset" | "meta">;

const enc = (p: string) => p.split("/").map(encodeURIComponent).join("/");

/** The folder a node's file is served from: the project, or the node's own root. */
export function nodeRoot(projectRoot: string, n: Pick<FileNode, "src" | "root">): string {
  return path.isAbsolute(n.src) ? (n.root ?? path.dirname(n.src)) : projectRoot;
}

/** The absolute file of a local node (null for a URL or a node with no file yet). */
export function nodeFile(projectRoot: string, n: Pick<FileNode, "src">): string | null {
  if (!n.src || isUrl(n.src)) return null;
  return path.isAbsolute(n.src) ? n.src : path.join(projectRoot, n.src);
}

/** The path of a node on the artifact server (the canvas builds the same URL in ui/HtmlNode.tsx). */
export function artifactPath(n: Pick<FileNode, "id" | "src" | "root">): string {
  if (isUrl(n.src)) return n.src;
  if (!path.isAbsolute(n.src)) return "/" + enc(n.src);
  const root = n.root ?? path.dirname(n.src);
  return `/~${n.id}/${enc(path.relative(root, n.src).split(path.sep).join("/"))}`;
}

/**
 * The name of a node's picture in .board/snaps (without .jpg), or null when it has none:
 * the hash of the src, the size and the content hashes of the file, of the files it refers to and of the files it
 * loaded for its last picture (`loads`: another list than the kept one). A page that loads nothing more than its text
 * names has the same name as. The hub uses it to find a node's picture without a capture.
 */
export function snapKey(projectRoot: string, n: SnapNode, framed = true, loads?: string[]): string | null {
  if (!n.src) return null;
  const kind = mediaKind(n.src);
  // A gif, an svg or an image from the web is its own picture.
  if (kind === "image" && !isPicturedImage(n.src)) return null;
  const parts = [KEY_VERSION, n.src, n.root ?? "", `${n.w}x${n.h}`];
  // A video's picture is a typical early frame now, not frame 0 (videoShot): made once again.
  if (kind === "video") parts.push("frame:typical");
  // An image's pictures are copies of its file made with sips (imageShot), not a capture.
  if (kind === "image") parts.push("image:sips");
  // A page of the project narrower than Chrome's narrowest window: pictured in a frame of its own
  // size now (pageShot), made once again. `framed` false = the key of its picture from before.
  if (framed && !kind && !isUrl(n.src) && n.w < MIN_WINDOW_W) parts.push("frame:node-size");
  // Tall HTML/URL pages capture crisp vertical tiles + overview (`#tiles=N,H`); `framed` false keeps any older monolithic picture while tiling.
  if (framed && !kind && planSnapTiles(n.w, n.h)) parts.push("tiles:v1");
  // A URL node narrower than 500 px: pictured via CDP mobile emulation now.
  if (framed && !kind && isUrl(n.src) && n.w < MIN_WINDOW_W) parts.push("cdp:mobile");
  // A settings clone: its own values make its picture, so two clones get two pictures.
  const set = presetSet(n);
  if (set) parts.push(`preset:${set}`);
  if (isUrl(n.src)) {
    parts.push(new Date().toISOString().slice(0, 10)); // a site is captured again once a day
  } else {
    const file = nodeFile(projectRoot, n)!;
    const sha = fileSha(file);
    if (!sha) return null; // a missing file has no picture
    parts.push(sha);
    if (!kind) {
      const root = nodeRoot(projectRoot, n);
      const near = new Set(directRefs(file, root));
      const more = framed ? (loads ?? readLoads(path.join(projectRoot, ".board", "snaps"), n)?.files ?? []) : [];
      for (const r of [...near, ...more.map((f) => path.join(root, f)).filter((f) => !near.has(f))]) {
        const rSha = fileSha(r);
        if (rSha) parts.push(r, rSha);
      }
    }
  }
  return crypto.createHash("sha1").update(parts.join("|")).digest("hex").slice(0, 20);
}

/** The files a page loaded for its last picture, there or not (the server's watch). */
export function loadedRefs(projectRoot: string, n: SnapNode): string[] {
  if (mediaKind(n.src) !== null || !nodeFile(projectRoot, n)) return [];
  const root = nodeRoot(projectRoot, n);
  return (readLoads(path.join(projectRoot, ".board", "snaps"), n)?.files ?? []).map((f) => path.join(root, f));
}

/** Was this file written at `t0` (ms) or after it? */
const touchedSince = (abs: string, t0: number): boolean => {
  const st = fs.statSync(abs, { throwIfNoEntry: false });
  return st !== undefined && Math.max(st.mtimeMs, st.ctimeMs) >= t0;
};

export class Snaps {
  readonly dir: string;
  /** id → "/snap/<key>.jpg": the last good picture of each node. */
  private current = new Map<string, string>();
  /** id → the picture the node needs now and does not have yet. */
  private wanted = new Map<string, { key: string; node: SnapNode }>();
  /** id → the key a page's picture must have now (pages and sites: their layout follows the size and the file). */
  private keyNow = new Map<string, string>();
  /** id → what the node was when it had its final picture: a quick sync skips it while it is the same. */
  private settled = new Map<string, string>();
  private fullAt = 0;
  private staleSeen = "";
  private timers = new Map<string, NodeJS.Timeout>();
  private queue: string[] = [];
  private inFlight = new Map<string, string>();
  /** Higher runs first (the server puts the page open in the canvas first). */
  priority: (n: SnapNode) => number = () => 0;
  /** A page loaded other files than the last time: the server watches them from now on. */
  onLoads: () => void = () => {};
  /** id → a page with a picture and no list of what it loaded (`learn`). */
  private unlisted = new Map<string, { key: string; node: SnapNode }>();
  /** The pictures whose page was already asked for its list: a page that gives none is not asked again and again. */
  private asked = new Set<string>();
  /** Can the page of this picture load more than its text names? (It reads the file: once per picture.) */
  private loadsMore = new Map<string, boolean>();
  private learnTimer: NodeJS.Timeout | null = null;
  private learning = false;

  /** The pages whose last capture failed: for which key, and how many times it was tried again. */
  private failed = new Map<string, { key: string; n: number }>();

  constructor(
    private projectRoot: string,
    private artifactBase: () => string,
    private onChange: () => void,
    private log: (line: string) => void = () => {},
  ) {
    this.dir = path.join(projectRoot, ".board", "snaps");
    fs.mkdirSync(this.dir, { recursive: true });
  }

  map(): Record<string, string> {
    return Object.fromEntries(this.current);
  }

  /**
   * The pages whose picture on screen is not of their file and size now (a resize, an edit, a failed
   * capture): the canvas runs them live until the new picture comes, never the old layout. Images and videos are not
   * here: their old picture has the right content.
   */
  stale(): string[] {
    const out: string[] = [];
    for (const [id, key] of this.keyNow) {
      const url = this.current.get(id);
      if (url && /\/snap\/([0-9a-f]{20})\.jpg/.exec(url)?.[1] !== key) out.push(id);
    }
    return out.sort();
  }

  /** True once when the stale list changed since the last call. */
  private staleChanged(): boolean {
    const now = this.stale().join(",");
    if (now === this.staleSeen) return false;
    this.staleSeen = now;
    return true;
  }

  /** Pending captures (for tests and the log). */
  get busy(): number {
    return this.wanted.size;
  }

  private key(n: SnapNode): string | null {
    return snapKey(this.projectRoot, n);
  }

  /**
   * Bring the pictures in line with the board: reuse a picture on disk, or queue a capture. `quick` (the board
   * changed, no file did): a node that has its final picture and did not change is skipped. A key reads the state of
   * each file of the node, so one moved node cost a look at the files of all 229 nodes, 90 ms. A file
   * change always comes with a full sync (server.ts resnap).
   */
  sync(nodes: SnapNode[], quick = false) {
    let changed = false;
    if (quick && Date.now() - this.fullAt >= FULL_SYNC_MS) quick = false;
    if (!quick) {
      this.settled.clear();
      this.fullAt = Date.now();
    }
    const ids = new Set(nodes.map((n) => n.id));
    for (const id of [...this.settled.keys()]) if (!ids.has(id)) this.settled.delete(id);
    for (const id of [...this.current.keys()]) {
      if (!ids.has(id)) {
        changed = this.current.delete(id) || changed;
      }
    }
    for (const id of [...this.keyNow.keys()]) if (!ids.has(id)) this.keyNow.delete(id);
    for (const id of [...this.unlisted.keys()]) if (!ids.has(id)) this.unlisted.delete(id);
    for (const id of [...this.wanted.keys()]) {
      if (!ids.has(id)) {
        this.wanted.delete(id);
        this.failed.delete(id);
        clearTimeout(this.timers.get(id));
        this.timers.delete(id);
      }
    }
    for (const n of nodes) {
      const same = JSON.stringify([n.src, n.root, n.w, n.h, n.preset, n.meta]);
      if (this.settled.get(n.id) === same) continue;
      this.settled.delete(n.id);
      const key = this.key(n);
      if (!key) {
        changed = this.current.delete(n.id) || changed;
        this.wanted.delete(n.id);
        this.keyNow.delete(n.id);
        continue;
      }
      if (mediaKind(n.src) === null) this.keyNow.set(n.id, key);
      else this.keyNow.delete(n.id);
      const url = this.url(key);
      const hasSharp = url.endsWith("#hd") || url.includes("#tiles=");
      if (this.hasList(n, key)) this.unlisted.delete(n.id);
      else this.unlisted.set(n.id, { key, node: n });
      if (this.current.get(n.id) === url && hasSharp) {
        this.wanted.delete(n.id);
        this.settled.set(n.id, same);
        continue;
      }
      if (fs.existsSync(path.join(this.dir, `${key}.jpg`))) {
        if (this.current.get(n.id) !== url) {
          this.current.set(n.id, url);
          changed = true;
        }
        if (hasSharp) this.wanted.delete(n.id);
        else if (this.wanted.get(n.id)?.key !== key) {
          // The small one from before the sharp pictures: make the sharp one, when the queue is free.
          this.wanted.set(n.id, { key, node: n });
          this.schedule(n.id, DEBOUNCE_MS);
        }
        continue;
      }
      if (!this.current.has(n.id)) {
        // Its picture from before the frame (snapKey) stays on screen until the new one is ready, so the node does not
        // run live meanwhile.
        const old = snapKey(this.projectRoot, n, false);
        if (old && old !== key && fs.existsSync(path.join(this.dir, `${old}.jpg`))) {
          this.current.set(n.id, this.url(old));
          changed = true;
        }
      }
      const want = this.wanted.get(n.id);
      if (want?.key === key) {
        want.node = n;
        continue;
      }
      this.wanted.set(n.id, { key, node: n });
      // A node that already shows a picture waits for edits to settle (tall tiled pages wait longer so headless Chrome
      // doesn't contend with the live browser tab during active iteration); a brand-new node with no picture starts now.
      const waitMs = !this.current.has(n.id) ? 0 : planSnapTiles(n.w, n.h) ? TALL_DEBOUNCE_MS : DEBOUNCE_MS;
      this.schedule(n.id, waitMs);
    }
    if (this.staleChanged()) changed = true;
    if (changed) this.onChange();
    this.learnSoon();
  }

  /** Is the list of what this page loads the one of this picture? (A page that can load nothing more needs none.) */
  private hasList(n: SnapNode, key: string): boolean {
    if (mediaKind(n.src) !== null || isUrl(n.src) || this.asked.has(key)) return true;
    if (readLoads(this.dir, n)?.key === key) return true;
    let more = this.loadsMore.get(key);
    if (more === undefined) {
      const file = nodeFile(this.projectRoot, n)!;
      more = mayLoadDynamically(file, directRefs(file, nodeRoot(this.projectRoot, n)).map((real) => ({ real })));
      if (this.loadsMore.size > 5000) this.loadsMore.clear();
      this.loadsMore.set(key, more);
    }
    return !more;
  }

  /**
   * A page with a picture and no list: nobody knows whether
   * the picture is old. Such pages of the open page get a new picture, one at a time and only while no other picture
   * waits; the one they have stays on screen until then.
   */
  private learnSoon() {
    if (this.learnTimer || this.learning || !this.unlisted.size) return;
    this.learnTimer = setTimeout(() => {
      this.learnTimer = null;
      void this.learn();
    }, LEARN_MS);
    this.learnTimer.unref();
  }

  private async learn() {
    const next = [...this.unlisted.values()].filter((u) => this.priority(u.node) >= 2).sort((a, b) => this.priority(b.node) - this.priority(a.node))[0];
    if (!next) return; // none on the open page: again at the next sync or page
    if (globalRunning || this.wanted.has(next.node.id)) return this.learnSoon();
    const { node, key } = next;
    this.unlisted.delete(node.id);
    this.asked.add(key);
    this.learning = true;
    globalRunning++;
    try {
      const got = await this.capture(node, key, true).catch(() => null);
      if (got && this.keyNow.get(node.id) === key) this.took(node.id, got);
    } finally {
      this.learning = false;
      globalRunning--;
      pumpGlobal();
      this.learnSoon();
    }
  }

  /** The node's picture is this one now. */
  private took(id: string, key: string) {
    if (this.keyNow.has(id)) this.keyNow.set(id, key);
    this.current.set(id, this.url(key));
    this.staleChanged();
    this.onChange();
  }

  private schedule(id: string, ms: number): NodeJS.Timeout {
    clearTimeout(this.timers.get(id));
    const timer = setTimeout(() => {
      this.timers.delete(id);
      if (!this.queue.includes(id)) this.queue.push(id);
      activeSnaps.add(this);
      pumpGlobal();
    }, ms);
    this.timers.set(id, timer);
    return timer;
  }

  /**
   * The capture of a page failed: once more after a while. The canvas shows no old picture (live pages B), so
   * such a page past the live places stood as a box until the next change of the board. False: that was the last try.
   */
  private again(id: string, want: { key: string; node: SnapNode }): boolean {
    if (mediaKind(want.node.src) !== null) return false;
    const was = this.failed.get(id);
    const n = was?.key === want.key ? was.n : 0;
    if (n >= RETRY_MS.length) return false;
    this.failed.set(id, { key: want.key, n: n + 1 });
    this.schedule(id, RETRY_MS[n]).unref();
    return true;
  }

  /** Re-sort queued captures after viewport/inView priority changes. */
  reprioritize() {
    this.learnSoon();
    if (!this.queue.length) return;
    activeSnaps.add(this);
    pumpGlobal();
  }

  /**
   * When a user opens a page (`/api/view`) and visible nodes still have no picture
   * (e.g. an earlier capture exhausted retries or missed a board event), clear their failed mark
   * and immediately schedule them so they never stay as blank grey boxes forever.
   */
  retryMissing(nodes: SnapNode[], ids: Iterable<string>) {
    let added = false;
    const wantIds = new Set(ids);
    for (const n of nodes) {
      if (!wantIds.has(n.id)) continue;
      if (this.current.has(n.id) || this.inFlight.has(n.id) || this.wanted.has(n.id)) continue;
      const key = this.key(n);
      if (!key) continue;
      if (fs.existsSync(path.join(this.dir, `${key}.jpg`))) {
        this.took(n.id, key);
        continue;
      }
      this.failed.delete(n.id);
      this.settled.delete(n.id);
      this.wanted.set(n.id, { key, node: n });
      this.schedule(n.id, 0);
      added = true;
    }
    if (added) {
      activeSnaps.add(this);
      pumpGlobal();
    }
  }

  /** Effective priority: viewport/page priority first, then missing snapshots before stale re-captures and #hd upgrades. */
  private itemPriority(id: string): number {
    const w = this.wanted.get(id);
    if (!w) return -Infinity;
    const base = this.priority(w.node) * 4;
    const cur = this.current.get(id);
    const urgency = !cur ? 2 : /\/snap\/([0-9a-f]{20})\.jpg/.exec(cur)?.[1] !== w.key ? 1 : 0;
    return base + urgency;
  }

  /** Highest priority among runnable queued captures on this project, or null when empty. */
  topPriority(): number | null {
    let max: number | null = null;
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const id = this.queue[i];
      const want = this.wanted.get(id);
      if (!want || this.inFlight.get(id) === want.key) {
        this.queue.splice(i, 1);
        continue;
      }
      const p = this.itemPriority(id);
      if (max === null || p > max) max = p;
    }
    return max;
  }

  /** Start the highest-priority capture on this project under the process-wide worker cap. */
  startNext(): boolean {
    this.queue.sort((a, b) => this.itemPriority(b) - this.itemPriority(a));
    while (this.queue.length) {
      const id = this.queue.shift()!;
      const want = this.wanted.get(id);
      if (!want || this.inFlight.get(id) === want.key) continue;
      globalRunning++;
      this.inFlight.set(id, want.key);
      let watchdog: NodeJS.Timeout | undefined;
      const timed = Promise.race([
        this.capture(want.node, want.key),
        new Promise<null>((resolve) => {
          watchdog = setTimeout(() => {
            this.log(`freym: capture watchdog fired for ${id} after 90s; resetting shared Chrome`);
            void closeSharedChrome(false);
            resolve(null);
          }, 90_000);
          watchdog.unref();
        }),
      ]);
      void timed
        .catch(() => null)
        .then((got) => {
          if (watchdog) clearTimeout(watchdog);
          globalRunning = Math.max(0, globalRunning - 1);
          this.inFlight.delete(id);
          const now = this.wanted.get(id);
          // `got`: the name after the shot (its list of files is known now). A sync during the shot can want it already.
          if (now && (now.key === want.key || now.key === got) && (got || !this.again(id, now))) {
            this.wanted.delete(id);
            if (got) {
              this.failed.delete(id);
              this.unlisted.delete(id);
              this.took(id, got);
            } else {
              this.log(`freym: no picture for ${id} (the capture failed; the next change tries again)`);
            }
          }
          pumpGlobal();
        });
      return true;
    }
    return false;
  }

  /** The map's URL for a picture: "#tiles=N,H" for tall tiled pages, "#hd" once its sharp copy is on disk. */
  private url(key: string): string {
    const tiles = readSnapTiles(this.dir, key);
    if (tiles) return `/snap/${key}.jpg#tiles=${tiles.count},${tiles.tileCssH}`;
    return fs.existsSync(path.join(this.dir, `${key}.hd.jpg`)) ? `/snap/${key}.jpg#hd` : `/snap/${key}.jpg`;
  }

  /**
   * Make the picture. Returns its name, or null when that failed: `key`, or the name with the files that the page
   * loaded in this shot. `fresh`: also when the picture is there (`learn`).
   */
  private async capture(n: SnapNode, key: string, fresh = false): Promise<string | null> {
    const file = mediaKind(n.src) === null ? nodeFile(this.projectRoot, n) : null;
    const list = file ? requestList(this.artifactBase(), artifactPath(n)) : null;
    const t0 = Date.now();
    let name = key;
    /** The name for the picture that was just made; the list goes to the disk. */
    const settle = () => {
      const files = list?.files();
      if (!file || !files) return;
      const root = nodeRoot(this.projectRoot, n);
      // A file that changed since the page began to load: the shot can show the old one, so it must not get the name of
      // the new one. It keeps the old name, and the next sync asks for the picture once again.
      const during = [file, ...directRefs(file, root), ...files.map((f) => path.join(root, f))].some((f) => touchedSince(f, t0));
      if (!during) name = snapKey(this.projectRoot, n, true, files) ?? key;
      if (writeLoads(this.dir, n, name, files)) this.onLoads();
    };
    const ok = await runSnapKey(this.dir, key, async () => {
      const final = path.join(this.dir, `${key}.jpg`);
      const finalHd = path.join(this.dir, `${key}.hd.jpg`);
      const kind = mediaKind(n.src);
      const tilePlan = !kind ? planSnapTiles(n.w, n.h) : null;
      if (fresh) {
        /* made again */
      } else if (tilePlan) {
        if (fs.existsSync(final) && readSnapTiles(this.dir, key)) return true;
      } else if (fs.existsSync(final) && fs.existsSync(finalHd)) {
        return true; // another node made it
      }
      const tmp = path.join(this.dir, `${key}.${n.id}.tmp.jpg`);
      const tmpHd = path.join(this.dir, `${key}.${n.id}.tmp.hd.jpg`);
      const s = hdScale(n.w, n.h);
      const smallS = smallScale(n.w, n.h);
      if (kind === "image") {
        // Both from the file: the sharp one up to the size where the node shows its file, the small
        // one at half the node's size (capped for very tall nodes). The longest side, so a node w x h gets n.w * scale px wide.
        const file = nodeFile(this.projectRoot, n)!;
        const side = Math.max(n.w, n.h);
        const ok = (await imageShot(file, side * s, tmpHd)) && fs.existsSync(tmpHd) && (await imageShot(tmpHd, side * smallS, tmp)) && fs.existsSync(tmp);
        if (ok) {
          fs.renameSync(tmpHd, finalHd);
          fs.renameSync(tmp, final);
          return true;
        }
        fs.rmSync(tmp, { force: true });
        fs.rmSync(tmpHd, { force: true });
        return false;
      }
      const urlTarget = isUrl(n.src) ? n.src : frameUrl(this.artifactBase(), artifactPath(n), n.w, n.h, presetMore(n));
      const shotOpts: PageShotOptions = isUrl(n.src)
        ? {
            mobile: n.w < MIN_WINDOW_W,
          }
        : list
          ? { onRequest: list.add, motion: wantsMotion(file) }
          : {};
      if (tilePlan) {
        const tmpTile = (i: number) => path.join(this.dir, `${key}.${n.id}.tmp.t${i}.jpg`);
        const tmpMeta = path.join(this.dir, `${key}.${n.id}.tmp.tiles.json`);
        const tiled = await pageShotTiled(urlTarget, n.w, n.h, tmp, tmpTile, undefined, shotOpts);
        if (tiled) {
          settle();
          for (let i = 0; i < tiled.count; i++) fs.renameSync(tmpTile(i), path.join(this.dir, `${name}.t${i}.jpg`));
          fs.writeFileSync(tmpMeta, JSON.stringify({ count: tiled.count, tileCssH: tiled.tileCssH }));
          fs.renameSync(tmpMeta, path.join(this.dir, `${name}.tiles.json`));
          fs.renameSync(tmp, path.join(this.dir, `${name}.jpg`));
          return true;
        }
        fs.rmSync(tmp, { force: true });
        fs.rmSync(tmpMeta, { force: true });
        for (let i = 0; i < tilePlan.count; i++) fs.rmSync(tmpTile(i), { force: true });
        return false;
      }
      if (kind === "video") {
        const ok = await videoShot(nodeFile(this.projectRoot, n)!, n.w, tmpHd, s);
        if (ok && fs.existsSync(tmpHd) && fs.existsSync(final)) {
          fs.renameSync(tmpHd, finalHd);
          return true;
        }
        const small = ok && fs.existsSync(tmpHd) && ((await resizeJpeg(tmpHd, n.w * smallS, tmp)) || (await videoShot(nodeFile(this.projectRoot, n)!, n.w, tmp, smallS)));
        if (small && fs.existsSync(tmp)) {
          fs.renameSync(tmpHd, finalHd);
          fs.renameSync(tmp, final);
          return true;
        }
        fs.rmSync(tmp, { force: true });
        fs.rmSync(tmpHd, { force: true });
        return false;
      }
      // If only the sharp picture is missing (an older small-only snap), keep the existing small file untouched.
      if (!fresh && fs.existsSync(final)) {
        const ok = (await pageShot(urlTarget, n.w, n.h, tmpHd, s, undefined, undefined, shotOpts)) && fs.existsSync(tmpHd);
        if (ok) {
          fs.renameSync(tmpHd, finalHd);
          return true;
        }
        fs.rmSync(tmpHd, { force: true });
        return false;
      }
      // Both sharp and small JPEGs from ONE warm CDP tab load (0 PNGs, 0 sips).
      const dual = await pageShotDual(urlTarget, n.w, n.h, tmpHd, s, tmp, smallS, undefined, shotOpts);
      if (dual.small && fs.existsSync(tmp)) {
        settle();
        if (dual.hd && fs.existsSync(tmpHd)) fs.renameSync(tmpHd, path.join(this.dir, `${name}.hd.jpg`));
        else fs.rmSync(tmpHd, { force: true });
        fs.renameSync(tmp, path.join(this.dir, `${name}.jpg`));
        return true;
      }
      fs.rmSync(tmp, { force: true });
      fs.rmSync(tmpHd, { force: true });
      return false;
    });
    if (!ok) return null;
    // Another shot of this key was on its way (a second node of the same page): its name is on the disk with its list.
    if (!fs.existsSync(path.join(this.dir, `${name}.jpg`))) name = this.key(n) ?? key;
    return fs.existsSync(path.join(this.dir, `${name}.jpg`)) ? name : null;
  }

  /** Delete the pictures that no node uses any more (call once after the first sync). */
  prune(nodes: SnapNode[]) {
    const keep = new Set<string>(nodes.map((n) => loadsName(n)));
    const keepKey = (k: string) => {
      keep.add(`${k}.jpg`);
      keep.add(`${k}.hd.jpg`);
      keep.add(`${k}.tiles.json`);
      const tiles = readSnapTiles(this.dir, k);
      if (tiles) for (let i = 0; i < tiles.count; i++) keep.add(`${k}.t${i}.jpg`);
    };
    for (const url of this.current.values()) {
      const m = /([0-9a-f]{20})\.jpg/.exec(url);
      if (m) keepKey(m[1]);
    }
    for (const w of this.wanted.values()) keepKey(w.key);
    for (const name of fs.readdirSync(this.dir)) {
      if (((NAME.test(name) || TILES_META.test(name) || LOADS_NAME.test(name)) && !keep.has(name)) || name.includes(".tmp.")) fs.rmSync(path.join(this.dir, name), { force: true });
    }
  }

  /** The file for GET /snap/<name>, or null. */
  file(name: string): string | null {
    if (!NAME.test(name)) return null;
    const f = path.join(this.dir, name);
    return fs.existsSync(f) ? f : null;
  }
}
