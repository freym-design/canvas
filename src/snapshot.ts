// Pictures of nodes: a board has more pages than a browser can run at once, so the canvas shows a picture and runs
// a page live when it is large on the screen.
//   HTML file or URL → headless Chrome screenshot at the node size, scale 0.5
//   video            → its first frame with ffmpeg
// One capture per process, 3 at a time; a failed capture leaves that node live (as before).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { pathToFileURL } from "node:url";
import type { FileNode } from "./store.js";
import { isUrl } from "./paths.js";
import { mediaKind } from "./media.js";
import { cdpShot, cdpDualShot, cdpTiledShot, canUseWarmCdp, type TiledClip } from "./cdp.js";
import { planSnapTiles, type TilePlan } from "./livepages.js";

/** A web page in a node of a phone's width is asked for as a phone asks for it. */
const PHONE_AGENT =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

const CHROME = [
  process.env.BOARD_CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].find((p): p is string => Boolean(p && fs.existsSync(p)));

export const SCALE = 0.5;
/**
 * Every headless Chrome run. --use-mock-keychain: Chrome never opens the macOS keychain for its
 * temp profile. Without it, a run with another HOME (a test) opens a "Keychain Not Found"
 * dialog each time.
 * On Linux containers, --no-sandbox and --disable-dev-shm-usage keep Chromium stable.
 */
const LINUX_CHROME_FLAGS = process.platform === "linux" ? ["--no-sandbox", "--disable-dev-shm-usage"] : [];
const HEADLESS = [
  "--headless=new",
  "--no-first-run",
  "--use-mock-keychain",
  "--no-default-browser-check",
  "--disable-extensions",
  "--disable-sync",
  "--disable-background-networking",
  "--disable-component-update",
  "--no-pings",
  "--force-prefers-reduced-motion",
  ...LINUX_CHROME_FLAGS,
];
export const hasChrome = Boolean(CHROME);
/** Local raster images that get small + sharp JPEG pictures (gif/svg/URL images stay their own file). */
export const isPicturedImage = (src: string) => !isUrl(src) && /\.(png|jpe?g|webp|avif)(?:[?#].*)?$/i.test(src);

// Chrome and ffmpeg runs of this process. When it exits (the server stops, a test ends) they go
// too: a headless Chrome left behind can run for minutes and holds a temp profile.
const children = new Set<ChildProcess>();
const profiles = new Set<string>();

const MAX_CHROME = 1;
let chromeActive = 0;
const chromeWaiters: { wake: () => void; abort: () => void }[] = [];

/**
 * Process-wide concurrency gate for all headless Chrome runs (Snaps, captureSnapshots, pagefiles, dumpDom):
 * prevents multi-project daemons and concurrent auto-syncs from spawning dozens of Chrome trees at once.
 */
export async function withChromeSlot<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T | null> {
  if (signal?.aborted) return null;
  if (chromeActive >= MAX_CHROME) {
    const acquired = await new Promise<boolean>((resolve) => {
      const entry = {
        wake: () => {
          signal?.removeEventListener("abort", entry.abort);
          resolve(true);
        },
        abort: () => {
          const i = chromeWaiters.indexOf(entry);
          if (i >= 0) chromeWaiters.splice(i, 1);
          resolve(false);
        },
      };
      signal?.addEventListener("abort", entry.abort, { once: true });
      chromeWaiters.push(entry);
    });
    if (!acquired || signal?.aborted) return null;
  }
  chromeActive++;
  try {
    return await fn();
  } finally {
    chromeActive--;
    chromeWaiters.shift()?.wake();
  }
}

/** Kill a child and its entire POSIX process group (so Chrome's Renderer/GPU/Network helpers never orphan). */
function killTree(p: ChildProcess, sig: NodeJS.Signals) {
  try {
    if (p.pid && process.platform !== "win32") process.kill(-p.pid, sig);
    else p.kill(sig);
  } catch {
    try {
      p.kill(sig);
    } catch {
      /* already exited */
    }
  }
}

process.on("exit", () => {
  for (const p of children) killTree(p, "SIGKILL");
  for (const d of profiles) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* a killed Chrome may still hold a file: the system cleans temp folders */
    }
  }
});

