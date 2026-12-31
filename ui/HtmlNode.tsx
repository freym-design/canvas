// One node = one HTML artifact in an iframe. The node box is the artifact
// viewport (w×h); the label floats above it at a constant screen size.
import { canvasW } from "./side";
import { memo, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { Handle, NodeResizer, Position, useStore, type Node, type NodeProps } from "@xyflow/react";
import { KEPT_PX, LIVE_PX, allLive, type BoardNode } from "./api";
import { canvasIsMoving, whenCanvasStill } from "./pinch";
import { ArrowClockwise, Delete, Dismiss, Image, Link, More, Open, SelectObject, Star } from "./icons";
import { BoardCtx, type Progress } from "./ctx";
import { MdInline } from "./markdown";
import { useDismiss } from "./PagePanel";
import { isMobileOversizedFrame, isNopicOversizedFrame, pageLargeSpan, pageLiveWhy, parseSnapTiles, snapTileUrl } from "../src/livepages";
import { touchPage, useRecentPage } from "./recentPages";
import { useAutoLive, useLargeLive, useNearLive } from "./autoLive";
import { dropPage, restPage, runPage, useKeptPage, useLoadedPage, useOffScreen } from "./parkedPages";
import { useWeight } from "./pageWeight";
import { attachSameOriginFrame, frameLive, onFrameChange, setFrameParked } from "./frameScroll";
import { ZF_BIG, ZF_BIG_PAGE, ZF_IMG_BIG, ZF_LABELLED, ZF_NEAR_KEPT, ZF_OVERVIEW, ZF_SHARP, ZF_TILES, ZF_VIEWABLE, useHtmlZoomMask, useIsAloneSelected } from "./zoomStore";
import { SUPPORTS_IFRAME_ZOOM, SharpSvg, useSharpScale } from "./sharpZoom";
import { NodeTitle } from "./NodeTitle";
import { NodeAgentCursor } from "./AgentCursor";
import { IconButton } from "./parts";

export type HtmlNodeType = Node<BoardNode, "html">;

const isUrl = (s: string) => /^https?:\/\//i.test(s);
const IS_COARSE = typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;

function encodePresetParam(preset?: Record<string, number | string | boolean>): string {
  if (!preset) return "";
  const keys = Object.keys(preset).sort();
  if (!keys.length) return "";
  try {
    const canonical = Object.fromEntries(keys.map((k) => [k, preset[k]]));
    const bytes = new TextEncoder().encode(JSON.stringify(canonical));
    let bin = "";
    for (const b of bytes) bin += String.fromCharCode(b);
    return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  } catch {
    return "";
  }
}

function withPresetUrl(rawUrl: string, preset?: Record<string, number | string | boolean>): string {
  const enc = encodePresetParam(preset);
  if (!enc || !isUrl(rawUrl)) return rawUrl;
  try {
    const u = new URL(rawUrl);
    u.searchParams.set("__freym", enc);
    return u.href;
  } catch {
    return rawUrl;
  }
}

/** Same rule as src/media.ts: images and videos render directly, everything else in an iframe. */
export function mediaKind(src: string): "image" | "video" | null {
  const ext = /\.([a-z0-9]+)(?:[?#].*)?$/i.exec(src)?.[1]?.toLowerCase();
  if (!ext) return null;
  if (["png", "jpg", "jpeg", "webp", "gif", "svg", "avif"].includes(ext)) return "image";
  if (["mp4", "webm", "mov", "m4v"].includes(ext)) return "video";
  return null;
}

const enc = (p: string) => p.split("/").map(encodeURIComponent).join("/");

/** URL → as is; project file → /path; outside file → /~<id>/… */
export function artifactUrl(base: string, n: { id: string; src: string; root?: string }): string {
  if (isUrl(n.src)) return n.src;
  if (!n.src.startsWith("/")) return `${base}/${enc(n.src)}`;
  const root = n.root ?? n.src.slice(0, n.src.lastIndexOf("/"));
  return `${base}/~${n.id}/${enc(n.src.slice(root.length + 1))}`;
}

/** Base64url-encode active Settings values for synchronous server-side <head> pre-apply on frame load. */
function withSettingsQuery(url: string, values: Record<string, number | string | boolean> | undefined): string {
  if (!values || !Object.keys(values).length) return url;
  try {
    const bytes = new TextEncoder().encode(JSON.stringify(values));
    let bin = "";
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    const enc = btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    if (!enc || enc.length > 10_000) return url;
    const hashAt = url.indexOf("#");
    const base = hashAt >= 0 ? url.slice(0, hashAt) : url;
    const hash = hashAt >= 0 ? url.slice(hashAt) : "";
    const sep = base.includes("?") ? "&" : "?";
    return `${base}${sep}_fset=${enc}${hash}`;
  } catch {
    return url;
  }
}

/**
 * Wait briefly when a same-origin composed page (e.g. a multi-section landing with `data-ready`)
 * signals async hydration right after `load`, capped so we never block normal pages.
 * On cross-origin / phone iframes (e.g. WebGL/canvas pages), give a short paint grace after `load`
 * so the first real frame renders invisibly before swapping over the snapshot.
 */
function whenFrameReady(iframe: HTMLIFrameElement, cb: () => void, paintGraceMs = 0): () => void {
  let done = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let mo: MutationObserver | undefined;
  let raf1 = 0;
  let raf2 = 0;
  const reveal = () => {
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        if (done) return;
        done = true;
        cb();
      });
    });
  };
  const finish = () => {
    if (done) return;
    clearTimeout(timer);
    mo?.disconnect();
    if (paintGraceMs > 0) {
      graceTimer = setTimeout(reveal, paintGraceMs);
    } else {
      reveal();
    }
  };
  const cancel = () => {
    done = true;
    clearTimeout(timer);
    clearTimeout(graceTimer);
    mo?.disconnect();
    cancelAnimationFrame(raf1);
    cancelAnimationFrame(raf2);
  };
  try {
    const win = iframe.contentWindow as (Window & { LANDING?: unknown }) | null;
    const doc = iframe.contentDocument;
    const de = doc?.documentElement;
    if (de && (win?.LANDING !== undefined || de.hasAttribute("data-total")) && !de.hasAttribute("data-ready")) {
      mo = new MutationObserver(() => {
        if (de.getAttribute("data-ready") === "1") finish();
      });
      mo.observe(de, { attributes: true, attributeFilter: ["data-ready"] });
      timer = setTimeout(finish, 1800);
      return cancel;
    }
  } catch {
    /* cross-origin frame */
  }
  finish();
  return cancel;
}

/** A page that has just loaded runs this long before it stands still. */
const ENTRANCE_MS = 1500;

