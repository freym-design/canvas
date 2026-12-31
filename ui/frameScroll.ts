// Where each live page is scrolled, and where its comment pins are. A page runs on the files
// origin, so the canvas cannot read its scroll or its DOM; the files server adds a small script to
// a page loaded in a frame (src/server.ts, SCROLL_SCRIPT) that posts { freym: "scroll", x, y }.
// A mark keeps the scroll of its node's frame, so the server photographs the view the user drew on
//.
// Pins: the canvas asks the frame for the element under a new pin ("anchor"), gives it
// the pins of its node ("pins"), and the frame says where each one is in its view on every scroll
// and every change of the page's size. Keyed by the frame's window: a frame that reloads or goes
// back to its picture has no entry; a new frame gets the pins again with its first scroll message.
import type { Pin } from "./api";

const scrolls = new WeakMap<Window, { x: number; y: number; mx?: number; my?: number }>();
const pinsAt = new WeakMap<Window, Record<string, [number, number]>>();
/** Live cross-origin app frames (e.g. Expo / react-native-web) that spoke the freym bridge handshake. */
const bridgeFrames = new WeakSet<Window>();
const sameOriginFrames = new WeakSet<Window>();
let origin = "";
/** The files base as the canvas loads pages from it (a phone's may hold a path): a frame's address less it. */
let filesBase = "";

// ---- The prototype's state under a comment ----
/** A click or a field's new value in a frame, as its script posts it. */
export type FrameClick = { kind?: "change"; sel: string; text?: string; value?: string; href?: string };
/** What a comment sends of one node's live frame; the server checks it (src/pagestate.ts cleanState). */
export type FrameState = { href?: string; base?: string; clicks?: FrameClick[]; more?: number; dom?: string; bytes?: number };
/** Frames whose script answers "state" (a frame of an older server never says so: the canvas never waits for it). */
const stateOn = new WeakSet<Window>();
/**
 * The clicks of each frame ELEMENT since it was mounted: a link followed in it keeps the list (the same
 * element), a frame made again (a file edit, back to its picture) starts a new one.
 */
const clicksOf = new WeakMap<HTMLIFrameElement, { list: FrameClick[]; more: number; seen: Set<string> }>();
const MAX_CLICKS = 30;
const states = new Map<string, (a: { href?: string; base?: string; dom?: string; bytes?: number } | null) => void>();
const frameElementOf = (w: Window): HTMLIFrameElement | undefined => {
  for (const f of document.querySelectorAll<HTMLIFrameElement>(".react-flow__node[data-id] iframe")) if (f.contentWindow === w) return f;
  return undefined;
};
/** A frame's address as a path on the files base (path + search + hash), or undefined: another site. */
const filesPath = (v: unknown): string | undefined => {
  if (typeof v !== "string" || !filesBase || !v.startsWith(filesBase)) return undefined;
  const rest = v.slice(filesBase.length);
  return rest.startsWith("/") ? rest : undefined;
};

// Where the user left each node's page. A frame that comes back (its node left the view and was not drawn, it
// went back to its picture and is live again, or its file changed) is put back there. Per tab, in memory.
// Until the new frame reaches the place (or RESTORE_MS pass), its own first messages (at the top, before
// the page is long enough) do not overwrite it; it is asked again at most RESTORE_TRIES times.
const lastScroll = new Map<string, { x: number; y: number }>();
const restoring = new WeakMap<Window, { x: number; y: number; until: number; tries: number }>();
const RESTORE_MS = 2000;
const RESTORE_TRIES = 3;

/** A pin as the frame script reads it: its key, the page px, and the element when there is one. */
export type FramePin = { k: string; x: number; y: number; sel?: string; fx?: number; fy?: number };
/** node id → the pins the canvas shows on that page, and what each frame window got last. */
const wanted = new Map<string, FramePin[]>();
const sent = new WeakMap<Window, FramePin[]>();