/** `signal`: a stop kills the run at once; it then counts as failed. */
export function run(cmd: string, args: string[], ms: number, signal?: AbortSignal, stopWhen?: () => boolean): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(false);
    // Own process group on POSIX so stopping Chrome reaps all of its helper processes too.
    const p = spawn(cmd, args, { stdio: "ignore", detached: process.platform !== "win32" });
    children.add(p);
    let grace: NodeJS.Timeout | undefined;
    let hard: NodeJS.Timeout | undefined;
    const poll = stopWhen
      ? setInterval(() => {
          if (grace || !stopWhen()) return;
          // Give Chrome 1 s to exit cleanly on its own; only interrupt a stuck teardown watchdog hang.
          grace = setTimeout(() => {
            killTree(p, "SIGTERM");
            hard = setTimeout(() => killTree(p, "SIGKILL"), 500);
          }, 1000);
        }, 250)
      : undefined;
    const t = setTimeout(() => killTree(p, "SIGKILL"), ms);
    const kill = () => killTree(p, "SIGKILL");
    signal?.addEventListener("abort", kill, { once: true });
    const done = (ok: boolean) => {
      clearTimeout(t);
      if (poll) clearInterval(poll);
      if (grace) clearTimeout(grace);
      if (hard) clearTimeout(hard);
      signal?.removeEventListener("abort", kill);
      children.delete(p);
      resolve(ok && !signal?.aborted);
    };
    p.on("error", () => done(false));
    p.on("close", (code) => done(code === 0));
  });
}


const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IEND = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);

/**
 * True when `file` is a complete, non-truncated PNG (valid 8-byte signature and 12-byte IEND chunk).
 * Chrome 158 on macOS can write a complete screenshot in <1 s and then exit non-zero when its GPU
 * teardown watchdog expires; checking PNG integrity salvages valid captures while rejecting partial ones.
 */
export function isCompletePng(file: string): boolean {
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return false;
  }
  if (!st.isFile() || st.size < 67) return false;
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const head = Buffer.alloc(PNG_HEAD.length);
    const tail = Buffer.alloc(PNG_IEND.length);
    if (fs.readSync(fd, head, 0, head.length, 0) !== head.length) return false;
    if (fs.readSync(fd, tail, 0, tail.length, st.size - tail.length) !== tail.length) return false;
    return head.equals(PNG_HEAD) && tail.equals(PNG_IEND);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}


/**
 * Pictures and marks are laid out at the node's own size. Headless Chrome never makes a window narrower than 500 px (macOS,
 * Chrome 158), and at load its page is ~87 px shorter than the window. So a page loads in a frame
 * of exactly w × h at 0,0, as the canvas does: its first script sees innerWidth = w. The frame and
 * the page must be one origin: a frame of another site runs in its own process, sees 0 × 0 while
 * it loads and runs outside Chrome's virtual time (found the same day: blank pictures under load).
 *   a page of a server (the files server, an export) → that server's FRAME_PATH (`frameUrl`)
 *   a file → `framePage` written next to it in the temp profile (file pages share one process)
 *   a site → the window itself (it may refuse a frame): under 500 px it keeps a 500 px layout.
 */
export const FRAME_PATH = "/__board/hint.html";

/** The frame page of `origin` with `src` (a path on it, encoded) in a w × h frame; `more`: sx, sy, x, y. */
export const frameUrl = (origin: string, src: string, w: number, h: number, more: Record<string, string> = {}) =>
  `${origin}${FRAME_PATH}?${new URLSearchParams({ src, w: String(Math.round(w)), h: String(Math.round(h)), ...more })}`;