/**
 * Live iframe with double-buffered reloads:
 * - On initial mount, keeps the snapshot (`under`) visible until the iframe paints.
 * - On file-edit reloads (`url` changes), keeps the previous live iframe visible while the new one
 *   loads invisibly in the background (with active Settings pre-applied in `<head>`), then swaps in
 *   one frame — no white flash, no dropping back to a stale PNG.
 */
function LiveFrame({
  nodeId,
  url,
  rev = 0,
  title,
  under,
  underHd,
  active,
  onEscape,
  className,
  immediate,
  paused = false,
  local = false,
  serverLive = true,
  reconnectEpoch = 0,
  getSettings,
  w,
  h,
  sharpK = 1,
  hasParentUnder = false,
  onShown,
}: {
  nodeId: string;
  url: string;
  rev?: number;
  title: string;
  under?: string | null;
  underHd?: string | null;
  active?: boolean;
  onEscape?: () => void;
  className?: string;
  immediate?: boolean;
  /** It stands still on what it shows (src/framepause.ts). */
  paused?: boolean;
  local?: boolean;
  serverLive?: boolean;
  reconnectEpoch?: number;
  getSettings?: () => Record<string, number | string | boolean> | undefined;
  w: number;
  h: number;
  sharpK?: number;
  /** True when HtmlNodeView keeps the persistent snapshot mounted behind LiveFrame so toggling live never blinks. */
  hasParentUnder?: boolean;
  onShown?: () => void;
}) {
  // While panning/pinching (or while the local daemon is momentarily disconnected), keep showing
  // the snapshot until settled/reconnected so nodes never boot throwaway or error-page iframes.
  // Also never cold-boot a brand-new iframe if the page has already transitioned into `paused` (rests):
  // keep showing its snapshot instead of spawning a heavy/WebGL iframe only to immediately freeze it.
  const hasUnder = Boolean(under || hasParentUnder);
  const canBoot = (!local || serverLive || !hasUnder) && !paused;
  const [mount, setMount] = useState(() => canBoot && (!hasUnder || Boolean(immediate) || !canvasIsMoving()));
  const getSettingsRef = useRef(getSettings);
  getSettingsRef.current = getSettings;
  const nextSlotId = useRef(1);
  const makeSlot = useCallback((baseUrl: string) => {
    const id = nextSlotId.current++;
    const fullUrl = local ? withSettingsQuery(baseUrl, getSettingsRef.current?.()) : baseUrl;
    return { id, url: fullUrl };
  }, [local]);

  const reloadKey = `${url}\0${rev}`;
  const [slots, setSlots] = useState<{ id: number; url: string }[]>(() => (mount ? [makeSlot(url)] : []));
  const [shownId, setShownId] = useState<number | null>(null);
  const lastReloadKey = useRef(reloadKey);
  const lastEpoch = useRef(reconnectEpoch);
  const readyCancels = useRef(new Map<number, () => void>());

  useEffect(() => {
    if (mount || !canBoot) return;
    if (immediate || !hasUnder) return setMount(true);
    return whenCanvasStill(() => setMount(true));
  }, [mount, canBoot, immediate, hasUnder]);

  // First boot once `mount` flips true.
  useEffect(() => {
    if (!mount) return;
    setSlots((cur) => (cur.length ? cur : [makeSlot(url)]));
  }, [mount, url, makeSlot]);


  // File-edit reload (`url` or `rev` changed): double-buffer against the currently visible slot instead of tearing it down.
  useEffect(() => {
    if (reloadKey === lastReloadKey.current) return;
    lastReloadKey.current = reloadKey;
    if (!mount) return;
    const incoming = makeSlot(url);
    setSlots((cur) => {
      const keep = shownId !== null ? cur.find((s) => s.id === shownId) : undefined;
      return keep ? [keep, incoming] : [incoming];
    });
  }, [reloadKey, url, mount, shownId, makeSlot]);

  // After a daemon restart (SSE false -> true), reload any mounted local HTML iframe that never
  // completed its SCROLL_SCRIPT handshake (e.g. landed on Chromium's sad-file error page).
  useEffect(() => {
    if (reconnectEpoch === lastEpoch.current) return;
    lastEpoch.current = reconnectEpoch;
    if (!local || !mount || frameLive(nodeId)) return;
    setShownId(null);
    setSlots([makeSlot(url)]);
  }, [reconnectEpoch, local, mount, nodeId, url, makeSlot]);

  // Clean up any pending data-ready listeners on unmount.
  useEffect(() => {
    const cancels = readyCancels.current;
    return () => {
      for (const fn of cancels.values()) fn();
      cancels.clear();
    };
  }, []);

  const shown = shownId !== null && slots.some((s) => s.id === shownId);

  // Cancel any in-flight, not-yet-shown iframe immediately if the page transitions into `paused`
  // (e.g. camera zoomed out or moved away before the iframe finished booting).
  useEffect(() => {
    if (!paused || shown || !mount) return;
    for (const fn of readyCancels.current.values()) fn();
    readyCancels.current.clear();
    setMount(false);
    setSlots([]);
  }, [paused, shown, mount, nodeId]);

  // Stop it, or let it go on. A page that has just loaded (also one whose file changed while it stood still) gets a
  // moment first, so it stands on what it shows after its entrance.
  const stopped = useRef(false);
  const shownAt = useRef(0);
  useEffect(() => {
    shownAt.current = Date.now();
    stopped.current = false;
  }, [shownId]);
  useEffect(() => {
    if (shownId === null) return;
    if (!paused) {
      if (stopped.current) setFrameParked(nodeId, false);
      stopped.current = false;
      return;
    }
    const t = setTimeout(() => {
      stopped.current = true;
      setFrameParked(nodeId, true);
    }, Math.max(0, shownAt.current + ENTRANCE_MS - Date.now()));
    return () => clearTimeout(t);
  }, [paused, shownId, nodeId]);
  useEffect(() => () => { if (stopped.current) setFrameParked(nodeId, false); }, [nodeId]);

  // Initial-mount fallback reveal (never unmounts a valid snapshot before the iframe actually loads).
  useEffect(() => {
    if (!mount || shown || !slots.length || (local && !serverLive)) return;
    const targetId = slots[slots.length - 1].id;
    if (!local) {
      const t = setTimeout(() => setShownId(targetId), 10_000);
      return () => clearTimeout(t);
    }
    let grace: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      if (grace || !frameLive(nodeId)) return;
      grace = setTimeout(() => setShownId(targetId), 1500);
    };
    check();
    const stop = onFrameChange(check);
    return () => {
      stop();
      clearTimeout(grace);
    };
  }, [mount, shown, slots, local, serverLive, nodeId]);

  const onShownRef = useRef(onShown);
  onShownRef.current = onShown;
  useEffect(() => {
    if (shown) onShownRef.current?.();
  }, [shown]);

  const sharp = sharpK > 1;
  return (
    <>
      {!shown && !hasParentUnder &&
        (under ? (
          <>
            <img className="bd-media bd-under" src={under} alt="" draggable={false} decoding="sync" />
            {underHd && <HdSnap src={underHd} />}
          </>
        ) : (
          <div className="bd-nopic bd-frame-wait" aria-hidden>
            <span>{title}</span>
          </div>
        ))}
      {mount && (
        <div
          className={`bd-sharp-clip${active ? " nodrag nowheel nopan" : ""}`}
          style={
            hasParentUnder
              ? { position: "absolute", inset: 0, pointerEvents: shown ? undefined : "none" }
              : undefined
          }
        >
          <div
            className="bd-sharp-inner"
            style={sharp ? { width: Math.round(w * sharpK), height: Math.round(h * sharpK), transform: `scale(${1 / sharpK})` } : undefined}
          >
            {slots.map((slot) => {
              const isShown = slot.id === shownId;
              const isIncoming = !isShown && shown;
              const style: CSSProperties | undefined =
                sharp || !isShown
                  ? {
                      ...(sharp ? { width: w, height: h, zoom: sharpK } : {}),
                      ...(isShown
                        ? {}
                        : isIncoming
                          ? { position: "absolute", inset: 0, opacity: 0, pointerEvents: "none" }
                          : { opacity: 0 }),
                    }
                  : undefined;
              return (
                <iframe
                  key={slot.id}
                  src={slot.url}
                  title={title}
                  className={className}
                  style={style}
                  onLoad={(e) => {
                    attachSameOriginFrame(e.currentTarget, onEscape);
                    if (local && !serverLive && hasUnder) return;
                    readyCancels.current.get(slot.id)?.();
                    // Give WebGL/canvas & remote pages a brief invisible paint settle before revealing over snapshot.
                    const paintGraceMs = hasUnder ? 80 : 0;
                    const cancel = whenFrameReady(
                      e.currentTarget,
                      () => {
                        const revealSlot = () => {
                          readyCancels.current.delete(slot.id);
                          setShownId(slot.id);
                          setSlots((cur) => (cur.length > 1 && cur.some((x) => x.id === slot.id) ? cur.filter((x) => x.id === slot.id) : cur));
                        };
                        if (!immediate && canvasIsMoving()) {
                          const cancelStill = whenCanvasStill(revealSlot);
                          readyCancels.current.set(slot.id, cancelStill);
                        } else {
                          revealSlot();
                        }
                      },
                      paintGraceMs,
                    );
                    readyCancels.current.set(slot.id, cancel);
                  }}
                  onError={() => {
                    if (local && hasUnder) return;
                  }}
                />
              );
            })}
          </div>
          <div className="bd-frame-shield" aria-hidden />
        </div>
      )}
    </>
  );
}