const listeners = new Set<() => void>();
let queued = 0;
/** One call per frame (a scroll posts at most once a frame per page). */
const changed = () => {
  queued ||= requestAnimationFrame(() => {
    queued = 0;
    for (const f of listeners) f();
  });
};
/** Calls `f` when a page scrolls or its pins move; returns the stop function. */
export function onFrameChange(f: () => void): () => void {
  listeners.add(f);
  return () => listeners.delete(f);
}

/** Live prototype interaction inside a local HTML frame (scroll, inner scroll, clicks, field edits). */
export type FrameInteract =
  | { kind: "scroll"; x: number; y: number }
  | { kind: "el-scroll"; sel: string; x: number; y: number }
  | { kind: "click"; sel: string }
  | { kind: "change" | "input"; sel: string; value: string };

const interactListeners = new Set<(nodeId: string, ev: FrameInteract) => void>();
const emitInteract = (nodeId: string, ev: FrameInteract) => {
  for (const fn of interactListeners) fn(nodeId, ev);
};
/** Calls `f` when the user scrolls, clicks, or edits inputs inside a live local HTML frame. */
export function onFrameInteract(f: (nodeId: string, ev: FrameInteract) => void): () => void {
  interactListeners.add(f);
  return () => interactListeners.delete(f);
}

/** A new pin on a live page: the point in page px, the scroll then, and the element under it. */
export type Anchor = { x: number; y: number; sx: number; sy: number; el: Pin["el"] | null };
const asks = new Map<string, (a: Anchor | null) => void>();

/** The live frame of a node. Each pin asks for it in each frame of a pan: so it goes through the few iframes of the
 *  page, never through the whole document. */
export const frameOf = (nodeId: string): HTMLIFrameElement | null => {
  for (const f of document.getElementsByTagName("iframe")) if (f.closest<HTMLElement>(".react-flow__node")?.dataset.id === nodeId) return f;
  return null;
};
export const nodeOfWindow = (w: Window): string | undefined => {
  for (const f of document.querySelectorAll<HTMLIFrameElement>(".react-flow__node[data-id] iframe"))
    if (f.contentWindow === w) return f.closest<HTMLElement>(".react-flow__node")?.dataset.id;
  return undefined;
};
const frameOrigin = (f: HTMLIFrameElement | null | undefined): string | null => {
  if (!f?.src) return origin || null;
  try {
    return new URL(f.src, location.href).origin;
  } catch {
    return origin || null;
  }
};
const post = (w: Window | null | undefined, m: unknown, targetOrigin?: string) => {
  const dest = targetOrigin ?? origin;
  if (!w || !dest) return;
  try {
    w.postMessage(m, dest);
  } catch {
    /* the frame went away */
  }
};

/** Other messages of the frames (the Edit tool, ui/edit/frameEdit.ts), from the files origin or a mounted app iframe. */
const extra = new Set<(d: unknown, w: Window) => void>();
export function onFrameMessage(f: (d: unknown, w: Window) => void): () => void {
  extra.add(f);
  return () => extra.delete(f);
}
export function emitFrameMessage(d: unknown, w: Window) {
  for (const f of extra) f(d, w);
}
/** A message to a node's live frame (files origin for local HTML pages, or the mounted iframe's own origin for local RN-web apps). */
export function postFrame(nodeId: string, m: unknown) {
  const f = frameOf(nodeId);
  post(f?.contentWindow, m, frameOrigin(f) ?? undefined);
}

/** Nodes explicitly parked/paused by LiveFrame (`paused` prop) — motion resume never unpauses them. */
const parkedPause = new Set<string>();
/** Nodes temporarily frozen during active canvas pan/zoom on desktop so live iframes never fight the compositor. */
const motionFrozen = new Set<string>();
let motionPaused = false;

/** Track whether a live frame is explicitly parked (`paused` prop) and post the effective pause state. */
export function setFrameParked(nodeId: string, on: boolean) {
  if (on) {
    parkedPause.add(nodeId);
    motionFrozen.delete(nodeId);
    postFrame(nodeId, { freym: "pause", on: true });
  } else {
    parkedPause.delete(nodeId);
    if (motionPaused) {
      motionFrozen.add(nodeId);
    } else {
      postFrame(nodeId, { freym: "pause", on: false });
    }
  }
}

