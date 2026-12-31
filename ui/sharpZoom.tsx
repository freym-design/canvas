// High-zoom vector sharpness:
// React Flow zooms the whole canvas with CSS `transform: translate(...) scale(Z)`, which hits
// Chromium and WebKit compositor raster scale caps above ~200–400% (or 100% for <img src="*.svg">),
// stretching bitmaps into visible pixels.
// Once pan/pinch settles (`whenCanvasStill`), nodes visible in the viewport step up their own
// layout/vector scale `k` (powers of 2: 1, 2, 4, 8, 16) inside a `transform: scale(1 / k)` wrapper
// so the net transform scale drops back near 1.0 and vectors rasterize at native Retina resolution.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useStoreApi } from "@xyflow/react";
import { canvasIsMoving, whenCanvasStill } from "./pinch";

/**
 * Chromium propagates CSS `zoom` on an <iframe> into the frame's devicePixelRatio while keeping
 * innerWidth, 100vw/vh, @media breakpoints, scrollY, and pointer coordinates intact.
 * WebKit/Safari (including iOS CriOS) breaks dynamic iframe zoom and multiplies @media width;
 * Firefox ignores zoom on iframe contents. Gate iframe zoom strictly to desktop/Chromium Blink.
 */
export const SUPPORTS_IFRAME_ZOOM =
  typeof navigator !== "undefined" &&
  /Chrome\/|Chromium\/|Edg\//.test(navigator.userAgent) &&
  !/Firefox\//.test(navigator.userAgent);

const IS_COARSE = typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;

/** Quantize canvas zoom into power-of-2 buckets with hysteresis so hovering near a step never flickers. */
export function quantizeSharp(zoom: number, prev: number, maxK = IS_COARSE ? 4 : 16): number {
  if (!(zoom > 1.15)) return 1;
  if (prev === 1 && zoom <= 1.25) return 1;
  // Hysteresis band: keep current bucket while zoom stays in [prev * 0.48, prev * 1.12].
  if (prev > 1 && zoom >= prev * 0.48 && zoom <= Math.min(maxK, prev * 1.12)) return Math.min(prev, maxK);
  let k = 2;
  while (k < maxK && k < zoom * 0.9) k *= 2;
  return Math.min(k, maxK);
}

/**
 * Shared per-canvas manager so panning/zooming runs O(1) work per frame (one store listener and
 * one `whenCanvasStill` timer for the whole board instead of one per mounted node).
 */
type SharpEntry = {
  nodeId: string;
  maxK: number;
  sizeRef: { current: { w: number; h: number } };
  kRef: { current: number };
  setK: (k: number) => void;
};
type StoreLike = ReturnType<typeof useStoreApi>;
type SharpManager = {
  add: (e: SharpEntry) => void;
  remove: (e: SharpEntry) => void;
};

const managers = new WeakMap<StoreLike, SharpManager>();

function getSharpManager(store: StoreLike): SharpManager {
  const have = managers.get(store);
  if (have) return have;

  const entries = new Set<SharpEntry>();
  let active = 0;
  let scheduled = false;
  let cancelStill: (() => void) | null = null;
  let unsub: (() => void) | null = null;
  let prevX = NaN;
  let prevY = NaN;
  let prevZ = NaN;

  const computeK = (st: ReturnType<StoreLike["getState"]>, e: SharpEntry): number => {
    const [tx, ty, zoom] = st.transform;
    if (!(zoom > 1.15)) return 1;
    const internal = st.nodeLookup.get(e.nodeId);
    const pos = internal?.internals.positionAbsolute;
    if (pos && st.width > 0 && st.height > 0) {
      const nw = internal.measured.width ?? e.sizeRef.current.w;
      const nh = internal.measured.height ?? e.sizeRef.current.h;
      const pad = 120;
      const left = pos.x * zoom + tx;
      const top = pos.y * zoom + ty;
      const right = left + nw * zoom;
      const bottom = top + nh * zoom;
      if (right < -pad || left > st.width + pad || bottom < -pad || top > st.height + pad) return 1;
    }
    return quantizeSharp(zoom, e.kRef.current, e.maxK);
  };

  const evaluateAll = () => {
    const st = store.getState();
    let nextActive = 0;
    for (const e of entries) {
      const next = computeK(st, e);
      if (next !== e.kRef.current) {
        e.kRef.current = next;
        e.setK(next);
      }
      if (next > 1) nextActive++;
    }
    active = nextActive;
  };

  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    cancelStill = whenCanvasStill(() => {
      scheduled = false;
      cancelStill = null;
      evaluateAll();
    });
  };

  const start = () => {
    if (unsub) return;
    const t0 = store.getState().transform;
    prevX = t0[0];
    prevY = t0[1];
    prevZ = t0[2];
    unsub = store.subscribe((s) => {
      const t = s.transform;
      if (t[0] === prevX && t[1] === prevY && t[2] === prevZ) return;
      prevX = t[0];
      prevY = t[1];
      prevZ = t[2];
      // Fast path at normal zoom (<= 115%) with no active sharp nodes: zero timers, zero loops.
      if (!(t[2] > 1.15) && active === 0) return;
      schedule();
    });
  };

  const stop = () => {
    cancelStill?.();
    cancelStill = null;
    scheduled = false;
    unsub?.();
    unsub = null;
  };

  const mgr: SharpManager = {
    add(e) {
      entries.add(e);
      start();
      if (store.getState().transform[2] > 1.15) schedule();
    },
    remove(e) {
      entries.delete(e);
      if (e.kRef.current > 1) {
        e.kRef.current = 1;
        active = Math.max(0, active - 1);
      }
      if (entries.size === 0) {
        stop();
        managers.delete(store);
      }
    },
  };
  managers.set(store, mgr);
  return mgr;
}