/**
 * High-DPI snapshot overlay over the small overview picture: waits until pan/zoom motion settles
 * before booting (preventing throwaway HD JPEG decodes mid-gesture), stays invisible until decoded,
 * and hides on error so slow or failed HD fetches never paint white over the card.
 */
function HdSnap({ src }: { src: string }) {
  // Wait briefly for zoom settle (80ms) before booting HD overlay, instead of waiting the full 200ms
  // canvas-still window, so fast zoom-in sharpens immediately without mid-zoom throwaway decodes.
  const [boot, setBoot] = useState(() => !canvasIsMoving());
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    if (boot) return;
    let t = window.setTimeout(() => setBoot(true), 80);
    const stop = whenCanvasStill(() => {
      clearTimeout(t);
      setBoot(true);
    });
    return () => {
      clearTimeout(t);
      stop();
    };
  }, [boot]);
  useEffect(() => {
    if (!boot) return;
    mounted.current = true;
    setLoaded(false);
    setFailed(false);
    return () => {
      mounted.current = false;
    };
  }, [boot, src]);
  if (!boot || failed) return null;
  return (
    <img
      className="bd-media bd-hd"
      src={src}
      alt=""
      draggable={false}
      decoding="async"
      style={loaded ? undefined : { opacity: 0 }}
      onLoad={(e) => {
        const img = e.currentTarget;
        const t0 = performance.now();
        const done = () => {
          if (mounted.current) {
            setLoaded(true);
          }
        };
        if (typeof img.decode === "function") img.decode().then(done, done);
        else done();
      }}
      onError={() => setFailed(true)}
    />
  );
}

/**
 * An image node large on screen: its own file over its picture. The file stays
 * invisible until it has decoded (never flashes blank while decoding a large PNG on mobile).
 */
function LiveImage({ url, title, under, hasParentUnder = false, onShown }: { url: string; title: string; under?: string | null; hasParentUnder?: boolean; onShown?: () => void }) {
  const [shown, setShown] = useState(!under && !hasParentUnder);
  const mounted = useRef(true);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const onShownRef = useRef(onShown);
  onShownRef.current = onShown;
  useEffect(() => {
    mounted.current = true;
    const img = imgRef.current;
    if (!shown && img && img.complete && img.naturalWidth > 0) {
      const done = () => {
        if (mounted.current) setShown(true);
      };
      if (typeof img.decode === "function") img.decode().then(done, done);
      else done();
    }
    return () => {
      mounted.current = false;
    };
  }, [url]);
  useEffect(() => {
    if (shown) onShownRef.current?.();
  }, [shown]);
  return (
    <>
      {under && !shown && !hasParentUnder && <img className="bd-media bd-under" src={under} alt="" draggable={false} decoding="sync" />}
      <img
        ref={imgRef}
        className="bd-media"
        src={url}
        alt={title}
        draggable={false}
        loading="eager"
        decoding="async"
        style={
          hasParentUnder
            ? { position: "absolute", inset: 0, opacity: shown ? 1 : 0, pointerEvents: shown ? undefined : "none" }
            : shown
              ? undefined
              : { opacity: 0 }
        }
        onLoad={(e) => {
          const img = e.currentTarget;
          const done = () => {
            if (mounted.current) setShown(true);
          };
          if (typeof img.decode === "function") img.decode().then(done, done);
          else done();
        }}
        onError={() => setShown(true)}
      />
    </>
  );
}

/** Zoom × device pixels above which the half-scale picture is stretched (0.5 × 1.2). */
const SHARP_AT = 0.6;
/** Screen px width above which a tall tiled snapshot overlays sharp viewport-culled tiles. */
const TILE_SHOW_PX = 120;
/** Max vertical tiles mounted simultaneously per tall node (bounds mobile WebKit decoded RGBA). */
const MAX_MOUNTED_TILES = 4;