/** Pause all running local iframes while the canvas pans/zooms; resume them cleanly once motion settles. */
export function setMotionPaused(on: boolean) {
  if (on === motionPaused) return;
  motionPaused = on;
  if (on) {
    const frames = document.getElementsByTagName("iframe");
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i];
      const id = f.closest<HTMLElement>(".react-flow__node[data-id]")?.dataset.id;
      if (!id || parkedPause.has(id)) continue;
      motionFrozen.add(id);
      post(f.contentWindow, { freym: "pause", on: true }, frameOrigin(f) ?? undefined);
    }
  } else {
    for (const id of motionFrozen) {
      if (!parkedPause.has(id)) postFrame(id, { freym: "pause", on: false });
    }
    motionFrozen.clear();
  }
}

export function attachSameOriginFrame(frame: HTMLIFrameElement, onEscape?: () => void) {
  let win: Window | null = null;
  let doc: Document | null = null;
  try {
    win = frame.contentWindow;
    doc = frame.contentDocument;
    if (!win || !doc || win.location.href === "about:blank") return;
  } catch {
    return; // cross-origin frame (owner canvas uses SCROLL_SCRIPT; external URLs stay sandboxed)
  }
  if (sameOriginFrames.has(win)) return;
  sameOriginFrames.add(win);

  const w = win;
  const d = doc;
  let scrollRaf = 0;
  const syncScroll = () => {
    scrollRaf = 0;
    try {
      const el = d.documentElement;
      scrolls.set(w, {
        x: Math.max(0, Math.round(w.scrollX)),
        y: Math.max(0, Math.round(w.scrollY)),
        mx: Math.max(0, Math.round(el.scrollWidth - w.innerWidth)),
        my: Math.max(0, Math.round(el.scrollHeight - w.innerHeight)),
      });
      changed();
    } catch {
      /* frame navigated away */
    }
  };
  const queueScroll = () => {
    scrollRaf ||= requestAnimationFrame(syncScroll);
  };
  w.addEventListener("scroll", queueScroll, { passive: true });
  w.addEventListener("resize", queueScroll);
  syncScroll();

  let ptrTimer: ReturnType<typeof setTimeout> | 0 = 0;
  let px = 0;
  let py = 0;
  w.addEventListener(
    "pointermove",
    (e: PointerEvent) => {
      if (e.pointerType === "touch") return;
      px = e.clientX;
      py = e.clientY;
      if (!ptrTimer) {
        ptrTimer = setTimeout(() => {
          ptrTimer = 0;
          emitFrameMessage({ freym: "pointer", x: px, y: py }, w);
        }, 100);
      }
    },
    { passive: true },
  );

  // Trackpad pinch (ctrl+wheel + Safari GestureEvent) zooms the canvas instead of the browser page.
  let gs = false;
  let gl = 1;
  let gt = 0;
  const gOpts = { capture: true, passive: false } as const;
  w.addEventListener(
    "wheel",
    (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      if (gs || Date.now() - gt < 200) return;
      emitFrameMessage({ freym: "pinch", x: e.clientX, y: e.clientY, dy: e.deltaY, dm: e.deltaMode }, w);
    },
    gOpts,
  );
  type Gesture = Event & { scale?: number; clientX?: number; clientY?: number };
  w.addEventListener(
    "gesturestart",
    (e: Event) => {
      e.preventDefault();
      gs = true;
      gl = 1;
    },
    gOpts,
  );
  w.addEventListener(
    "gesturechange",
    (e: Event) => {
      const g = e as Gesture;
      e.preventDefault();
      const k = Number(g.scale);
      if (!(k > 0) || !Number.isFinite(g.clientX) || !Number.isFinite(g.clientY)) return;
      emitFrameMessage({ freym: "pinch", x: g.clientX, y: g.clientY, ds: k / gl }, w);
      gl = k;
    },
    gOpts,
  );
  w.addEventListener(
    "gestureend",
    (e: Event) => {
      e.preventDefault();
      gs = false;
      gt = Date.now();
    },
    gOpts,
  );

  const TOOL_CODES = new Set(["KeyV", "KeyH", "KeyT", "KeyN", "KeyP", "KeyC", "KeyE", "KeyI", "KeyG", "KeyA"]);
  const isEditable = (el: Element | null) => Boolean(el?.closest?.("input, textarea, select, [contenteditable]:not([contenteditable='false'])"));

  w.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.defaultPrevented || isEditable(e.target as Element | null)) return;
    if (e.key === "Escape") {
      onEscape?.();
      window.focus();
      window.dispatchEvent(new KeyboardEvent("keydown", { key: e.key, code: e.code, bubbles: true, cancelable: true }));
      return;
    }
    const plain = !e.metaKey && !e.ctrlKey && !e.altKey;
    const fwd = (plain && !e.shiftKey && (TOOL_CODES.has(e.code) || e.code === "Space")) || (plain && e.shiftKey && (e.code === "Digit1" || e.code === "Digit0")) || (!plain && !e.altKey && !e.shiftKey && e.code === "Backslash");
    if (!fwd) return;
    e.preventDefault();
    window.focus();
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: e.key,
        code: e.code,
        shiftKey: e.shiftKey,
        metaKey: e.metaKey,
        ctrlKey: e.ctrlKey,
        altKey: e.altKey,
        bubbles: true,
        cancelable: true,
      }),
    );
  });

  w.addEventListener("keyup", (e: KeyboardEvent) => {
    if (e.code !== "Space" || isEditable(e.target as Element | null)) return;
    window.dispatchEvent(new KeyboardEvent("keyup", { key: e.key, code: e.code, bubbles: true, cancelable: true }));
  });
}