/**
 * Returns the settled vector scale `k` (1, 2, 4, 8, 16) for a single canvas node.
 * Stays at `1` during active pan/pinch, at normal zoom (<= 125%), and for off-screen nodes
 * so zooming stays 60 fps and only the 1–3 nodes on screen allocate high-res vector tiles.
 */
export function useSharpScale(
  nodeId: string,
  w: number,
  h: number,
  opts?: { enabled?: boolean; maxK?: number },
): number {
  const enabled = opts?.enabled ?? true;
  const maxK = opts?.maxK ?? (IS_COARSE ? 4 : 16);
  const store = useStoreApi();
  const [k, setK] = useState(() =>
    enabled && !canvasIsMoving() ? quantizeSharp(store.getState().transform[2], 1, maxK) : 1,
  );
  const kRef = useRef(k);
  kRef.current = k;
  const sizeRef = useRef({ w, h });
  sizeRef.current = { w, h };

  useEffect(() => {
    if (!enabled) {
      if (kRef.current !== 1) {
        kRef.current = 1;
        setK(1);
      }
      return;
    }
    const mgr = getSharpManager(store);
    const entry: SharpEntry = { nodeId, maxK, sizeRef, kRef, setK };
    mgr.add(entry);
    return () => mgr.remove(entry);
  }, [enabled, maxK, nodeId, store]);

  return enabled ? k : 1;
}

// ---- Sanitized inline SVG cache & renderer for sketches and .svg image nodes ----

type CachedSvg = { viewBox: string; raw: string } | null;
const svgCache = new Map<string, CachedSvg>();
const svgInflight = new Map<string, Promise<CachedSvg>>();
const SVG_CACHE_MAX = 60;
const SVG_MAX_BYTES = 1024 * 1024;
// What may go into the canvas page. An allowlist: what draws stays, what never
// draws goes, and a file with anything else keeps its <img>: safe, and only less sharp.
const SVG_NS = "http://www.w3.org/2000/svg";
const HTML_NS = "http://www.w3.org/1999/xhtml";
const XLINK_NS = "http://www.w3.org/1999/xlink";
const XML_NS = "http://www.w3.org/XML/1998/namespace";
const words = (s: string) => new Set(s.trim().split(/\s+/));
const DRAWS = words(`svg g defs symbol use a path rect circle ellipse line polyline polygon text tspan textPath image style
  linearGradient radialGradient stop pattern clipPath mask marker filter feBlend feColorMatrix feComponentTransfer
  feComposite feConvolveMatrix feDiffuseLighting feDisplacementMap feDistantLight feDropShadow feFlood feFuncA feFuncB
  feFuncG feFuncR feGaussianBlur feImage feMerge feMergeNode feMorphology feOffset fePointLight feSpecularLighting
  feSpotLight feTile feTurbulence`);