/**
 * Viewport-culled vertical tiles over the small overview JPEG of a tall page snapshot
 * (`#tiles=<count>,<tileCssH>`). Re-renders only when the visible `[first, last]` tile range changes.
 */
function TiledSnap({ nodeId, w, h, base, count, tileCssH }: { nodeId: string; w: number; h: number; base: string; count: number; tileCssH: number }) {
  const range = useStore((s) => {
    const [tx, ty, zoom] = s.transform;
    if (!(zoom > 0) || !(s.height > 0) || !(h > 0)) return "";
    const pos = s.nodeLookup.get(nodeId)?.internals.positionAbsolute;
    if (!pos) return "";
    if (s.width > 0) {
      const viewX0 = -tx / zoom;
      const viewX1 = viewX0 + s.width / zoom;
      if (pos.x + w <= viewX0 || pos.x >= viewX1) return "";
    }
    const viewY0 = -ty / zoom;
    const viewY1 = viewY0 + s.height / zoom;
    // Prefetch half a viewport above and below so vertical panning lands on already-decoded tiles.
    const pad = (0.5 * s.height) / zoom;
    const localY0 = viewY0 - pad - pos.y;
    const localY1 = viewY1 + pad - pos.y;
    if (localY1 <= 0 || localY0 >= h) return "";
    let first = Math.max(0, Math.floor(localY0 / tileCssH));
    let last = Math.min(count - 1, Math.floor(Math.max(0, localY1 - 1) / tileCssH));
    if (last - first + 1 > MAX_MOUNTED_TILES) {
      const midLocal = (viewY0 + viewY1) / 2 - pos.y;
      const midTile = Math.max(0, Math.min(count - 1, Math.floor(midLocal / tileCssH)));
      first = Math.max(0, Math.min(count - MAX_MOUNTED_TILES, midTile - Math.floor((MAX_MOUNTED_TILES - 1) / 2)));
      last = Math.min(count - 1, first + MAX_MOUNTED_TILES - 1);
    }
    return `${first}:${last}`;
  });
  if (!range) return null;
  const sep = range.indexOf(":");
  const first = Number(range.slice(0, sep));
  const last = Number(range.slice(sep + 1));
  return (
    <div className="bd-tiles">
      {Array.from({ length: last - first + 1 }, (_, k) => {
        const i = first + k;
        const y = i * tileCssH;
        const sliceH = i === count - 1 ? Math.max(1, h - y) : Math.min(tileCssH, Math.max(1, h - y));
        return (
          <img
            key={i}
            className="bd-tile"
            src={snapTileUrl(base, i)}
            alt=""
            draggable={false}
            decoding="async"
            style={{ top: `${(y / h) * 100}%`, height: `${(sliceH / h) * 100}%` }}
          />
        );
      })}
    </div>
  );
}
const ReloadIcon = () => <ArrowClockwise size={16} />;
const OpenIcon = () => <Open size={16} />;

/** One quiet line: model · ~cost, or the source site, then the file and the size. */
function metaLine(d: BoardNode, w: number, h: number): string {
  const m = d.meta ?? {};
  const parts: string[] = [];
  if (typeof m.model === "string") parts.push(m.model);
  if (typeof m.costUsd === "number") parts.push(`~$${m.costUsd < 0.1 ? m.costUsd.toFixed(3) : m.costUsd.toFixed(2)}`);
  if (typeof m.site === "string") parts.push(m.site);
  parts.push(d.src ? d.src.split("/").slice(-2).join("/") : d.state === "failed" ? "failed" : "placeholder", `${w}×${h}`);
  return parts.join(" · ");
}

/** A placeholder with no progress for this long looks stale ("no update for 12 min"). */
const STALE_MS = 10 * 60_000;

/** Re-render every `ms`; read the clock at render time, so new props never meet an old time. */
function useNow(ms: number) {
  const [, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), ms);
    return () => clearInterval(t);
  }, [ms]);
  return Date.now();
}