/** Listen to the frames of `artifactBase`'s origin; returns the stop function. */
export function listenFrameScroll(artifactBase: string): () => void {
  try {
    origin = new URL(artifactBase, location.href).origin;
    filesBase = new URL(artifactBase, location.href).href.replace(/\/+$/, "");
  } catch {
    return () => {};
  }
  const px = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.round(v)) : 0);
  const on = (e: MessageEvent) => {
    const d = e.data as {
      freym?: unknown;
      type?: unknown;
      key?: unknown;
      code?: unknown;
      shiftKey?: unknown;
      metaKey?: unknown;
      ctrlKey?: unknown;
      altKey?: unknown;
      x?: unknown;
      y?: unknown;
      mx?: unknown;
      my?: unknown;
      at?: unknown;
      rid?: unknown;
      sx?: unknown;
      sy?: unknown;
      el?: unknown;
    } | null;
    if (!e.source) return;
    const w = e.source as Window;
    const sameFiles = e.origin === origin;
    let allowedBridge = false;
    if (!sameFiles) {
      // Allow cross-origin bridge messages ONLY from an actual mounted canvas iframe matching its src origin.
      const f = frameElementOf(w);
      if (!f || frameOrigin(f) !== e.origin) return;
      if (d?.freym !== "settings" && d?.freym !== "anchor") return;
      allowedBridge = true;
      bridgeFrames.add(w);
    }
    for (const f of extra) f(d, w);
    if (allowedBridge && d?.freym !== "anchor") return;
    if (d?.freym === "key" && (d.type === "keydown" || d.type === "keyup") && typeof d.key === "string" && typeof d.code === "string") {
      if (d.type === "keydown") window.focus();
      window.dispatchEvent(
        new KeyboardEvent(d.type, {
          key: d.key,
          code: d.code,
          shiftKey: d.shiftKey === true,
          metaKey: d.metaKey === true,
          ctrlKey: d.ctrlKey === true,
          altKey: d.altKey === true,
          bubbles: true,
          cancelable: true,
        }),
      );
      return;
    }
    if (d?.freym === "scroll") {
      const fresh = !scrolls.has(w);
      const prev = scrolls.get(w);
      const at = { x: px(d.x), y: px(d.y) };
      scrolls.set(w, { ...at, ...(typeof d.mx === "number" ? { mx: px(d.mx), my: px(d.my) } : {}) });
      // A frame that has not got its node's pins yet (it just loaded): send them now.
      const id = nodeOfWindow(w);
      if (id) {
        const back = fresh ? lastScroll.get(id) : undefined;
        if (back && (back.x || back.y)) {
          restoring.set(w, { ...back, until: Date.now() + RESTORE_MS, tries: 1 });
          post(w, { freym: "scrollTo", x: back.x, y: back.y, b: "instant" });
        }
        const wasRestoring = restoring.has(w);
        const r = restoring.get(w);
        if (r && ((Math.abs(at.x - r.x) <= 2 && Math.abs(at.y - r.y) <= 2) || Date.now() > r.until)) restoring.delete(w);
        else if (r && !fresh && r.tries < RESTORE_TRIES) {
          r.tries++;
          post(w, { freym: "scrollTo", x: r.x, y: r.y, b: "instant" });
        }
        if (!restoring.has(w)) {
          lastScroll.set(id, at);
          if (!fresh && !wasRestoring && prev && (prev.x !== at.x || prev.y !== at.y)) {
            emitInteract(id, { kind: "scroll", x: at.x, y: at.y });
          }
        }
      }
      const list = id ? wanted.get(id) : undefined;
      if (list && sent.get(w) !== list) {
        sent.set(w, list);
        post(w, { freym: "pins", list });
      }
      changed();
    }
    if (d?.freym === "el-scroll") {
      const s = d as { sel?: unknown; x?: unknown; y?: unknown };
      const id = nodeOfWindow(w);
      if (id && typeof s.sel === "string" && s.sel) {
        emitInteract(id, { kind: "el-scroll", sel: s.sel.slice(0, 300), x: px(s.x), y: px(s.y) });
      }
    }
    if (d?.freym === "pins" && d.at && typeof d.at === "object") {
      const at: Record<string, [number, number]> = {};
      for (const [k, v] of Object.entries(d.at as Record<string, unknown>))
        if (Array.isArray(v) && Number.isFinite(v[0]) && Number.isFinite(v[1])) at[k] = [Number(v[0]), Number(v[1])];
      pinsAt.set(w, at);
      changed();
    }
    if (d?.freym === "state-on") stateOn.add(w);
    if (d?.freym === "click") {
      const f = frameElementOf(w);
      const k = d as { id?: unknown; kind?: unknown; sel?: unknown; text?: unknown; value?: unknown; href?: unknown };
      const rec = f ? (clicksOf.get(f) ?? { list: [], more: 0, seen: new Set<string>() }) : undefined;
      // A click sent again by the next page (its message may have been lost in the navigation): once only.
      const again = typeof k.id === "string" && rec?.seen.has(k.id);
      if (f && rec && !again && typeof k.sel === "string") {
        clicksOf.set(f, rec);
        if (typeof k.id === "string") rec.seen.add(k.id);
        const str = (v: unknown, n: number) => (typeof v === "string" && v ? v.slice(0, n) : undefined);
        const click: FrameClick = { sel: k.sel.slice(0, 300) };
        if (k.kind === "change") click.kind = "change";
        const text = str(k.text, 60);
        if (text) click.text = text;
        const value = str(k.value, 60);
        if (value && click.kind === "change") click.value = value;
        const href = filesPath(k.href);
        if (href) click.href = href;
        rec.list.push(click);
        if (rec.list.length > MAX_CLICKS) {
          rec.more += rec.list.length - MAX_CLICKS;
          rec.list.splice(0, rec.list.length - MAX_CLICKS);
        }
        if (click.kind !== "change") {
          const id = f.closest<HTMLElement>(".react-flow__node")?.dataset.id;
          if (id) emitInteract(id, { kind: "click", sel: click.sel });
        }
      }
    }
    if (d?.freym === "live-change" || d?.freym === "live-input") {
      const m = d as { sel?: unknown; value?: unknown };
      const id = nodeOfWindow(w);
      if (id && typeof m.sel === "string" && m.sel && typeof m.value === "string") {
        emitInteract(id, { kind: d.freym === "live-change" ? "change" : "input", sel: m.sel.slice(0, 300), value: m.value.slice(0, 200) });
      }
    }
    if (d?.freym === "state" && typeof d.rid === "string") {
      const done = states.get(d.rid);
      if (!done) return;
      states.delete(d.rid);
      const a = d as { href?: unknown; base?: unknown; dom?: unknown; bytes?: unknown };
      done({
        href: typeof a.href === "string" ? a.href : undefined,
        base: typeof a.base === "string" ? a.base : undefined,
        dom: typeof a.dom === "string" ? a.dom : undefined,
        bytes: typeof a.bytes === "number" && Number.isFinite(a.bytes) ? a.bytes : undefined,
      });
    }
    if (d?.freym === "anchor" && typeof d.rid === "string") {
      const done = asks.get(d.rid);
      if (!done) return;
      asks.delete(d.rid);
      const el = d.el as { sel?: unknown; fx?: unknown; fy?: unknown; tag?: unknown; text?: unknown } | null;
      done({
        x: px(d.x),
        y: px(d.y),
        sx: px(d.sx),
        sy: px(d.sy),
        el:
          el && typeof el.sel === "string" && typeof el.fx === "number" && typeof el.fy === "number"
            ? { sel: el.sel, fx: el.fx, fy: el.fy, ...(typeof el.tag === "string" ? { tag: el.tag } : {}), ...(typeof el.text === "string" ? { text: el.text } : {}) }
            : null,
      });
    }
  };
  window.addEventListener("message", on);
  return () => window.removeEventListener("message", on);
}