/** They draw nothing in an <img> either (a script does not run there). */
const NEVER_DRAWS = words("title desc metadata script");
const DRAW_ATTRS = words(`id class style lang d x y x1 y1 x2 y2 cx cy r rx ry fx fy fr width height points pathLength transform
  viewBox preserveAspectRatio dx dy rotate textLength lengthAdjust startOffset method spacing side offset gradientUnits
  gradientTransform spreadMethod patternUnits patternContentUnits patternTransform clipPathUnits maskUnits maskContentUnits
  markerWidth markerHeight markerUnits refX refY orient filterUnits primitiveUnits in in2 result mode operator k1 k2 k3 k4
  stdDeviation edgeMode type values tableValues slope intercept amplitude exponent order kernelMatrix divisor bias targetX
  targetY preserveAlpha kernelUnitLength surfaceScale diffuseConstant specularConstant specularExponent limitingConeAngle
  azimuth elevation z pointsAtX pointsAtY pointsAtZ radius scale xChannelSelector yChannelSelector baseFrequency numOctaves
  seed stitchTiles alignment-baseline baseline-shift clip clip-path clip-rule color color-interpolation
  color-interpolation-filters color-rendering direction display dominant-baseline fill fill-opacity fill-rule filter
  flood-color flood-opacity font-family font-size font-size-adjust font-stretch font-style font-variant font-weight
  image-rendering isolation letter-spacing lighting-color marker marker-end marker-mid marker-start mask mask-type
  mix-blend-mode opacity overflow paint-order shape-rendering stop-color stop-opacity stroke stroke-dasharray
  stroke-dashoffset stroke-linecap stroke-linejoin stroke-miterlimit stroke-opacity stroke-width text-anchor text-decoration
  text-rendering transform-origin unicode-bidi vector-effect visibility white-space word-spacing writing-mode`);
const NEVER_DRAWS_ATTR = /^(?:on.*|data-.*|aria-.*|role|version|baseProfile|enable-background|pointer-events|cursor|tabindex|focusable|target|rel|zoomAndPan|contentScriptType|contentStyleType)$/;
const CSS_FUNCTIONS = words(`url var calc min max clamp rgb rgba hsl hsla hwb lab lch oklab oklch color color-mix matrix matrix3d
  translate translatex translatey translatez translate3d scale scalex scaley scalez scale3d rotate rotatex rotatey rotatez
  rotate3d skew skewx skewy perspective blur brightness contrast drop-shadow grayscale hue-rotate invert opacity saturate
  sepia circle ellipse inset polygon path rect`);
const RASTER = String.raw`data:image\/(?:png|jpe?g|gif|webp|avif);`;
const RASTER_LINK = new RegExp(`^${RASTER}`, "i");
const SAFE_URL = new RegExp(String.raw`url\(\s*(["']?)(?:#|${RASTER})[^"'()]*\1\s*\)`, "gi");