/**
 * Served at FRAME_PATH. Loads ?src at w×h in a same-origin frame at 0,0, scrolled to ?sx,?sy. Headless Chrome photographs it
 * for a node's picture and a mark's picture; with ?x,?y it also writes { el: the element at that
 * point and its box, scroll: the scroll it got } as JSON in #out; with ?sel,?fx,?fy (a pin's anchor, as the
 * canvas keeps it) also pin: { x, y, box }, the pin's place on that element in this shot (below the frame, out of the picture). The
 * frame is laid out at its size BEFORE its page loads (getBoundingClientRect, then src).
 * A comment's state: ?hash = the frame's hash, ?set = the settings node's
 * values as JSON, posted to the page as `settings-set` (src/framesettings.ts applies them, as in a live frame).
 */
export const FRAME_PAGE = `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;overflow:hidden}iframe{border:0;display:block}</style>
<body><script>
window.__FREYM_READY__ = false;
const q = new URLSearchParams(location.search);
// Only a path on this origin: never a javascript:, data: or other-origin address.
const u = new URL(q.get("src") || "/", location.origin);
if (!/^\\/(?!\\/)/.test(q.get("src") || "") || u.origin !== location.origin || u.protocol !== location.protocol) throw new Error("bad src");
const sx = Math.max(0, +q.get("sx") || 0), sy = Math.max(0, +q.get("sy") || 0);
// A comment's state (src/pagestate.ts): the hash the frame had, and the settings node's values, posted as the canvas posts them.
const hash = /^#[^\\s<>"]{0,500}$/.test(q.get("hash") || "") ? q.get("hash") : "";
let set = null;
try { set = JSON.parse(q.get("set") || "null"); } catch {}
const f = document.createElement("iframe");
f.width = q.get("w"); f.height = q.get("h");
document.body.appendChild(f);
f.getBoundingClientRect();
// "instant": a page with scroll-behavior: smooth would still be on its way when the picture is taken.
const scroll = () => { if (sx || sy) try { f.contentWindow.scrollTo({ left: sx, top: sy, behavior: "instant" }); } catch {} };
const settings = () => { if (set && typeof set === "object") try { f.contentWindow.postMessage({ freym: "settings-set", values: set }, location.origin); } catch {} };
const settleAnims = async () => {
  try {
    const d = f.contentDocument;
    if (d && d.fonts && d.fonts.ready) await Promise.race([d.fonts.ready, new Promise((r) => setTimeout(r, 400))]);
    if (d && typeof d.getAnimations === "function") {
      const finite = d.getAnimations().filter((a) => a.effect && a.effect.getComputedTiming && a.effect.getComputedTiming().iterations !== Infinity);
      if (finite.length) await Promise.race([Promise.allSettled(finite.map((a) => a.finished)), new Promise((r) => setTimeout(r, 1200))]);
    }
    // The two frames, or 250 ms: \`--dump-dom\` draws no frame, so requestAnimationFrame alone never ends there
    // (2026-12-22: the DOM was printed before hint() ran, and no mark had an element).
    await Promise.race([new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))), new Promise((r) => setTimeout(r, 250))]);
  } catch {}
};
f.onerror = () => { window.__FREYM_READY__ = true; };
f.onload = () => {
  settings(); scroll();
  setTimeout(async () => {
    settings(); scroll();
    await settleAnims();
    scroll();
    if (q.has("x")) hint();
    window.__FREYM_READY__ = true;
  }, 300);
};
const to = new URL(u.pathname + u.search + hash, location.origin);
if (to.origin !== location.origin) throw new Error("bad src");
f.src = to.pathname + to.search + to.hash;
function hint() {
  const d = f.contentDocument, w = f.contentWindow, x = +q.get("x"), y = +q.get("y");
  let el = d && d.elementFromPoint(x, y);
  const box = (e) => { const r = e.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; };
  // The pin's own element, as the canvas finds it (SCROLL_SCRIPT's spot); none when it is not there or hidden.
  let pin = null;
  if (q.get("sel")) try {
    const e = d.querySelector(q.get("sel")), b = e && box(e);
    if (b && (b.w || b.h)) pin = { x: b.x + +q.get("fx") * b.w, y: b.y + +q.get("fy") * b.h, box: b };
  } catch {}
  const sel = (e) => { const p = []; for (; e && e.nodeType === 1 && e.tagName !== "BODY" && e.tagName !== "HTML" && p.length < 6; e = e.parentElement) {
    let s = e.tagName.toLowerCase(); if (e.id) { p.unshift(s + "#" + e.id); break; }
    const c = [...e.classList].slice(0, 2).join("."); if (c) s += "." + c;
    const sib = e.parentElement ? [...e.parentElement.children].filter((x) => x.tagName === e.tagName) : [];
    if (sib.length > 1) s += ":nth-of-type(" + (sib.indexOf(e) + 1) + ")"; p.unshift(s); } return p.join(" > "); };
  document.getElementById("out").textContent = JSON.stringify({ el: el ? { selector: sel(el), tag: el.tagName.toLowerCase(),
    text: (el.innerText || el.getAttribute("alt") || "").replace(/\\s+/g, " ").trim().slice(0, 120) } : null,
    box: el ? box(el) : null, pin,
    scroll: { x: Math.round(w.scrollX), y: Math.round(w.scrollY) } });
}
</script><pre id="out"></pre>`;