/** The scroll of a node's live page now, or undefined (no frame, or at the top). */
export function frameScroll(nodeId: string): { x: number; y: number } | undefined {
  const frame = frameOf(nodeId);
  const w = frame?.contentWindow;
  if (!w) return undefined;
  const s = scrolls.get(w);
  if (s) return s.x || s.y ? s : undefined;
  try {
    if (frame.contentDocument) {
      const x = Math.max(0, Math.round(w.scrollX));
      const y = Math.max(0, Math.round(w.scrollY));
      return x || y ? { x, y } : undefined;
    }
  } catch {
    /* cross-origin frame */
  }
  return undefined;
}

/**
 * The live page can scroll by (dx, dy) from where it is (a 1 px margin). A frame of an older server
 * says no size: it can always scroll, as before.
 */
export function frameCanScroll(nodeId: string, dx: number, dy: number): boolean {
  const frame = frameOf(nodeId);
  const s = frame?.contentWindow ? scrolls.get(frame.contentWindow) : undefined;
  if (!s) return false;
  if (s.mx === undefined || s.my === undefined) return true;
  const ax = Math.abs(dx) > Math.abs(dy);
  return ax ? (dx > 0 ? s.x < s.mx - 1 : s.x > 1) : dy > 0 ? s.y < s.my - 1 : dy < 0 ? s.y > 1 : false;
}