function since(ms: number): string {
  const s = Math.max(0, ms / 1000);
  if (s < 60) return `${Math.floor(s)} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  const m = Math.floor((s % 3600) / 60);
  return `${Math.floor(s / 3600)} h${m ? ` ${m} min` : ""}`;
}

/** A placeholder's state now: failed, working (a progress line came), waiting; stale = no word for 10 min. */
function phState(data: BoardNode, now: number, progress?: Progress) {
  const failed = data.state === "failed";
  const born = Date.parse(data.createdAt);
  const last = progress ? Date.parse(progress.at) : born;
  const stale = !failed && now - last > STALE_MS;
  const status = failed ? "failed" : progress ? "working" : "waiting";
  return { failed, born, last, stale, status };
}

function Placeholder({ data, w, h, progress }: { data: BoardNode; w: number; h: number; progress?: Progress }) {
  const now = useNow(60_000);
  const { failed, stale, status } = phState(data, now, progress);
  // The wave's period across the box, 1.4 waves a card (CSS .bd-ph-dots): one shift in x = one period.
  const shift = Math.round((w + h) / 1.4);
  return (
    <div className={`bd-ph ${status}${stale ? " stale" : ""}`}>
      {!failed && <div className="bd-ph-dots" style={{ "--ph-s": shift } as CSSProperties} aria-hidden />}
    </div>
  );
}

/**
 * A placeholder's words, under it in the caption's place and look (canvas units, Paper Mono, hidden far out):
 * the brief, the last progress line (`freym progress`) with its bar meter, or the failed reason in the accent,
 * then who · state · time. One line each (3 at most: src/layout.ts PH_ZONE), all of it when selected.
 */
function PlaceholderWords({ data, progress }: { data: BoardNode; progress?: Progress }) {
  const now = useNow(15_000);
  const { failed, born, last, stale, status } = phState(data, now, progress);
  const pct = typeof progress?.pct === "number" ? Math.max(0, Math.min(100, progress.pct)) : undefined;
  const foot = [data.agent, status, stale ? `no update for ${since(now - last)}` : failed ? "" : since(now - born)].filter(Boolean).join(" · ");
  return (
    <div className={`bd-ph-words ${status}`}>
      {data.brief && <div className="bd-ph-brief">{data.brief}</div>}
      {progress && !failed && (
        <div className="bd-ph-progress">
          {pct !== undefined && (
            <span className="bd-ph-bar" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
              <span style={{ width: `${pct}%` }} />
            </span>
          )}
          {typeof progress.done === "number" && typeof progress.total === "number" && progress.total > 0 && (
            <span className="bd-ph-count">{progress.done}/{progress.total}</span>
          )}
          <span className="bd-ph-text">{progress.text}</span>
        </div>
      )}
      {failed && <div className="bd-ph-error">{data.error ?? "failed"}</div>}
      <div className="bd-ph-foot">{foot}</div>
    </div>
  );
}

/** The width of the «…» menu (styles.css .bd-node-menu; the Mac's is wider: .bd-node-menu.wide). */
const NODE_MENU_WIDE = 200;
/** With «Clone at width» (a page): room for «Desktop  1440 × 900». */
const NODE_MENU_CLONE = 232;
const MENU_GAP = 8;

/** Where the «…» menu opens: `top`, `left`, and `above` = the bottom it takes when it opens over the «…». */
type MenuAt = { top: number; left: number; above: number };

function menuAt(button: HTMLElement, width: number): MenuAt {
  const r = button.getBoundingClientRect();
  const node = button.closest(".react-flow__node")?.getBoundingClientRect();
  const top = Math.max(r.bottom, node ? node.top : r.bottom) + MENU_GAP;
  const right = node ? Math.min(r.right, node.right - MENU_GAP) : r.right;
  const left = Math.max(MENU_GAP, Math.min(right - width, canvasW() - width - MENU_GAP));
  return { top, left, above: r.top - MENU_GAP };
}

type MenuItem = { label: string; icon: JSX.Element; onClick: () => void; danger?: boolean; hint?: string; disabled?: boolean } | { sep: true } | { head: string };

/**
 * «Clone at width»: the
 * standard screen sizes a page is cloned at, beside it, on the same file.
 */
export const CLONE_SIZES = [
  { name: "Phone", w: 390, h: 844 },
  { name: "Tablet", w: 768, h: 1024 },
  { name: "Laptop", w: 1280, h: 800 },
  { name: "Desktop", w: 1440, h: 900 },
] as const;

/** A screen's own shape, outline, its long side 13 px: tall for a phone, wide for a desktop. */
function ScreenShape({ w, h }: { w: number; h: number }) {
  const k = 13 / Math.max(w, h);
  const rw = Math.max(6, w * k);
  const rh = Math.max(6, h * k);
  return (
    <svg width={16} height={16} viewBox="0 0 16 16" aria-hidden>
      <rect x={(16 - rw) / 2} y={(16 - rh) / 2} width={rw} height={rh} rx={1.5} fill="none" stroke="currentColor" strokeWidth={1} />
    </svg>
  );
}

/**
 * The «…» in a node's label (shown on hover, selection, active, or while open). The menu itself is
 * mounted lazily in `NodeMoreMenu` only when opened so closed nodes on large boards stay zero-cost.
 */
function NodeMore({ id, data, gone, covered, page }: { id: string; data: BoardNode; gone: boolean; covered: boolean; page?: { w: number; h: number } }) {
  const [at, setAt] = useState<MenuAt | null>(null);
  const width = page ? NODE_MENU_CLONE : NODE_MENU_WIDE;
  return (
    <>
      <IconButton
        on={Boolean(at)}
        className="bd-more nodrag"
        label="More"
        aria-expanded={Boolean(at)}
        onClick={(e) => {
          e.stopPropagation();
          if (at) return setAt(null);
          setAt(menuAt(e.currentTarget, width));
        }}
      >
        <More size={16} />
      </IconButton>
      {at && <NodeMoreMenu id={id} data={data} gone={gone} covered={covered} page={page} at={at} onClose={() => setAt(null)} />}
    </>
  );
}

function NodeMoreMenu({
  id,
  data,
  gone,
  covered,
  page,
  at,
  onClose,
}: {
  id: string;
  data: BoardNode;
  gone: boolean;
  covered: boolean;
  page?: { w: number; h: number };
  at: MenuAt;
  onClose: () => void;
}) {
  const ctx = useContext(BoardCtx);
  const items: MenuItem[] = [
    { label: "Copy link", hint: "⌘L", icon: <Link size={16} variant="outline" />, onClick: () => ctx.copyLink([id]) },
    { sep: true },
    covered
          ? { label: "Remove from cover", icon: <Dismiss size={16} variant="outline" />, onClick: () => ctx.setCover(id, false) }
          : { label: "Add to project cover", icon: <Image size={16} variant="outline" />, onClick: () => ctx.setCover(id, true) },
        // A page (a local HTML page or a site): the same file beside it at a standard width.
        ...(page
          ? [
              { sep: true } as const,
              { head: "Clone at width" },
              ...CLONE_SIZES.map((c) => ({
                label: c.name,
                hint: `${c.w} × ${c.h}`,
                icon: <ScreenShape w={c.w} h={c.h} />,
                // Its own size already: nothing to clone.
                disabled: page.w === c.w && page.h === c.h,
                onClick: () => ctx.cloneAt(id, c.w, c.h),
              })),
            ]
          : []),
      ];
  return (
    <NodeMenu
      at={at}
      wide
      clone={!!page}
      items={items.map((it) =>
        "onClick" in it
          ? {
              ...it,
              onClick: () => {
                onClose();
                it.onClick();
              },
            }
          : it,
      )}
      onClose={onClose}
    />
  );
}

function NodeMenu({ at, wide, clone, items, onClose }: { at: MenuAt; wide: boolean; clone?: boolean; items: MenuItem[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useDismiss(ref, onClose, ".bd-more");
  // Its height is known only once it is drawn: no room under the «…» = over it; no room there either = as low
  // as the window lets it. Before the paint, so it never shows at the wrong place.
  const [top, setTop] = useState(at.top);
  useLayoutEffect(() => {
    const h = ref.current?.offsetHeight ?? 0;
    const max = window.innerHeight - MENU_GAP;
    setTop(at.top + h <= max ? at.top : at.above - h >= MENU_GAP ? at.above - h : Math.max(MENU_GAP, max - h));
  }, [at]);
  // A finger that pans or pinches sends no mousedown: any press outside closes it too, so the menu
  // never stays at its old place while the canvas moves under it.
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const down = (e: PointerEvent) => {
      const t = e.target as HTMLElement | null;
      if (!ref.current?.contains(t) && !t?.closest?.(".bd-more")) close.current();
    };
    window.addEventListener("pointerdown", down, true);
    return () => window.removeEventListener("pointerdown", down, true);
  }, []);
  return createPortal(
    <div ref={ref} className={`bd-menu bd-node-menu bd-panel${wide ? " wide" : ""}${clone ? " clone" : ""}`} role="menu" style={{ top, left: at.left }}>
      {items.map((it, i) =>
        "sep" in it ? (
          <div key={`sep${i}`} className="bd-menu-sep" role="separator" />
        ) : "head" in it ? (
          <div key={`head${i}`} className="bd-menu-head">
            {it.head}
          </div>
        ) : (
          <button key={it.label} className={`bd-menu-item bd-menu-icon${it.danger ? " bd-menu-del" : ""}`} role="menuitem" disabled={it.disabled} onClick={it.onClick}>
            {it.icon}
            {it.label}
            {it.hint && <small>{it.hint}</small>}
          </button>
        ),
      )}
    </div>,
    document.body,
  );
}


function HtmlNodeView({ id, data, selected, width, height }: NodeProps<HtmlNodeType>) {
  const ctx = useContext(BoardCtx);
  const active = ctx.activeId === id;
  const note = ctx.notes[id];
  const fresh = ctx.fresh.has(id);
  // On the project's cover: a quiet «cover ·» in the meta line (shown on hover and when selected).
  const covered = ctx.covered.has(id);
  const busyBy = ctx.busy.get(id);
  const agentCursor = ctx.agentCursors.get(id);
  const src = data.src;
  // The file's changes, less this node's own hand edits (its frame has them; other nodes of the file reload).
  const rev = src ? (ctx.revs[src] ?? 0) - (ctx.ownRevs[id] ?? 0) : 0;
  const baseUrl = src ? artifactUrl(ctx.artifactBase, { id, src, root: data.root }) : "";
  // Chrome shows what it has of an address again: a changed picture gets a new address.
  const busts = Boolean(src) && mediaKind(src!) === "image";
  const bustedBase = busts && rev > 0 && baseUrl && !isUrl(src ?? "") ? `${baseUrl}${baseUrl.includes("?") ? "&" : "?"}v=${rev}` : baseUrl;
  const url = src && isUrl(src) && data.preset ? withPresetUrl(bustedBase, data.preset) : bustedBase;
  // The address for "Open in a new tab".
  const openUrl = typeof data.meta?.source === "string" ? data.meta.source : src && isUrl(src) && data.preset ? withPresetUrl(baseUrl, data.preset) : baseUrl;
  const kind = src ? mediaKind(src) : null;
  const snap = ctx.snaps[id];
  const w = Math.round(width ?? data.w);
  const h = Math.round(height ?? data.h);
  const tiles = parseSnapTiles(snap);
  const smallSnap = tiles ? tiles.base : snap;
  const isPage = Boolean(src) && kind === null;
  // One decoupled zoom-only bitmask subscription (0 invocations during pan; 1 integer compare on zoom).
  const zMask = useHtmlZoomMask(w, h, isPage, Boolean(tiles));
  const big = (zMask & ZF_BIG) !== 0;
  const imgBig = (zMask & ZF_IMG_BIG) !== 0;
  const nearKept = (zMask & ZF_NEAR_KEPT) !== 0;
  const labelled = (zMask & ZF_LABELLED) !== 0;
  const viewable = (zMask & ZF_VIEWABLE) !== 0;
  const sharp = (zMask & ZF_SHARP) !== 0;
  const showTiles = (zMask & ZF_TILES) !== 0;
  const hd = !tiles && snap?.endsWith("#hd") ? snap.replace(/\.jpg(\?[^#]*)?#hd$/, ".hd.jpg$1") : null;
  const bigPage = (zMask & ZF_BIG_PAGE) !== 0;
  // Overview zoom cutoff (< 12%): never run or hold parked live iframes when pages are tiny thumbnails.
  const overview = (zMask & ZF_OVERVIEW) !== 0 && !allLive && !active;
  // On mobile/touch (iOS Chrome/Safari WebKit), mounting a mega-tall/wide live iframe inside the transformed
  // canvas OOM-crashes the tab. Keep oversized pages on their still picture and let users tap ↗ to open natively.
  const mobileStill = IS_COARSE && !allLive && isPage && isMobileOversizedFrame(w, h);
  const stillOnly = mobileStill;
  const alone = useIsAloneSelected(selected && (kind === "image" || isPage));
  // A video plays only when it is selected; a page also runs live when it is large on screen, used
  // lately, or one of few still pages in view (Mac's own canvas only; src/livepages.ts, ui/autoLive.ts).
  // A page whose settings node is actively selected/tweaked runs live immediately; one that merely holds
  // saved values stays on its picture far out and goes live once ≥ KEPT_PX wide on screen.
  const keptNow = ctx.keptNow.has(id) && labelled;
  const kept = keptNow || (ctx.kept.has(id) && nearKept);
  const recent = useRecentPage(id);
  const inView = useAutoLive(id);
  const largeSlot = useLargeLive(id);
  const near = useNearLive(id);
  const loaded = useLoadedPage(id);
  const lookedAt = useKeptPage(id);
  const off = useOffScreen(id);
  const weight = useWeight(id);
  useEffect(() => {
      if (isPage && (active || alone)) touchPage(id);
    }, [isPage, active, alone, id]);
  // A page whose picture is old (a resize, an edit: App.tsx `stale`) and that holds a live slot shows its
  // HTML until the new picture comes, never the old layout. A selected page with a picture stays on its
  // picture when zoomed so far out that even its label hides (< 56 screen px).
  // Off the screen no reason counts (`off`: since the view stopped last, ui/ViewLive.tsx; also a page that a pan brings
  // back, until the pan ends). It must not depend on `loaded`: a page that ran, stood still at once and lost its place to
  // the next one ran again, without end. With 9 used pages the canvas stopped.
  const canRest = isPage && !stillOnly && Boolean(src) && !isUrl(src!);
  const why =
    !stillOnly && isPage && !overview && !(canRest && off)
      ? pageLiveWhy({
          snap: Boolean(snap),
          active,
          selected: selected && (labelled || !snap),
          kept,
          oldpic: Boolean(snap) && ctx.nopicLive.has(id),
          big: bigPage && largeSlot,
          moving: weight === "moving",
          focus: largeSlot,
          near: near || ctx.gpuFocusIds.has(id),
          recent,
          view: inView,
        })
      : null;
  // It ran live and has no reason any more: it stays loaded and stands still (ui/parkedPages.ts), never back to a picture
  // while there is room. A web address has no script of ours in it: it cannot be stopped (`canRest` above).
  // Its picture is old and it has no reason to run: never the old picture as if it was the page: the box with its title, until the new picture comes. The last pages the user looked at stay loaded: they load the
  // new file in place, run for ENTRANCE_MS and stand still again, so the user who edits one finds it there.
  const outdated = isPage && !stillOnly && Boolean(snap) && ctx.stale.has(id);
  // The last pages the user looked at stay drawn off the screen (ui/App.tsx keeps them): they stand still there.
  const idle = why === null;
  const rests = canRest && idle && loaded && (!outdated || lookedAt);
  const outWaits = outdated && idle && !rests;
  const live = stillOnly
    ? false
      : isPage
        ? why !== null || rests
        : !snap || (kind === "image" ? big || alone : active || (selected && labelled));
  // Live only for an old picture (the perf log's reason «oldpic», ui/Perf.tsx).
  const oldLive = why === "oldpic";
  // A page with no picture yet: only the few that App.tsx
  // picks (nearest the middle of the view) run live; the others wait as a grey box with their title.
  // Selected, double-clicked, a settings node's page and `?live=all` still run live.
  const waits =
    outWaits ||
    (!stillOnly && !snap && !!src && kind === null && !allLive && !active && !selected && !kept && !ctx.nopicLive.has(id));
  // Its file is not on this Mac (a second Mac in private mode, a file moved by hand): the path, never a 404 page.
  const gone = !!src && ctx.missing.has(id);
  const runs = canRest && why !== null && !rests && !waits && !gone;
  const used = runs && why !== "view" && why !== "nopic" && why !== "oldpic";
  useEffect(() => {
    if (runs) runPage(id, used);
    else if (rests) restPage(id, isNopicOversizedFrame(w, h));
    else dropPage(id);
  }, [runs, used, near, rests, id, w, h]);
  useEffect(() => () => dropPage(id), [id]);
  const isSvg = Boolean(src) && kind === "image" && /\.svg(?:[?#].*)?$/i.test(src!);
  // Cap HTML iframe sharp vector scale strictly by physical device-pixel budget (<= 9000px side, <= 48MP area, maxK <= 4):
  // allows k=3 for 1360x820 / 1440x900 desktop boards (crisp even at 400-600% zoom) and k=4 for phone frames
  // while keeping giant tall pages at k=1 (no surface reallocation blinks or VRAM explosions).
  const dpr = typeof window !== "undefined" ? Math.max(1, window.devicePixelRatio || 1) : 2;
  const pageMaxK = isPage
    ? Math.max(
        1,
        Math.min(
          4,
          Math.floor(9000 / (Math.max(1, w, h) * dpr)),
          Math.floor(Math.sqrt(48_000_000 / (Math.max(1, w * h) * dpr * dpr))),
        ),
      )
    : 16;
  const sharpK = useSharpScale(id, w, h, {
    enabled: live && !waits && !gone && (isSvg || (isPage && SUPPORTS_IFRAME_ZOOM && pageMaxK > 1)),
    maxK: isPage ? pageMaxK : undefined,
  });
  const isWarmableImage = kind === "image" && !isSvg && Boolean(url);
  const gpuWarming = ctx.gpuMode && (Boolean(smallSnap) || isWarmableImage) && !outdated && !gone && !ctx.readyDomIds.has(id);
  // Keep the snapshot mounted in place across `!live -> live` until 220 ms after the live surface
  // paints on top of it (classic DOM mode). In GPU mode, WebGL2 IS the persistent HD snapshot underneath,
  // so DOM never redundantly mounts `smallSnap` behind an already-shown live iframe!
  const usesPersistentSnap = !ctx.gpuMode && Boolean(smallSnap) && !outdated && (isPage || (kind === "image" && !isSvg));
  const [liveReady, setLiveReady] = useState(false);
  const [warmLate, setWarmLate] = useState(false);
  const liveReadyTimer = useRef<ReturnType<typeof setTimeout>>();
  const readyRaf = useRef(0);
  useEffect(() => {
    if (!live || outdated || (!usesPersistentSnap && !warmLate)) {
      clearTimeout(liveReadyTimer.current);
      setLiveReady(false);
    }
    return () => clearTimeout(liveReadyTimer.current);
  }, [live, outdated, usesPersistentSnap, warmLate]);
  useEffect(() => {
    if (!ctx.gpuMode || liveReady) setWarmLate(false);
  }, [ctx.gpuMode, liveReady]);
  useEffect(() => () => cancelAnimationFrame(readyRaf.current), []);
  const markDomReadyRef = useRef(ctx.markDomReady);
  markDomReadyRef.current = ctx.markDomReady;
  const gpuModeRef = useRef(ctx.gpuMode);
  gpuModeRef.current = ctx.gpuMode;
  // Non-live / non-warmable nodes release GPU ownership immediately; live iframes/images wait for `onShown`
  // (with a 3.5s safety fallback that mounts the DOM snapshot underneath so slow pages never flash white).
  const waitsLiveWarm = gpuWarming && live && !waits && !gone && Boolean(src) && (isPage || (kind === "image" && !isSvg));
  useEffect(() => {
    if (!gpuWarming) return;
    if (!waitsLiveWarm) {
      markDomReadyRef.current(id);
      return;
    }
    const fallback = setTimeout(() => {
      setWarmLate(true);
      markDomReadyRef.current(id);
    }, 3500);
    return () => clearTimeout(fallback);
  }, [gpuWarming, waitsLiveWarm, id]);
  const markLiveShown = useCallback(() => {
    // Hand off GPU -> DOM ownership on the next animation frame after the live surface paints at opacity: 1.
    if (gpuModeRef.current) {
      cancelAnimationFrame(readyRaf.current);
      readyRaf.current = requestAnimationFrame(() => {
        readyRaf.current = 0;
        markDomReadyRef.current(id);
      });
    }
    clearTimeout(liveReadyTimer.current);
    liveReadyTimer.current = setTimeout(() => {
      setLiveReady(true);
    }, 220);
  }, [id]);

  return (
    <div
      className={`bd-node nokey${active ? " active" : ""}${selected ? " selected" : ""}${fresh ? " fresh" : ""}${ctx.flash.has(id) ? " flash" : ""}${busyBy ? " busy" : ""}${kept ? " kept" : ""}${oldLive ? " oldpic" : ""}${gpuWarming ? " bd-gpu-warming" : ""}`}
      data-snap={snap ? "1" : undefined}
      data-live={rests ? "parked" : !waits && why ? why : undefined}
      data-weight={isPage ? (weight ?? "unknown") : undefined}
      style={{ "--w": w } as CSSProperties}
    >
      {selected && (
        <NodeResizer
          isVisible
          autoScale={false}
          keepAspectRatio={kind === "image" || kind === "video"}
          minWidth={120}
          minHeight={80}
          onResizeStart={() => ctx.resizeStart(id)}
          onResizeEnd={(_e, r) => ctx.resizeEnd(id, r)}
        />
      )}
      {(labelled || (alone && mobileStill)) && !gpuWarming && (
      <div className="bd-label">
        <NodeTitle title={data.title} onRename={(next) => ctx.setTitle(id, next)} />
        {fresh && <span className="bd-new-dot" title="New from the agent: click the node to mark it as checked" />}
        {note?.star && (
          <button className="bd-badge star nodrag" title="The agent's pick: open the note" onClick={() => ctx.openThread(id)}>
            <Star size={14} variant="outline" />
          </button>
        )}
        <span className="bd-meta">{covered ? `cover · ${metaLine(data, w, h)}` : metaLine(data, w, h)}</span>
        {/* A task or comment in work names this node (SPEC §9): who works on it, until it is done. */}
        {/* Not while selected: the label's tools need the room (the field's row says who works). */}
        {busyBy && !selected && (
          <span className="bd-busy-by" title={`${busyBy} works on this`}>
            <span className="bd-spin" aria-hidden />
            {busyBy}
          </span>
        )}
        {/* No comment button or badge here: comments are pins, put with the comment tool (C), ui/Pins.tsx. */}
        {src && (
          <span className="bd-tools">
            {/* The Edit tool on this page; E works too. */}
            {ctx.canEdit(id) && (
              <button
                className="bd-edit-pill nodrag"
                title="Edit this page by hand: move, resize, type and copy blocks (E)"
                onClick={(e) => {
                  e.stopPropagation();
                  ctx.startEdit(id);
                }}
              >
                <SelectObject size={14} variant="outline" />
                Edit
              </button>
            )}
            <IconButton
              className="nodrag"
              label="Reload"
              onClick={() => ctx.reload(src)}
            >
              <ReloadIcon />
            </IconButton>
            {openUrl && (
              <IconButton
                className="nodrag"
                href={openUrl}
                target="_blank"
                rel="noopener noreferrer"
                label={data.meta?.source ? "Open the source page" : "Open in a new tab"}
              >
                <OpenIcon />
              </IconButton>
            )}
            <NodeMore id={id} data={data} gone={gone} covered={covered} page={kind === null && !gone ? { w, h } : undefined} />
          </span>
        )}
      </div>
      )}
      {!src ? (
        <Placeholder data={data} w={w} h={h} progress={ctx.progress[id]} />
      ) : gone ? (
        <div className="bd-nopic" title={`${src} is not on this computer`}>
          <span>Not on this computer · {src}</span>
        </div>
      ) : waits ? (
        <div className="bd-nopic" title="Its picture is on the way: select the page to see it live now">
          <span>{data.title}</span>
        </div>
      ) : (
        <>
          {!gpuWarming && smallSnap && (!live || ((usesPersistentSnap || warmLate) && !liveReady)) && (
            <>
              <img className="bd-media" src={smallSnap} alt={data.title} draggable={false} decoding="async" />
              {/* Over the small overview: tall pages overlay viewport-culled tiles (<= 4 at once, mobile + desktop); normal pages upgrade to #hd. */}
              {tiles ? (
                showTiles && <TiledSnap nodeId={id} w={w} h={h} base={tiles.base} count={tiles.count} tileCssH={tiles.tileCssH} />
              ) : (
                !live && !mobileStill && sharp && hd && <HdSnap src={hd} />
              )}
            </>
          )}
          {!live ? (
            !smallSnap && (
              <div className="bd-nopic" title={data.title}>
                <span>{data.title}</span>
              </div>
            )
          ) : kind === "image" ? (
            isSvg ? (
              <SharpSvg key={rev} url={url} title={data.title} w={w} h={h} k={sharpK} nodeId={id} rev={rev} className="bd-media" preserveAspectRatio="xMidYMid meet" />
            ) : smallSnap || ctx.gpuMode ? (
              <LiveImage
                key={rev}
                url={url}
                title={data.title}
                under={usesPersistentSnap || ctx.gpuMode ? undefined : sharp && hd ? hd : smallSnap}
                hasParentUnder={usesPersistentSnap || (ctx.gpuMode && (Boolean(smallSnap) || isWarmableImage) && !outdated)}
                onShown={markLiveShown}
              />
            ) : (
              <img key={rev} className="bd-media" src={url} alt={data.title} draggable={false} loading={selected ? "eager" : "lazy"} />
            )
          ) : kind === "video" ? (
            // A video plays only when it is selected; otherwise it shows its first frame
            // (#t=0.001 makes Safari draw it too). A new key resets it to the start.
            <video
              key={`${rev}:${selected || active}`}
              className={`bd-media${active ? " nodrag nowheel" : ""}`}
              src={selected || active ? url : `${url}#t=0.001`}
              autoPlay={selected || active}
              preload={selected || active ? "auto" : "metadata"}
              muted
              loop
              playsInline
              controls={active}
              poster={smallSnap}
            />
          ) : (
            <LiveFrame
              nodeId={id}
              url={url}
              rev={rev}
              title={data.title}
              under={usesPersistentSnap || (ctx.gpuMode && Boolean(smallSnap) && !outdated) || outdated ? undefined : smallSnap}
              underHd={usesPersistentSnap || (ctx.gpuMode && Boolean(smallSnap) && !outdated) || outdated || mobileStill || !sharp ? null : hd}
              hasParentUnder={usesPersistentSnap || (ctx.gpuMode && Boolean(smallSnap) && !outdated)}
              onShown={markLiveShown}
              active={active}
              onEscape={ctx.deactivate}
              className={active ? "nodrag nowheel nopan" : undefined}
              immediate={active || selected || keptNow || oldLive || ctx.gpuFocusIds.has(id)}
              paused={rests}
              local={!isUrl(src)}
              serverLive={ctx.live}
              reconnectEpoch={ctx.reconnectEpoch}
              getSettings={!isUrl(src) ? () => ctx.settingsValues(id) : undefined}
              w={w}
              h={h}
              sharpK={sharpK}
            />
          )}
        </>
      )}
      {labelled && agentCursor && <NodeAgentCursor nodeId={id} w={w} h={h} cursor={agentCursor} />}
      {/* The caption: a short line under the node, in canvas units (src/layout.ts keeps room for 3 lines). */}
      {/* A placeholder's words go there too, over its caption (src/layout.ts footOf keeps room for both). */}
      {!src ? (
        <div className="bd-ph-under">
          <PlaceholderWords data={data} progress={ctx.progress[id]} />
          {data.caption && (
            <div className="bd-caption">
              <MdInline text={data.caption} />
            </div>
          )}
        </div>
      ) : (
        !gpuWarming && data.caption && (
          <div className="bd-caption">
            <MdInline text={data.caption} />
          </div>
        )
      )}
      {/* The in-port of a settings node's wire (React Flow draws an edge between handles only). */}
      {ctx.wired.has(id) && <Handle type="target" position={Position.Left} isConnectable={false} className="bd-port in" />}
      {!active && selected && src && kind !== "image" && (
        mobileStill ? (
          <a
            className="bd-hint bd-panel nodrag"
            href={openUrl}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
          >
            Open page ↗
          </a>
        ) : (
          <div className="bd-hint bd-panel">
            {kind === "video"
              ? "Double-click for controls"
                : "Double-click to interact"}
          </div>
        )
      )}
    </div>
  );
}

export const HtmlNode = memo(HtmlNodeView);
