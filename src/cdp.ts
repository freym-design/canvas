// A small Chrome DevTools Protocol client over a pipe. Why not `--dump-dom`: it
// dumps either when Chrome's virtual time runs out, and virtual time stops while a request is open (an
// EventSource or a long poll: the run hangs until it is killed, no DOM), or, with `--timeout` alone, at the load
// event, before timers and async renders add their links. A crawl
// needs real time after load with a wall-clock cap, so it drives Chrome itself: `--remote-debugging-pipe`, commands
// on fd 3, answers on fd 4, each message JSON ended by a NUL byte. No WebSocket, no port, no package.
//
// One Chrome per run, a temp profile (never the person's own browser, its cookies or sign-ins), several tabs.
// A page only loads and is read: no click, no form, no typing. Downloads are refused and dialogs dismissed.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { framePause } from "./framepause.js";

const CHROME = [
  process.env.BOARD_CHROME,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
].find((p): p is string => Boolean(p && fs.existsSync(p)));
export const hasChrome = Boolean(CHROME);

// The flags of every headless run (src/snapshot.ts HEADLESS): --use-mock-keychain keeps Chrome off the macOS keychain.
const FLAGS = [
  "--headless=new",
  "--no-first-run",
  "--use-mock-keychain",
  "--no-default-browser-check",
  "--hide-scrollbars",
  "--mute-audio",
  "--disable-extensions",
  "--disable-sync",
  "--disable-background-networking",
  "--disable-component-update",
  "--no-pings",
  // Each tab has a window of its own (openTab): a window behind another one goes on drawing.
  "--disable-backgrounding-occluded-windows",
  "--remote-debugging-pipe",
  ...(process.platform === "linux" ? ["--no-sandbox", "--disable-dev-shm-usage"] : []),
];

// Chrome runs and temp profiles of this process: they go when it exits (a test that fails, a ^C).
const children = new Set<ChildProcess>();
const profiles = new Set<string>();

/** Kill a child and its entire POSIX process group so Chrome helpers never orphan. */
function killTree(p: ChildProcess, sig: NodeJS.Signals) {
  try {
    if (p.pid && process.platform !== "win32") process.kill(-p.pid, sig);
    else p.kill(sig);
  } catch {
    try {
      p.kill(sig);
    } catch {
      /* gone */
    }
  }
}

function cleanupAll() {
  for (const p of children) killTree(p, "SIGKILL");
  children.clear();
  for (const d of profiles) {
    try {
      fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      /* a temp folder: the system clears it */
    }
  }
  profiles.clear();
}
process.on("exit", cleanupAll);
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    cleanupAll();
    if (process.listenerCount(sig) === 1) process.exit(sig === "SIGINT" ? 130 : 143);
  });
}

export type CdpEvent = { method: string; params: Record<string, unknown>; sessionId?: string };
export type Cdp = {
  /** One command; rejects on an error answer, after `ms`, or when Chrome is gone. */
  send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>, sessionId?: string, ms?: number): Promise<T>;
  /** Every event; returns the function that stops listening. */
  on(fn: (e: CdpEvent) => void): () => void;
  /** Chrome and its profile go. */
  close(): Promise<void>;
};

type ManagedCdp = {
  cdp: Cdp;
  pid: number | undefined;
  alive: () => boolean;
  setRef: (ref: boolean) => void;
};

type LaunchResult = { managed: ManagedCdp | null; fastExit: boolean };