/** A live page (a frame with the script) that told its scroll: pins on it follow the frame. */
export function frameLive(nodeId: string): boolean {
  const w = frameOf(nodeId)?.contentWindow;
  return Boolean(w && scrolls.has(w));
}

/** Where the frame put each pin of this node in its view (CSS px), when it said so. */
export function framePins(nodeId: string): Record<string, [number, number]> | undefined {
  const w = frameOf(nodeId)?.contentWindow;
  return w ? pinsAt.get(w) : undefined;
}

/** The pins to show on a node's page: the frame gets them now, and again whenever it reloads. */
export function setFramePins(nodeId: string, list: FramePin[]) {
  const old = wanted.get(nodeId);
  if (old && JSON.stringify(old) === JSON.stringify(list)) return;
  if (list.length) wanted.set(nodeId, list);
  else wanted.delete(nodeId);
  const w = frameOf(nodeId)?.contentWindow;
  if (w && scrolls.has(w)) {
    sent.set(w, list);
    post(w, { freym: "pins", list });
  }
}

/**
 * The element at a point of a live page's view (CSS px from its top-left), the point's place in
 * its box, and the point in px of the whole page. Null: no frame with the script (a picture, a
 * web address), or no answer in time.
 */
export function askAnchor(nodeId: string, x: number, y: number): Promise<Anchor | null> {
  const f = frameOf(nodeId);
  const w = f?.contentWindow;
  if (!w || (!scrolls.has(w) && !bridgeFrames.has(w))) return Promise.resolve(null);
  const rid = Math.random().toString(36).slice(2);
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      asks.delete(rid);
      resolve(null);
    }, 500);
    asks.set(rid, (a) => {
      clearTimeout(t);
      resolve(a);
    });
    post(w, { freym: "anchor", rid, x, y }, frameOrigin(f) ?? undefined);
  });
}