/** CSS that loads nothing: no escapes, the functions above only, `url()` of this file's own ids or a raster picture in it. */
function safeCss(css: string): boolean {
  if (css.includes("\\")) return false;
  if (!css.includes("(")) return true;
  if (/url\(/i.test(css) && /url\(/i.test(css.replace(SAFE_URL, ""))) return false;
  for (const m of css.matchAll(/([\w-]{0,24})\(/g)) if (m[1] && !CSS_FUNCTIONS.has(m[1].toLowerCase())) return false;
  return true;
}

/**
 * A `<style>` of plain rules (`.a, #b > path { … }`), its comments out; null for all else. No at-rule (`@import` loads, a
 * shadow root takes no `@font-face`, `@media` would ask the window), no `:host` (it styles the canvas's own box) and no
 * `:root` (it finds nothing in a shadow root).
 */
function plainRules(sheet: string): string | null {
  const css = sheet.replace(/\/\*[\s\S]*?\*\//g, " ");
  if (!safeCss(css)) return null;
  for (const rule of css.split("}")) {
    if (!rule.trim()) continue;
    const [selector, body, nested] = rule.split("{");
    if (body === undefined || nested !== undefined || !/^[\w\s.#,>+~*-]+$/.test(selector)) return null;
  }
  return css;
}

function cacheSet(url: string, val: CachedSvg) {
  svgCache.delete(url);
  svgCache.set(url, val);
  if (svgCache.size > SVG_CACHE_MAX) {
    const oldest = svgCache.keys().next().value;
    if (oldest !== undefined) svgCache.delete(oldest);
  }
}

function decodeDataSvg(url: string): string | null {
  if (!url.startsWith("data:image/svg+xml")) return null;
  const comma = url.indexOf(",");
  if (comma < 0) return null;
  const meta = url.slice(0, comma).toLowerCase();
  const body = url.slice(comma + 1);
  try {
    return meta.includes(";base64") ? atob(body) : decodeURIComponent(body);
  } catch {
    return null;
  }
}

function parseViewBox(svg: Element): string | null {
  const vb = svg.getAttribute("viewBox");
  if (vb && /^\s*-?[\d.]+\s+[,\s]*-?[\d.]+\s+[,\s]*[\d.]+\s+[,\s]*[\d.]+\s*$/.test(vb)) return vb.trim();
  const num = (v: string | null) => {
    // Pixels only: 100mm is 378 px, and a box of 100 cut the drawing. Such a file keeps its <img>.
    const n = /^\s*[\d.]+(px)?\s*$/.test(v ?? "") ? parseFloat(v!) : NaN;
    return n > 0 ? n : NaN;
  };
  const rw = num(svg.getAttribute("width"));
  const rh = num(svg.getAttribute("height"));
  return Number.isFinite(rw) && Number.isFinite(rh) ? `0 0 ${rw} ${rh}` : null;
}

/** The file's `<svg>` with what draws only, or null: then its `<img>` stays (see DRAWS). */
export function sanitizeSvgRoot(raw: string): SVGSVGElement | null {
  if (!raw || raw.length > SVG_MAX_BYTES) return null;
  const doc = new DOMParser().parseFromString(raw, "image/svg+xml");
  if (doc.querySelector("parsererror")) return null;
  const root = doc.documentElement;
  if (!root || root.localName !== "svg" || root.namespaceURI !== SVG_NS) return null;
  const viewBox = parseViewBox(root);
  if (!viewBox) return null;
  // A file that asks to be stretched, cut or put at a side: the canvas sets its own `preserveAspectRatio`, an <img> does not.
  if (root.hasAttribute("viewBox") && !/^\s*(xMidYMid(\s+meet)?)?\s*$/.test(root.getAttribute("preserveAspectRatio") ?? "")) return null;
  // A canvas font (Paper Mono) reaches a shadow root but not an <img>: such words would change at the zoom step.
  for (const f of document.fonts ?? []) if (raw.includes(f.family.replace(/["']/g, ""))) return null;

  const left: Element[] = [root];
  for (let el = left.pop(); el; el = left.pop()) {
    for (const attr of [...el.attributes]) {
      const name = attr.localName;
      const ns = attr.namespaceURI;
      if (ns === null && DRAW_ATTRS.has(name)) {
        if (name !== "id" && name !== "class" && !safeCss(attr.value)) return null;
      } else if (name === "href" && (ns === null || ns === XLINK_NS)) {
        if (el.localName === "a") el.removeAttributeNode(attr);
        else if (!attr.value.startsWith("#") && !((el.localName === "image" || el.localName === "feImage") && RASTER_LINK.test(attr.value))) return null;
      } else if (ns === XML_NS) {
        if (name !== "space" && name !== "lang") return null;
      } else if (ns !== null || NEVER_DRAWS_ATTR.test(name)) el.removeAttributeNode(attr);
      else return null;
    }
    if (el.localName === "style") {
      const css = plainRules(el.textContent ?? "");
      if (css === null) return null;
      el.textContent = css;
      continue;
    }
    for (const child of [...el.children]) {
      const ns = child.namespaceURI;
      if (ns === HTML_NS) return null; // an HTML <style> would draw
      if (ns !== SVG_NS || NEVER_DRAWS.has(child.localName)) child.remove(); // an editor's own notes (inkscape, rdf)
      else if (!DRAWS.has(child.localName)) return null;
      else left.push(child);
    }
  }

  root.setAttribute("viewBox", viewBox);
  return root as unknown as SVGSVGElement;
}

function loadSvgText(url: string, cacheKey: string, noStore: boolean): Promise<CachedSvg> {
  if (svgCache.has(cacheKey)) return Promise.resolve(svgCache.get(cacheKey)!);
  const inline = decodeDataSvg(url);
  if (inline !== null) {
    const ok = sanitizeSvgRoot(inline);
    const entry: CachedSvg = ok ? { viewBox: ok.getAttribute("viewBox")!, raw: inline } : null;
    cacheSet(cacheKey, entry);
    return Promise.resolve(entry);
  }
  const existing = svgInflight.get(cacheKey);
  if (existing) return existing;
  const req = fetch(url, noStore ? { cache: "no-store" } : undefined)
    .then(async (r) => {
      if (!r.ok) return null;
      const text = await r.text();
      if (text.length > SVG_MAX_BYTES) return null;
      const ok = sanitizeSvgRoot(text);
      return ok ? { viewBox: ok.getAttribute("viewBox")!, raw: text } : null;
    })
    .catch(() => null)
    .then((entry) => {
      svgInflight.delete(cacheKey);
      cacheSet(cacheKey, entry);
      return entry;
    });
  svgInflight.set(cacheKey, req);
  return req;
}

/**
 * Renders a sketch or `.svg` node as a plain <img> at normal zoom (`k === 1`) and seamlessly
 * upgrades to a counter-scaled inline <svg> at `k > 1` so vector paths stay crisp up to 1600%
 * in both Chrome and Safari without decoding giant bitmaps.
 */
export function SharpSvg({
  url,
  title,
  w,
  h,
  k,
  rev = 0,
  className,
  preserveAspectRatio = "xMidYMid meet",
}: {
  url: string;
  title: string;
  w: number;
  h: number;
  k: number;
  nodeId: string;
  rev?: number;
  className?: string;
  preserveAspectRatio?: string;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const cacheKey = rev ? `${url}\0${rev}` : url;
  const [cached, setCached] = useState<CachedSvg | undefined>(() => (k > 1 ? svgCache.get(cacheKey) : undefined));

  useEffect(() => {
    if (k <= 1) return;
    if (svgCache.has(cacheKey)) {
      setCached(svgCache.get(cacheKey)!);
      return;
    }
    let alive = true;
    void loadSvgText(url, cacheKey, rev > 0).then((entry) => alive && setCached(entry));
    return () => {
      alive = false;
    };
  }, [url, cacheKey, rev, k]);

  const sharp = k > 1;
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host || !sharp || !cached) return;
    const svg = sanitizeSvgRoot(cached.raw);
    if (!svg) {
      cacheSet(cacheKey, null);
      setCached(null); // its <img>
      return;
    }
    const imported = document.importNode(svg, true) as SVGSVGElement;
    imported.style.display = "block";
    imported.style.maxWidth = "none";
    imported.style.maxHeight = "none";
    imported.style.pointerEvents = "none";
    // A shadow root: the file's <style> and ids reach nothing else (two exports with `.cls-1` took each other's
    // colours), and the box in it resets what the canvas would hand down (its font, its text colour, its tokens), as an
    // <img> does. `!important`: a rule of the file (`* { opacity: .5 }`) does not style the box.
    const shadow = host.shadowRoot ?? host.attachShadow({ mode: "open" });
    const box = document.createElement("div");
    box.style.cssText = ["all: initial", "display: block", "visibility: inherit", "pointer-events: none", "-webkit-user-select: none", "user-select: none"].map((rule) => `${rule} !important;`).join(" ");
    for (const m of cached.raw.matchAll(/var\(\s*(--[\w-]+)/g)) box.style.setProperty(m[1], "initial");
    box.append(imported);
    shadow.replaceChildren(box);
    return () => {
      shadow.replaceChildren();
    };
  }, [cached, cacheKey, sharp]);

  // The size apart from the parse: the next zoom step sizes the same drawing again, it does not read the file again.
  useLayoutEffect(() => {
    const svg = hostRef.current?.shadowRoot?.querySelector("svg");
    if (!svg) return;
    svg.setAttribute("width", String(Math.round(w * k)));
    svg.setAttribute("height", String(Math.round(h * k)));
    svg.setAttribute("preserveAspectRatio", preserveAspectRatio);
    svg.style.width = `${Math.round(w * k)}px`;
    svg.style.height = `${Math.round(h * k)}px`;
  }, [cached, cacheKey, k, w, h, preserveAspectRatio]);

  // Inline sanitized <svg> at k > 1: tiled vector rendering, razor-sharp up to 1600%.
  // Its own `key`: a shadow root stays on its element and would hide the <img> of the branch below.
  if (k > 1 && cached) {
    return (
      <div key="svg" className="bd-sharp-clip">
        <div
          ref={hostRef}
          className="bd-sharp-inner"
          role="img"
          aria-label={title}
          style={{ width: Math.round(w * k), height: Math.round(h * k), transform: `scale(${1 / k})` }}
        />
      </div>
    );
  }

  // Fallback when SVG fetch was blocked (e.g. external cross-origin URL without CORS): cap bitmap side at 4096px.
  if (k > 1 && cached === null) {
    const maxSide = Math.max(w, h, 1);
    const imgK = Math.max(1, Math.min(k, Math.floor(4096 / maxSide)));
    if (imgK > 1) {
      return (
        <div className="bd-sharp-clip">
          <div className="bd-sharp-inner" style={{ width: Math.round(w * imgK), height: Math.round(h * imgK), transform: `scale(${1 / imgK})` }}>
            <img className={className} src={url} alt={title} draggable={false} style={{ width: Math.round(w * imgK), height: Math.round(h * imgK) }} />
          </div>
        </div>
      );
    }
  }

  return <img className={className} src={url} alt={title} draggable={false} loading="lazy" />;
}