/**
 * A page node's own settings (a settings clone's `preset`) as the frame page's `set=` (src/snapshot.ts FRAME_PAGE
 * posts them as a live frame gets them), names sorted so one look is one key; "" when it has none.
 */
export function presetSet(n: Pick<FileNode, "src" | "preset">): string {
  if (!n.preset || mediaKind(n.src) !== null) return "";
  const keys = Object.keys(n.preset).sort();
  return keys.length ? JSON.stringify(Object.fromEntries(keys.map((k) => [k, n.preset![k]]))) : "";
}

/** The frame page's extra query for a node's picture: its own settings, when it has them. */
export const presetMore = (n: Pick<FileNode, "src" | "preset">): Record<string, string> => {
  const set = presetSet(n);
  return set ? { set } : {};
};

/** A src the frame page takes: a path on its origin, no space or colon (an encoded path). */
export const frameSrcOk = (src: string) => /^\/(?!\/)[^\s:]*$/.test(src);

/** The frame page for a file: the file in a w × h frame (file pages share one process). */
export const framePage = (url: string, w: number, h: number) =>
  `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;overflow:hidden;background:#fff}iframe{border:0;display:block}</style><iframe width="${Math.round(w)}" height="${Math.round(h)}"></iframe><script>window.__FREYM_READY__=false;const f=document.querySelector("iframe");f.getBoundingClientRect();const done=async()=>{try{const d=f.contentDocument;if(d&&d.fonts&&d.fonts.ready)await Promise.race([d.fonts.ready,new Promise(r=>setTimeout(r,400))]);}catch{}requestAnimationFrame(()=>requestAnimationFrame(()=>{window.__FREYM_READY__=true}));};f.onload=done;f.onerror=done;f.src=${JSON.stringify(url).replace(/</g, "\\u003c")}</script>`;