/** Scroll a live page (window scroll), smoothly to a place or by the wheel's step. */
export function frameScrollTo(nodeId: string, x: number, y: number, instant = false) {
  const f = frameOf(nodeId);
  const w = f?.contentWindow;
  if (!w) return;
  if (sameOriginFrames.has(w)) {
    try {
      w.scrollTo({ left: Math.max(0, x), top: Math.max(0, y), behavior: instant ? "instant" : "smooth" });
      return;
    } catch {
      /* fall back to postMessage */
    }
  }
  post(w, { freym: "scrollTo", x, y, ...(instant ? { b: "instant" } : {}) });
}
export function frameShowPin(nodeId: string, k: string, to?: { x: number; y: number }) {
  const w = frameOf(nodeId)?.contentWindow;
  if (!w) return;
  if (!sameOriginFrames.has(w)) post(w, { freym: "showPin", k, ...(to ? { x: to.x, y: to.y } : {}) });
  else if (to) frameScrollTo(nodeId, to.x, to.y);
}
export function frameScrollBy(nodeId: string, dx: number, dy: number) {
  const f = frameOf(nodeId);
  const w = f?.contentWindow;
  if (!w) return;
  if (sameOriginFrames.has(w)) {
    try {
      w.scrollBy(dx, dy);
      return;
    } catch {
      /* fall back to postMessage */
    }
  }
  post(w, { freym: "scrollBy", dx, dy });
}

/**
 * The state of a node's live page for a comment (src/framestate.ts): its address (a path on the files base;
 * none when it went to another site), the clicks since the frame was mounted and, when the user's hand
 * changed the page, its DOM up to `max` bytes (past it: `bytes` only). Null: no frame that answers.
 */
export function askState(nodeId: string, max: number): Promise<FrameState | null> {
  const f = frameOf(nodeId);
  const w = f?.contentWindow;
  if (!f || !w || !stateOn.has(w)) return Promise.resolve(null);
  const rid = Math.random().toString(36).slice(2);
  return new Promise((resolve) => {
    const t = setTimeout(() => {
      states.delete(rid);
      resolve(null);
    }, 1500);
    states.set(rid, (a) => {
      clearTimeout(t);
      if (!a) return resolve(null);
      const rec = clicksOf.get(f);
      const href = filesPath(a.href);
      const base = filesPath(a.base);
      resolve({
        ...(href ? { href } : {}),
        ...(base ? { base } : {}),
        ...(rec?.list.length ? { clicks: rec.list.slice() } : {}),
        ...(rec?.more ? { more: rec.more } : {}),
        ...(a.dom ? { dom: a.dom } : {}),
        ...(a.bytes ? { bytes: a.bytes } : {}),
      });
    });
    post(w, { freym: "state", rid, max });
  });
}

export async function captureState(nodeIds: string[], each: number, total: number): Promise<Record<string, FrameState> | undefined> {
  const out: Record<string, FrameState> = {};
  let sum = 0;
  for (const id of nodeIds.slice(0, 12)) {
    const s = await askState(id, each);
    if (!s) continue;
    if (s.dom) {
      const size = s.bytes ?? new Blob([s.dom]).size;
      if (sum + size > total) delete s.dom;
      else sum += size;
    }
    out[id] = s;
  }
  return Object.keys(out).length ? out : undefined;
}