async function launchManaged(onExit?: () => void): Promise<LaunchResult> {
  if (!CHROME) return { managed: null, fastExit: false };
  const startedAt = Date.now();
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "freym-cdp-"));
  profiles.add(profile);
  const p = spawn(CHROME, [...FLAGS, `--user-data-dir=${profile}`, "about:blank"], {
    stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  children.add(p);
  const toChrome = p.stdio[3] as Writable;
  const fromChrome = p.stdio[4] as Readable;
  let nextId = 1;
  let gone = false;
  let exitedEarly = false;
  const pending = new Map<
    number,
    { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void; timer: NodeJS.Timeout; sessionId?: string }
  >();
  const listeners = new Set<(e: CdpEvent) => void>();
  const endAll = (why: string) => {
    gone = true;
    for (const [, w] of pending) {
      clearTimeout(w.timer);
      w.reject(new Error(why));
    }
    pending.clear();
  };
  const endSession = (sessionId: string, why: string) => {
    for (const [id, w] of pending) {
      if (w.sessionId !== sessionId) continue;
      pending.delete(id);
      clearTimeout(w.timer);
      w.reject(new Error(why));
    }
  };
  // Collect bytes and cut at NUL: a message may come in several chunks, a chunk may hold several messages.
  let buf: Buffer = Buffer.alloc(0);
  fromChrome.on("data", (chunk: Buffer) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    for (let end = buf.indexOf(0); end >= 0; end = buf.indexOf(0)) {
      const raw = buf.subarray(0, end).toString("utf8");
      buf = buf.subarray(end + 1);
      let msg: { id?: number; result?: Record<string, unknown>; error?: { message?: string }; method?: string; params?: Record<string, unknown>; sessionId?: string };
      try {
        msg = JSON.parse(raw);
      } catch {
        continue;
      }
      if (typeof msg.id === "number") {
        const w = pending.get(msg.id);
        if (!w) continue;
        pending.delete(msg.id);
        clearTimeout(w.timer);
        if (msg.error) w.reject(new Error(msg.error.message ?? "CDP error"));
        else w.resolve(msg.result ?? {});
      } else if (msg.method) {
        if (msg.method === "Target.detachedFromTarget" && typeof msg.params?.sessionId === "string") {
          endSession(msg.params.sessionId, "Tab closed");
        }
        const e: CdpEvent = { method: msg.method, params: msg.params ?? {}, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}) };
        for (const fn of listeners) fn(e);
      }
    }
  });
  fromChrome.on("error", () => endAll("Chrome's pipe failed"));
  toChrome.on("error", () => endAll("Chrome's pipe failed"));
  p.on("exit", () => {
    children.delete(p);
    exitedEarly = true;
    endAll("Chrome stopped");
    onExit?.();
  });
  p.on("error", () => endAll("Chrome did not start"));

  const send = <T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string, ms = 10_000): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      if (gone) return reject(new Error("Chrome stopped"));
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${method}: no answer in ${ms} ms`));
      }, ms);
      pending.set(id, { resolve: resolve as (v: Record<string, unknown>) => void, reject, timer, sessionId });
      toChrome.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + "\0");
    });

  const setRef = (ref: boolean) => {
    const fn = ref ? "ref" : "unref";
    (p as unknown as { ref?: () => void; unref?: () => void })[fn]?.();
    (toChrome as unknown as { ref?: () => void; unref?: () => void })[fn]?.();
    (fromChrome as unknown as { ref?: () => void; unref?: () => void })[fn]?.();
  };

  let closing: Promise<void> | null = null;
  const close = () => {
    if (closing) return closing;
    closing = (async () => {
      if (!gone) await send("Browser.close", {}, undefined, 3000).catch(() => {});
      if (p.exitCode === null && p.signalCode === null) {
        await new Promise<void>((resolve) => {
          const t = setTimeout(() => (killTree(p, "SIGKILL"), resolve()), 2000);
          t.unref();
          p.once("exit", () => (clearTimeout(t), resolve()));
        });
      }
      children.delete(p);
      // Chrome's helpers can still write into the profile for a moment after it exits (ENOTEMPTY seen under
      // load in the full test run): retry, and never fail the caller's run over a temp folder; the exit
      // handler tries again.
      try {
        fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        profiles.delete(profile);
      } catch {
        /* removed at exit */
      }
    })();
    return closing;
  };

  const cdp: Cdp = {
    send,
    on: (fn) => (listeners.add(fn), () => void listeners.delete(fn)),
    close,
  };
  try {
    await send("Browser.getVersion", {}, undefined, 15_000);
    // A link to a file never lands on this Mac's disk.
    await send("Browser.setDownloadBehavior", { behavior: "deny" }).catch(() => {});
  } catch {
    const fastExit = exitedEarly && Date.now() - startedAt < 2500;
    await close();
    return { managed: null, fastExit };
  }
  // A page's alert(), confirm() or a «leave this page?» stops it until it is answered: always «no».
  cdp.on((e) => {
    if (e.method === "Page.javascriptDialogOpening" && e.sessionId) void send("Page.handleJavaScriptDialog", { accept: false }, e.sessionId).catch(() => {});
  });
  return {
    managed: {
      cdp,
      pid: p.pid,
      alive: () => !gone && p.exitCode === null && p.signalCode === null,
      setRef,
    },
    fastExit: false,
  };
}

/** Chrome with a temp profile, ready for commands; null when there is no Chrome or it did not start in 15 s. */
export async function launch(): Promise<Cdp | null> {
  const { managed } = await launchManaged();
  return managed?.cdp ?? null;
}

// Single reusable warm CDP Chrome pool for screenshot captures: avoids paying a full 11-process
// cold Chrome boot per screen while capping concurrency to 3 tabs inside 1 browser process.
const SHARED_MAX_TABS = 3;
const SHARED_IDLE_MS = 15_000;
const SHARED_MAX_USES = 200;

let shared: ManagedCdp | null = null;
let sharedLaunching: Promise<ManagedCdp | null> | null = null;
let sharedActive = 0;
let sharedUses = 0;
let sharedIdleTimer: NodeJS.Timeout | null = null;
const sharedWaiters: { wake: () => void; abort: () => void }[] = [];
let cdpEverWorked = false;
let cdpUnsupported = false;

/** True when the warm shared CDP pool can be used (false for non-CDP mock BOARD_CHROME wrappers). */
export const canUseWarmCdp = () => Boolean(CHROME) && !cdpUnsupported;

/** Live PID of the warm shared CDP Chrome process, or null when idle/closed (for diagnostics and tests). */
export const sharedChromePid = () => (shared?.alive() ? (shared.pid ?? null) : null);

function clearSharedIdle() {
  if (sharedIdleTimer) {
    clearTimeout(sharedIdleTimer);
    sharedIdleTimer = null;
  }
}

/** Close the warm shared CDP Chrome immediately (when idle or at shutdown/test teardown). */
export async function closeSharedChrome(keepAlive = true): Promise<void> {
  clearSharedIdle();
  if (sharedLaunching) {
    await sharedLaunching.catch(() => {});
  }
  const cur = shared;
  if (!cur) return;
  shared = null;
  sharedUses = 0;
  cur.setRef(keepAlive);
  await cur.cdp.close().catch(() => {});
}

async function acquireSharedSlot(signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false;
  if (sharedActive < SHARED_MAX_TABS && sharedWaiters.length === 0) {
    sharedActive++;
    clearSharedIdle();
    shared?.setRef(true);
    return true;
  }
  const got = await new Promise<boolean>((resolve) => {
    const entry = {
      wake: () => {
        signal?.removeEventListener("abort", entry.abort);
        resolve(true);
      },
      abort: () => {
        const i = sharedWaiters.indexOf(entry);
        if (i >= 0) sharedWaiters.splice(i, 1);
        resolve(false);
      },
    };
    signal?.addEventListener("abort", entry.abort, { once: true });
    sharedWaiters.push(entry);
  });
  if (!got || signal?.aborted) {
    if (got) releaseSharedSlot();
    return false;
  }
  clearSharedIdle();
  shared?.setRef(true);
  return true;
}

function releaseSharedSlot() {
  const next = sharedWaiters.shift();
  if (next) {
    next.wake();
    return;
  }
  sharedActive = Math.max(0, sharedActive - 1);
  if (sharedActive > 0) return;
  const cur = shared;
  if (!cur) return;
  if (!cur.alive() || sharedUses >= SHARED_MAX_USES) {
    shared = null;
    sharedUses = 0;
    cur.setRef(false);
    void cur.cdp.close().catch(() => {});
    return;
  }
  // Unref Chrome and its pipes while idle so short-lived CLIs and tests exit immediately;
  // long-running `freym serve` keeps Chrome warm for SHARED_IDLE_MS between bursts.
  cur.setRef(false);
  clearSharedIdle();
  sharedIdleTimer = setTimeout(() => {
    sharedIdleTimer = null;
    if (sharedActive === 0) void closeSharedChrome(false);
  }, SHARED_IDLE_MS);
  sharedIdleTimer.unref();
}

async function ensureSharedCdp(signal?: AbortSignal): Promise<ManagedCdp | null> {
  if (signal?.aborted || cdpUnsupported || !CHROME) return null;
  if (shared?.alive()) return shared;
  if (!sharedLaunching) {
    sharedLaunching = (async () => {
      let cur: ManagedCdp | null = null;
      const { managed, fastExit } = await launchManaged(() => {
        if (cur && shared === cur) {
          shared = null;
          sharedUses = 0;
        }
      });
      cur = managed;
      if (managed) {
        cdpEverWorked = true;
        shared = managed;
        sharedUses = 0;
        return managed;
      }
      if (fastExit && process.env.BOARD_CHROME && !cdpEverWorked) {
        cdpUnsupported = true;
      }
      return null;
    })().finally(() => {
      sharedLaunching = null;
    });
  }
  const launching = sharedLaunching;
  const res = signal
    ? await new Promise<ManagedCdp | null>((resolve) => {
        if (signal.aborted) return resolve(null);
        const onAbort = () => resolve(null);
        signal.addEventListener("abort", onAbort, { once: true });
        void launching.then((m) => {
          signal.removeEventListener("abort", onAbort);
          resolve(signal.aborted ? null : m);
        });
      })
    : await launching;
  return res?.alive() ? res : null;
}

async function withSharedTab<T>(
  w: number,
  h: number,
  scale: number,
  tabOpts: OpenTabOptions,
  fn: (cdp: Cdp, tab: Tab) => Promise<T>,
  signal?: AbortSignal,
): Promise<{ ok: true; value: T } | { ok: false; reason: "aborted" | "no-cdp" | "failed" }> {
  if (!canUseWarmCdp()) return { ok: false, reason: "no-cdp" };
  if (!(await acquireSharedSlot(signal))) return { ok: false, reason: "aborted" };
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (signal?.aborted) return { ok: false, reason: "aborted" };
      const m = await ensureSharedCdp(signal);
      if (signal?.aborted) return { ok: false, reason: "aborted" };
      if (!m) return { ok: false, reason: "no-cdp" };
      m.setRef(true);
      let tab: Tab | null = null;
      let onAbort: (() => void) | null = null;
      try {
        tab = await openTab(m.cdp, w, h, scale, tabOpts);
        if (signal?.aborted) return { ok: false, reason: "aborted" };
        // Aborting one caller closes ONLY its tab, never the shared Chrome process.
        onAbort = () => void tab?.close();
        signal?.addEventListener("abort", onAbort, { once: true });
        const value = await fn(m.cdp, tab);
        sharedUses++;
        if (signal?.aborted) return { ok: false, reason: "aborted" };
        return { ok: true, value };
      } catch {
        if (signal?.aborted) return { ok: false, reason: "aborted" };
        // If Chrome crashed mid-tab, clear the dead instance and retry once on a fresh Chrome.
        if (!m.alive()) {
          if (shared === m) {
            shared = null;
            sharedUses = 0;
          }
          if (attempt === 0 && cdpEverWorked) continue;
        }
        return { ok: false, reason: "failed" };
      } finally {
        if (onAbort) signal?.removeEventListener("abort", onAbort);
        if (tab) await tab.close().catch(() => {});
      }
    }
    return { ok: false, reason: "failed" };
  } finally {
    releaseSharedSlot();
  }
}

export type Tab = {
  sessionId: string;
  /** Load `url`; resolves when the load event fires or `ms` passes (true = it loaded). Rejects on a network error. */
  go(url: string, ms: number): Promise<boolean>;
  /** A read-only expression's value (JSON-able). */
  read<T>(expression: string, ms?: number): Promise<T>;
  /** A PNG of the view. */
  shot(): Promise<Buffer>;
  /** Wait until the tab and its frames asked for nothing for QUIET_MS and got all they asked for, `max` ms at most (with `onRequest` only). */
  quiet(max: number): Promise<void>;
  close(): Promise<void>;
};

/** A page that builds itself from frames asks for the next one within this time after the last answer. */
const QUIET_MS = 500;
/** Requests that stay open for good: no reason to wait. */
const ENDLESS = new Set(["Media", "EventSource", "WebSocket", "Ping"]);

export type OpenTabOptions = {
  /** Emulate a mobile viewport (390×844 layout, touch events, narrow screen media queries). */
  mobile?: boolean;
  /** Optional custom User-Agent (e.g. iPhone Safari UA for iPhone mode). */
  userAgent?: string;
  /** Script evaluated on every new document before page scripts run (e.g. window.__FREYM_STATE__). */
  initScript?: string;
  /** Emulate prefers-reduced-motion: reduce so entrance transitions/springs snap to their resting state; false = the motion a person sees. */
  reducedMotion?: boolean;
  /** A page in a frame of ours: it stands still while its picture is taken (src/framepause.ts), so all tiles show one moment. */
  still?: boolean;
  /** Each address the tab and the frames in it ask for, from the first one until the tab closes (src/loads.ts). */
  onRequest?: (url: string) => void;
};

export async function openTab(cdp: Cdp, w: number, h: number, scale = 1, opts: OpenTabOptions = {}): Promise<Tab> {
  const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank", newWindow: true });
  const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
  await cdp.send("Page.enable", {}, sessionId);
  await cdp.send(
    "Emulation.setDeviceMetricsOverride",
    { width: Math.round(w), height: Math.round(h), deviceScaleFactor: scale, mobile: Boolean(opts.mobile) },
    sessionId,
  );
  if (opts.mobile) {
    await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }, sessionId).catch(() => {});
  }
  if (opts.userAgent) {
    await cdp.send("Emulation.setUserAgentOverride", { userAgent: opts.userAgent }, sessionId).catch(() => {});
  }
  if (opts.reducedMotion !== undefined) {
    await cdp
      .send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: opts.reducedMotion ? "reduce" : "no-preference" }] }, sessionId)
      .catch(() => {});
  }
  if (opts.initScript) {
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: opts.initScript }, sessionId).catch(() => {});
  }
  if (opts.still) {
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `(${framePause.toString()})()` }, sessionId).catch(() => {});
  }
  let offRequests = () => {};
  const open = new Set<unknown>();
  let lastNet = Date.now();
  if (opts.onRequest) {
    const tell = opts.onRequest;
    offRequests = cdp.on((e) => {
      if (e.sessionId !== sessionId || !e.method.startsWith("Network.")) return;
      if (e.method === "Network.requestWillBeSent") {
        const url = (e.params.request as { url?: unknown } | undefined)?.url;
        if (typeof url === "string") tell(url);
        if (ENDLESS.has(String(e.params.type))) return;
        open.add(e.params.requestId);
      } else if (e.method === "Network.loadingFinished" || e.method === "Network.loadingFailed") open.delete(e.params.requestId);
      else return;
      lastNet = Date.now();
    });
    await cdp.send("Network.enable", {}, sessionId).catch(() => {});
  }
  let closed = false;
  return {
    sessionId,
    async go(url, ms) {
      let off = () => {};
      let timer: NodeJS.Timeout | undefined;
      const loaded = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => (off(), resolve(false)), ms);
        off = cdp.on((e) => {
          if (e.sessionId === sessionId && e.method === "Page.loadEventFired") {
            clearTimeout(timer);
            off();
            resolve(true);
          } else if (e.method === "Target.detachedFromTarget" && e.params?.sessionId === sessionId) {
            clearTimeout(timer);
            off();
            resolve(false);
          }
        });
      });
      try {
        const nav = await cdp.send<{ errorText?: string }>("Page.navigate", { url }, sessionId, ms);
        if (nav.errorText) throw new Error(nav.errorText);
      } catch (e) {
        clearTimeout(timer);
        off();
        throw e;
      }
      return loaded;
    },
    async read<T>(expression: string, ms = 3000) {
      const r = await cdp.send<{ result?: { value?: unknown }; exceptionDetails?: { text?: string } }>(
        "Runtime.evaluate",
        { expression, returnByValue: true, awaitPromise: true },
        sessionId,
        ms,
      );
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.text ?? "the page's script failed");
      return r.result?.value as T;
    },
    async shot() {
      const r = await cdp.send<{ data: string }>("Page.captureScreenshot", { format: "png" }, sessionId, 20_000);
      return Buffer.from(r.data, "base64");
    },
    async quiet(max) {
      if (!opts.onRequest) return;
      const end = Date.now() + max;
      while (!closed && Date.now() < end && (open.size > 0 || Date.now() - lastNet < QUIET_MS)) await new Promise((r) => setTimeout(r, 50));
    },
    async close() {
      if (closed) return;
      closed = true;
      offRequests();
      await cdp.send("Target.closeTarget", { targetId }, undefined, 3000).catch(() => {});
    },
  };
}

/** How long a picture waits for a page that goes on loading. */
const FRAMES_MS = 8000;

/** In the page: the fonts and the finite animations of all its frames, 1.6 s at most, then two frames of drawing. */
async function settleFrames() {
  const docs: Document[] = [];
  const add = (d: Document | null | undefined) => {
    if (!d || docs.length >= 80) return;
    docs.push(d);
    for (const f of d.querySelectorAll("iframe")) {
      try {
        add(f.contentDocument);
      } catch {
        /* another site */
      }
    }
  };
  add(document);
  const most = (ms: number) => new Promise((r) => setTimeout(r, ms));
  await Promise.race([Promise.allSettled(docs.map((d) => d.fonts?.ready)), most(400)]);
  const ends = docs.flatMap((d) => (d.getAnimations?.() ?? []).filter((a) => a.playState === "running" && a.effect?.getComputedTiming?.().iterations !== Infinity));
  if (ends.length) await Promise.race([Promise.allSettled(ends.map((a) => a.finished)), most(1200)]);
  await Promise.race([new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))), most(250)]);
}

/**
 * A page can say that it is not ready for its picture: `data-freym-ready="no"` on <html>, until
 * its script sets another value or removes it. So long, `max` at most, for every frame of the page.
 */
const READY_MS = 10_000;
async function pageReady(max: number) {
  const end = Date.now() + max;
  const waits = (d: Document | null | undefined, left = 6): boolean => {
    if (!d || !left) return false;
    if (d.documentElement?.getAttribute("data-freym-ready") === "no") return true;
    return [...d.querySelectorAll("iframe")].some((f) => {
      try {
        return waits(f.contentDocument, left - 1);
      } catch {
        return false; // another site
      }
    });
  };
  while (waits(document) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
}

/** Stop the page in our frame, and give the frames in it the time to get the word (src/framepause.ts). */
async function holdStill() {
  document.querySelector("iframe")?.contentWindow?.postMessage({ freym: "pause", on: true, shot: true }, "*");
  await new Promise((r) => setTimeout(r, 250));
  await Promise.race([new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))), new Promise((r) => setTimeout(r, 250))]);
}

async function settleTab(tab: Tab, url: string, opts: { settleMs?: number; still?: boolean; signal?: AbortSignal }) {
  if (opts.signal?.aborted) return;
  // Frame-wrapped local pages (FRAME_PATH / framePage) declare `window.__FREYM_READY__` and manage
  // their own settings/scroll/fonts/animation settle, skipping the blind 900 ms web-app sleep.
  const hasReadyFlag = await tab.read<boolean>(`"__FREYM_READY__" in window`, 1500).catch(() => false);
  if (opts.signal?.aborted) return;
  if (hasReadyFlag) {
    await tab
      .read(
        `(async () => {
          const deadline = Date.now() + 3500;
          while (!window.__FREYM_READY__ && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 25));
          }
        })()`,
        4500,
      )
      .catch(() => {});
    if (opts.signal?.aborted) return;
    // The page says «loaded», and its scripts put more frames in it. So: until it asks for nothing more, then the fonts and the entrances of every frame in it.
    await tab.quiet(FRAMES_MS);
    if (opts.signal?.aborted) return;
    await tab.read(`(${pageReady.toString()})(${READY_MS})`, READY_MS + 2000).catch(() => {});
    if (opts.signal?.aborted) return;
    await tab.read(`(${settleFrames.toString()})()`, 4000).catch(() => {});
    if (opts.still) await tab.read(`(${holdStill.toString()})()`, 2000).catch(() => {});
    return;
  }
  const settle = opts.settleMs ?? (url.startsWith("file:") ? 0 : 900);
  if (settle > 0 && !opts.signal?.aborted) {
    await new Promise<void>((resolve) => {
      const onAbort = () => {
        clearTimeout(t);
        resolve();
      };
      const t = setTimeout(() => {
        opts.signal?.removeEventListener("abort", onAbort);
        resolve();
      }, settle);
      opts.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
  if (opts.signal?.aborted) return;
  await tab
    .read(
      `(async () => {
        const docs = [document];
        try { const f = document.querySelector("iframe"); if (f?.contentDocument) docs.push(f.contentDocument); } catch {}
        for (const d of docs) {
          if (d.fonts?.ready) await Promise.race([d.fonts.ready, new Promise((r) => setTimeout(r, 400))]);
        }
        const finite = docs.flatMap((d) => (d.getAnimations?.() ?? []).filter((a) => a.effect?.getComputedTiming?.().iterations !== Infinity));
        if (finite.length) await Promise.race([Promise.allSettled(finite.map((a) => a.finished)), new Promise((r) => setTimeout(r, 1200))]);
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      })()`,
      2500,
    )
    .catch(() => {});
}

async function captureToFile(
  cdp: Cdp,
  sessionId: string,
  outPath: string,
  opts: { clip?: { x: number; y: number; width: number; height: number; scale: number }; beyond?: boolean; quality?: number } = {},
) {
  const isJpg = /\.jpe?g$/i.test(outPath);
  const r = await cdp.send<{ data: string }>(
    "Page.captureScreenshot",
    {
      format: isJpg ? "jpeg" : "png",
      ...(isJpg ? { quality: opts.quality ?? 74 } : {}),
      ...(opts.beyond ? { captureBeyondViewport: true } : {}),
      ...(opts.clip ? { clip: opts.clip } : {}),
    },
    sessionId,
    30_000,
  );
  fs.writeFileSync(outPath, Buffer.from(r.data, "base64"));
}

/**
 * Capture a screenshot of `url` at exact `w × h` CSS px via the warm shared CDP Chrome pool.
 * Writes JPEG directly for `.jpg`/`.jpeg` outputs (skipping PNG + sips) and PNG for `.png`.
 */
export async function cdpShot(
  url: string,
  w: number,
  h: number,
  outPath: string,
  opts: OpenTabOptions & { scale?: number; timeoutMs?: number; settleMs?: number; signal?: AbortSignal; beyondViewport?: boolean } = {},
): Promise<boolean> {
  if (opts.signal?.aborted) return false;
  const cw = Math.max(1, Math.round(w));
  const ch = Math.max(1, Math.round(h));
  const beyond = Boolean(opts.beyondViewport);
  const scale = opts.scale ?? 1;
  const tabScale = beyond ? 1 : scale;
  const tabH = beyond ? Math.min(ch, 1200) : ch;
  const r = await withSharedTab(
    cw,
    tabH,
    tabScale,
    { ...opts, reducedMotion: opts.reducedMotion ?? true },
    async (cdp, tab) => {
      await tab.go(url, opts.timeoutMs ?? 12_000);
      await settleTab(tab, url, opts);
      if (opts.signal?.aborted) return false;
      if (beyond) {
        await captureToFile(cdp, tab.sessionId, outPath, {
          beyond: true,
          quality: 72,
          clip: { x: 0, y: 0, width: cw, height: ch, scale },
        });
      } else {
        await captureToFile(cdp, tab.sessionId, outPath, { quality: 74 });
      }
      return true;
    },
    opts.signal,
  );
  return r.ok && r.value;
}

/**
 * Capture both sharp (`hdPath` at `hdScale`) and small (`smallPath` at `smallScale`) screenshots
 * in ONE warm CDP tab load, writing JPEGs directly with zero PNG/sips conversions.
 */
export async function cdpDualShot(
  url: string,
  w: number,
  h: number,
  hdPath: string,
  hdScale: number,
  smallPath: string,
  smallScale: number,
  opts: OpenTabOptions & { timeoutMs?: number; settleMs?: number; signal?: AbortSignal; beyondViewport?: boolean } = {},
): Promise<boolean> {
  if (opts.signal?.aborted) return false;
  const cw = Math.max(1, Math.round(w));
  const ch = Math.max(1, Math.round(h));
  const beyond = Boolean(opts.beyondViewport);
  const tabScale = beyond ? 1 : hdScale;
  const tabH = beyond ? Math.min(ch, 1200) : ch;
  const r = await withSharedTab(
    cw,
    tabH,
    tabScale,
    { ...opts, reducedMotion: opts.reducedMotion ?? true },
    async (cdp, tab) => {
      await tab.go(url, opts.timeoutMs ?? 12_000);
      await settleTab(tab, url, opts);
      if (opts.signal?.aborted) return false;
      if (beyond) {
        await captureToFile(cdp, tab.sessionId, hdPath, {
          beyond: true,
          quality: 74,
          clip: { x: 0, y: 0, width: cw, height: ch, scale: hdScale },
        });
        if (opts.signal?.aborted) return false;
        await captureToFile(cdp, tab.sessionId, smallPath, {
          beyond: true,
          quality: 72,
          clip: { x: 0, y: 0, width: cw, height: ch, scale: smallScale },
        });
      } else {
        await captureToFile(cdp, tab.sessionId, hdPath, { quality: 74 });
        if (opts.signal?.aborted) return false;
        // Chromium multiplies clip.scale by deviceScaleFactor, so divide by tabScale to land on exact smallScale.
        await captureToFile(cdp, tab.sessionId, smallPath, {
          quality: 72,
          clip: { x: 0, y: 0, width: cw, height: ch, scale: smallScale / tabScale },
        });
      }
      return true;
    },
    opts.signal,
  );
  return r.ok && r.value;
}

export type TiledClip = { y: number; h: number; scale: number; outPath: string };

/**
 * Capture a tall page in ONE tab on the warm shared CDP Chrome: navigate once, settle animations once,
 * then shoot the small overview plus every crisp vertical tile via `captureBeyondViewport: true`.
 */
export async function cdpTiledShot(
  url: string,
  w: number,
  h: number,
  clips: readonly TiledClip[],
  opts: OpenTabOptions & { timeoutMs?: number; settleMs?: number; signal?: AbortSignal } = {},
): Promise<boolean> {
  if (opts.signal?.aborted || !clips.length) return false;
  const cw = Math.max(1, Math.round(w));
  const ch = Math.max(1, Math.round(h));
  const r = await withSharedTab(
    cw,
    Math.min(ch, 1200),
    1,
    { ...opts, reducedMotion: opts.reducedMotion ?? true },
    async (cdp, tab) => {
      await tab.go(url, opts.timeoutMs ?? 15_000);
      await settleTab(tab, url, opts);
      for (const c of clips) {
        if (opts.signal?.aborted) return false;
        await captureToFile(cdp, tab.sessionId, c.outPath, {
          beyond: true,
          quality: 72,
          clip: { x: 0, y: c.y, width: cw, height: Math.max(1, Math.round(c.h)), scale: c.scale },
        });
      }
      return true;
    },
    opts.signal,
  );
  return r.ok && r.value;
}