async function withFileFrame<T>(url: string, w: number, h: number, fn: (target: string) => Promise<T>): Promise<T> {
  if (!url.startsWith("file:")) return fn(url);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "board-frame-"));
  try {
    const frame = path.join(tmpDir, "freym-frame.html");
    fs.writeFileSync(frame, framePage(url, w, h));
    return await fn(pathToFileURL(frame).href);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function cdpTabOptions(url: string, w: number, opts: PageShotOptions) {
  const isDirectWeb = isUrl(url) && !url.includes(FRAME_PATH);
  const mobile = opts.mobile ?? (isDirectWeb && w <= 500);
  return {
    mobile,
    userAgent: opts.userAgent ?? (isDirectWeb && mobile ? PHONE_AGENT : undefined),
    initScript: opts.initScript,
    settleMs: opts.settleMs,
    onRequest: opts.onRequest,
    still: !isDirectWeb,
    ...(opts.motion && { reducedMotion: false }),
  };
}

/** `<html data-freym-motion="full">`: this page wants its picture with the motion a person sees, not in its reduced form. */
export function wantsMotion(file: string | null): boolean {
  if (!file || !/\.html?$/i.test(file)) return false;
  try {
    const fd = fs.openSync(file, "r");
    try {
      const head = Buffer.alloc(4096);
      return /<html\b[^>]*\sdata-freym-motion\s*=\s*["']?full\b/i.test(head.toString("utf8", 0, fs.readSync(fd, head, 0, head.length, 0)));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

export type PageShotOptions = {
  mobile?: boolean;
  userAgent?: string;
  initScript?: string;
  settleMs?: number;
  /** The page asked for its full motion (`wantsMotion`). */
  motion?: boolean;
  /** Each address the page asks for (the warm Chrome only: no call from the `--screenshot` fallback). */
  onRequest?: (url: string) => void;
};

/**
 * A picture of `url` at w × h CSS px, `scale` device px per CSS px. A file loads in a frame of that
 * size (`framePage`); a server page should come as its `frameUrl` (see FRAME_PATH).
 * A web URL narrower than 500 px (390 × 844 iPhone frames) or with mobile/initScript options uses
 * CDP (`src/cdp.ts cdpShot`) so macOS Chrome's 500 px window minimum never crops phone layouts and
 * EventSource/Metro HMR dev servers never hang virtual time.
 */
export async function pageShot(
  url: string,
  w: number,
  h: number,
  jpg: string,
  scale = SCALE,
  budgetMs = 8000,
  signal?: AbortSignal,
  opts: PageShotOptions = {},
): Promise<boolean> {
  if (!CHROME || signal?.aborted) return false;
  const isTall = Math.max(w, h) > TALL_PAGE_SIDE;
  const safeScale = isTall ? Math.min(scale, MAX_SNAP_SIDE / Math.max(w, h, 1)) : scale;
  // Prefer the single warm shared CDP Chrome pool: skips cold Chrome boot, writes JPEG directly (no PNG + sips),
  // lays out narrow phone viewports cleanly, and never hangs on EventSource / HMR long-polls.
  if (canUseWarmCdp()) {
    const ok = await withFileFrame(url, w, h, (target) =>
      cdpShot(target, w, h, jpg, {
        ...cdpTabOptions(url, w, opts),
        scale: safeScale,
        timeoutMs: Math.max(budgetMs, isTall ? 15_000 : 12_000),
        signal,
        beyondViewport: isTall,
      }),
    );
    if (ok && fs.existsSync(jpg)) return true;
    fs.rmSync(jpg, { force: true });
    if (signal?.aborted || isTall || canUseWarmCdp()) return false;
  }
  if (isTall) return false;
  // CLI `--screenshot` fallback (used for custom non-CDP `BOARD_CHROME` test wrappers).
  const png = jpg.endsWith(".png") ? jpg : jpg.replace(/\.jpg$/, ".png"); // ".png" out = keep the PNG
  const captured = await withChromeSlot(async () => {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "board-snap-"));
    profiles.add(profile);
    try {
      let target = url;
      if (url.startsWith("file:")) {
        const frame = path.join(profile, "freym-frame.html"); // removed with the profile below
        fs.writeFileSync(frame, framePage(url, w, h));
        target = pathToFileURL(frame).href;
      }
      fs.rmSync(png, { force: true });
      const ok = await run(
        CHROME,
        [
          ...HEADLESS,
          "--hide-scrollbars",
          "--mute-audio",
          `--user-data-dir=${profile}`,
          `--window-size=${w},${h}`,
          `--force-device-scale-factor=${scale}`,
          `--virtual-time-budget=${budgetMs}`,
          `--screenshot=${png}`,
          target,
        ],
        60_000,
        signal,
        () => isCompletePng(png),
      );
      const ready = !signal?.aborted && (ok ? fs.existsSync(png) : isCompletePng(png));
      if (!ready) {
        fs.rmSync(png, { force: true });
        return false;
      }
      return true;
    } finally {
      fs.rmSync(profile, { recursive: true, force: true });
      profiles.delete(profile);
    }
  }, signal);
  if (captured !== true) return false;
  if (png === jpg) return true;
  // JPEG is ~5x smaller; keep the PNG when sips (macOS) is not there.
  if (await run("sips", ["-s", "format", "jpeg", "-s", "formatOptions", "72", png, "--out", jpg], 30_000)) fs.rmSync(png);
  else fs.renameSync(png, jpg);
  return true;
}

/**
 * Capture both sharp (`hdJpg` at `hdS`) and small (`smallJpg` at `smallS`) JPEGs in ONE warm CDP tab
 * (1 load, 1 settle, 2 direct JPEG screenshots, 0 PNGs, 0 sips). Falls back to `pageShot` + `resizeJpeg`
 * when using a non-CDP `BOARD_CHROME` wrapper.
 */
export async function pageShotDual(
  url: string,
  w: number,
  h: number,
  hdJpg: string,
  hdS: number,
  smallJpg: string,
  smallS: number,
  signal?: AbortSignal,
  opts: PageShotOptions = {},
): Promise<{ hd: boolean; small: boolean }> {
  if (!CHROME || signal?.aborted) return { hd: false, small: false };
  const isTall = Math.max(w, h) > TALL_PAGE_SIDE;
  const maxS = MAX_SNAP_SIDE / Math.max(w, h, 1);
  const safeHd = isTall ? Math.min(hdS, maxS) : hdS;
  const safeSmall = isTall ? Math.min(smallS, maxS) : smallS;
  if (canUseWarmCdp()) {
    const ok = await withFileFrame(url, w, h, (target) =>
      cdpDualShot(target, w, h, hdJpg, safeHd, smallJpg, safeSmall, {
        ...cdpTabOptions(url, w, opts),
        timeoutMs: isTall ? 15_000 : 12_000,
        signal,
        beyondViewport: isTall,
      }),
    );
    if (ok && fs.existsSync(hdJpg) && fs.existsSync(smallJpg)) return { hd: true, small: true };
    if (signal?.aborted) {
      fs.rmSync(hdJpg, { force: true });
      fs.rmSync(smallJpg, { force: true });
      return { hd: false, small: false };
    }
    if (fs.existsSync(hdJpg) && !fs.existsSync(smallJpg)) {
      if ((await resizeJpeg(hdJpg, w * safeSmall, smallJpg)) && fs.existsSync(smallJpg)) return { hd: true, small: true };
    }
    fs.rmSync(hdJpg, { force: true });
    fs.rmSync(smallJpg, { force: true });
    if (isTall || canUseWarmCdp()) return { hd: false, small: false };
  }
  if (isTall) return { hd: false, small: false };
  const sharp = (await pageShot(url, w, h, hdJpg, safeHd, undefined, signal, opts)) && fs.existsSync(hdJpg);
  const small =
    (sharp && (await resizeJpeg(hdJpg, w * safeSmall, smallJpg)) && fs.existsSync(smallJpg)) ||
    ((await pageShot(url, w, h, smallJpg, safeSmall, undefined, signal, opts)) && fs.existsSync(smallJpg));
  if (!small) fs.rmSync(hdJpg, { force: true });
  return { hd: sharp && small, small };
}

/**
 * Capture a tall page (> 8192 px at sharp reading scale) as one small overview JPEG plus crisp
 * vertical JPEG tiles (`tilePath(0..N-1)`) in a single warm CDP tab.
 */
export async function pageShotTiled(
  url: string,
  w: number,
  h: number,
  smallJpg: string,
  tilePath: (index: number) => string,
  signal?: AbortSignal,
  opts: PageShotOptions = {},
): Promise<TilePlan | null> {
  if (!CHROME || signal?.aborted) return null;
  const plan = planSnapTiles(w, h);
  if (!plan) return null;
  const smallS = smallScale(w, h);
  const clips: TiledClip[] = [
    { y: 0, h, scale: smallS, outPath: smallJpg },
    ...plan.slices.map((s) => ({ y: s.y, h: s.h, scale: plan.scale, outPath: tilePath(s.index) })),
  ];
  const ok = await withFileFrame(url, w, h, (target) =>
    cdpTiledShot(target, w, h, clips, {
      ...cdpTabOptions(url, w, opts),
      timeoutMs: 20_000,
      signal,
    }),
  );
  if (!ok || !fs.existsSync(smallJpg) || !plan.slices.every((s) => fs.existsSync(tilePath(s.index)))) {
    fs.rmSync(smallJpg, { force: true });
    for (const s of plan.slices) fs.rmSync(tilePath(s.index), { force: true });
    return null;
  }
  return plan;
}

/** Cap snapshot pixel dimensions so tall pages stay within Chromium's 16,384 px surface cap and iOS WebKit GPU limits. */
export const MAX_SNAP_SIDE = 8192;
export const MAX_SMALL_SIDE = 4096;
export const MAX_SNAP_PIXELS = 4_000_000;
export const TALL_PAGE_SIDE = 8000;

/** A part of a tall page (`url` laid out at w × h), sharp: from `y`, `partH` px tall. A picture of the whole page is cut to MAX_SNAP_SIDE. */
export async function pageShotPart(url: string, w: number, h: number, y: number, partH: number, file: string, scale = 1): Promise<boolean> {
  if (!CHROME || !canUseWarmCdp()) return false;
  return withFileFrame(url, w, h, (target) => cdpTiledShot(target, w, h, [{ y, h: partH, scale, outPath: file }], { ...cdpTabOptions(url, w, {}), timeoutMs: 15_000 }));
}

/**
 * The small overview picture: half the node's size (SCALE = 0.5), capped so mega-tall pages
 * stay <= 4096 px tall and <= 2 MP on mobile browsers.
 */
export function smallScale(w: number, h: number): number {
  const maxSide = Math.max(w, h, 1);
  const area = Math.max(w * h, 1);
  return Math.min(SCALE, MAX_SMALL_SIDE / maxSide, Math.sqrt((MAX_SNAP_PIXELS / 2) / area));
}

/**
 * The sharp picture: twice the node's size, but never wider than 1120 px (a node wider than
 * LIVE_PX = 560 CSS px on screen runs live, so a picture is never shown wider than 1120 device
 * px on a 2x screen), never above 4 MP, and never above 8192 px on its longest side. Never below the small one.
 */
export function hdScale(w: number, h: number): number {
  const maxSide = Math.max(w, h, 1);
  const area = Math.max(w * h, 1);
  const cap = Math.min(2, 1120 / Math.max(w, 1), Math.sqrt(MAX_SNAP_PIXELS / area), MAX_SNAP_SIDE / maxSide);
  return Math.max(smallScale(w, h), cap);
}

/** A smaller copy of a JPEG (macOS sips, or ffmpeg fallback on Linux), `width` px wide. */
export async function resizeJpeg(src: string, width: number, out: string): Promise<boolean> {
  const w = Math.max(1, Math.round(width));
  if (process.platform === "darwin") {
    return run("sips", ["-s", "format", "jpeg", "-s", "formatOptions", "72", "--resampleWidth", String(w), src, "--out", out], 30_000);
  }
  return run("ffmpeg", ["-y", "-loglevel", "error", "-i", src, "-frames:v", "1", "-vf", `scale=${w}:-2`, "-q:v", "5", out], 30_000);
}

/** The stored pixel size of an image (macOS sips, or ffprobe fallback on Linux), or null. */
export function pixelSize(file: string): Promise<{ w: number; h: number } | null> {
  return new Promise((resolve) => {
    const isMac = process.platform === "darwin";
    const cmd = isMac ? "sips" : "ffprobe";
    const args = isMac
      ? ["-g", "pixelWidth", "-g", "pixelHeight", file]
      : ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=s=x:p=0", file];
    const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "ignore"] });
    children.add(p);
    let out = "";
    p.stdout?.on("data", (d) => (out += d));
    const t = setTimeout(() => p.kill("SIGKILL"), 10_000);
    const done = () => {
      clearTimeout(t);
      children.delete(p);
      if (isMac) {
        const w = Number(/pixelWidth:\s*(\d+)/.exec(out)?.[1]);
        const h = Number(/pixelHeight:\s*(\d+)/.exec(out)?.[1]);
        resolve(w > 0 && h > 0 ? { w, h } : null);
      } else {
        const m = /(\d+)x(\d+)/.exec(out);
        const w = Number(m?.[1]);
        const h = Number(m?.[2]);
        resolve(w > 0 && h > 0 ? { w, h } : null);
      }
    };
    p.on("error", done);
    p.on("close", done);
  });
}

export async function imageShot(file: string, side: number, out: string): Promise<boolean> {
  const size = await pixelSize(file);
  if (!size) return false;
  const want = Math.max(1, Math.round(side));
  if (process.platform === "darwin") {
    const resize = want < Math.max(size.w, size.h) ? ["-Z", String(want)] : [];
    return run("sips", ["-s", "format", "jpeg", "-s", "formatOptions", "72", ...resize, file, "--out", out], 30_000);
  }
  const scale = want < Math.max(size.w, size.h) ? `scale='if(gte(iw,ih),${want},-2)':'if(gte(iw,ih),-2,${want})',` : "";
  // Flatten transparent PNGs onto white to match sips behavior.
  const vf = `${scale}format=rgba,split[fg][bg];[bg]drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill[w];[w][fg]overlay=format=auto,format=yuvj420p`;
  return run("ffmpeg", ["-y", "-loglevel", "error", "-i", file, "-frames:v", "1", "-vf", vf, "-q:v", "5", out], 30_000);
}

/**
 * A video's picture: the frame at `at` seconds (a mark drawn while it played), else the most
 * typical of the first 90 frames (ffmpeg's thumbnail filter). Not frame 0: a screen recording
 * often starts with a white or black frame before the page paints.
 */
export const videoShot = (file: string, w: number, jpg: string, scale = SCALE, at?: number) =>
  run(
    "ffmpeg",
    [
      "-y",
      "-loglevel",
      "error",
      ...(at && at > 0 ? ["-ss", at.toFixed(3)] : []),
      "-i",
      file,
      "-frames:v",
      "1",
      "-vf",
      `${at && at > 0 ? "" : "thumbnail=90,"}scale=${Math.round(w * scale)}:-2`,
      "-q:v",
      "4",
      jpg,
    ],
    60_000,
  );


/** Chrome's DOM of `url` after its scripts ran (for the DOM hint of a mark), or null. */
export async function dumpDom(url: string, w: number, h: number): Promise<string | null> {
  if (!CHROME) return null;
  return withChromeSlot(async () => {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "board-dom-"));
    try {
      return await new Promise<string | null>((resolve) => {
        const p = spawn(
          CHROME,
          [...HEADLESS, `--user-data-dir=${profile}`, `--window-size=${w},${h}`, "--virtual-time-budget=5000", "--dump-dom", url],
          { stdio: ["ignore", "pipe", "ignore"], detached: process.platform !== "win32" },
        );
        children.add(p);
        let out = "";
        const t = setTimeout(() => killTree(p, "SIGKILL"), 30_000);
        const done = (v: string | null) => (clearTimeout(t), children.delete(p), resolve(v));
        p.stdout.on("data", (d) => (out += d));
        p.on("error", () => done(null));
        p.on("close", () => done(out || null));
      });
    } finally {
      fs.rmSync(profile, { recursive: true, force: true });
    }
  });
}
