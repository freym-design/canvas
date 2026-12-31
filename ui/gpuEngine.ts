// Production WebGL2 + Ultra-Light Retina 2D Overlay Rendering Engine for Freym Canvas.
// Renders hundreds/thousands of artboards, images, tall tiled pages, pen sketches, baked
// Markdown notes & headings, settings/prompt/portal previews, and Bezier wires at locked 120 Hz
// inside one fixed viewport-sized WebGL2 framebuffer with:
// - ZERO 2D HUD note word-wrapping / fractional-font Skia RasterCHROMIUM stalls during zoom/pan
// - Byte-budgeted VRAM LRU (480 MiB) & motion-aware GPU upload budget (<= 1 upload / 4 MiB while moving)
// - Dynamic focal-card fetch prioritization (<= 4 concurrent so HTTP/1.1 keeps 2 slots free for iframes)
// - Exact tile sub-rect rendering (zero 5x full-card tile overdraw) & proper premultiplied alpha
// - WebGL context-loss recovery & last-good texture fallback (zero grey flash on snapshot refresh)

import type { BoardNode } from "./api";
import { parseSnapTiles, snapTileUrl } from "../src/livepages";
import { artifactUrl, mediaKind } from "./HtmlNode";
import { drawMarkdownCaption, drawMarkdownNote, drawStatusDot, STATUS_PX } from "./gpuMarkdown";
import { STATUS_DOT } from "./zoomStore";

export type GpuNodeItem = {
  id: string;
  data: BoardNode;
  x: number;
  y: number;
  w: number;
  h: number;
  selected: boolean;
  /** True when double-clicked into interactive mode (never hidden during zoom-freeze). */
  active: boolean;
  /** True when mounted in DOM AND ready to paint (GPU hides body once ready; stays visible during warming!). */
  hideGpuBody: boolean;
  /** True when mounted in React Flow DOM (either warming or ready) — keep its GPU textures warm! */
  inDom: boolean;
  /** Small overview snapshot (or direct image/sketch URL). */
  smallUrl: string | null;
  /** Same-origin `.hd.jpg` snapshot for crisp medium zoom. */
  hdUrl: string | null;
  /** Full-resolution original raster image URL (fetched only when zoomed past HD resolution). */
  origUrl: string | null;
  /** Parsed vertical tile metadata for mega-tall pages (`#tiles=count,tileCssH`). */
  tiles: { base: string; count: number; tileCssH: number } | null;
  isImage: boolean;
  isSvg: boolean;
  isSketch: boolean;
  stale: boolean;
  missing: boolean;
  fresh: boolean;
  starred: boolean;
  covered: boolean;
  busyBy: string | null;
  flash: boolean;
  metaText: string;
  bakeKey: string | null;
};

export type GpuEdgeItem = {
  id: string;
  sourceId: string;
  targetId: string;
  sel?: boolean;
  changed?: number;
};

export type GpuMarquee = { x0: number; y0: number; x1: number; y1: number } | null;

export type GpuSceneState = {
  nodes: GpuNodeItem[];
  edges: GpuEdgeItem[];
  hoveredId: string | null;
  marquee: GpuMarquee;
  /** Live GPU drag offset applied smoothly at 120 Hz without touching React state mid-drag. */
  dragIds: ReadonlySet<string> | null;
  dragDx: number;
  dragDy: number;
  /** True while camera is actively panning/zooming (tightens GPU upload & HUD work). */
  moving: boolean;
  /** True while actively zooming: non-active DOM overlays are hidden so WebGL2 renders ALL cards at locked 120 Hz. */
  zoomFreeze: boolean;
  /** World-space focal point (pointer during zoom or viewport center) for fetch prioritization. */
  focusWorldX: number;
  focusWorldY: number;
};

type TexEntry = {
  tex: WebGLTexture | null;
  w: number;
  h: number;
  bytes: number;
  mips: boolean;
  tier: "small" | "hd" | "orig" | "tile" | "baked";
  state: "queued" | "loading" | "ready" | "err";
  errAt: number;
  lastUsed: number;
  svg: boolean;
  worldW?: number;
  worldH?: number;
  abort?: AbortController;
};

type FetchItem = {
  url: string;
  priority: number;
  svg: boolean;
  tier: TexEntry["tier"];
  mips: boolean;
  hintW: number;
  hintH: number;
};

type UploadItem = {
  url: string;
  source: ImageBitmap | HTMLCanvasElement;
  isBitmap: boolean;
  bytes: number;
  mips: boolean;
  priority: number;
  tier: TexEntry["tier"];
};

const MAX_VRAM_BYTES = 480 * 1024 * 1024;
const MAX_PENDING_UPLOAD_BYTES = 64 * 1024 * 1024;
const MAX_CONCURRENT_FETCH = 4; // Keep 2 HTTP/1.1 slots free on same origin for instant live iframes!
const UPLOAD_BYTES_MOVING = 4 * 1024 * 1024;
const UPLOAD_BYTES_STILL = 16 * 1024 * 1024;
const UPLOAD_MS_MOVING = 1.4;
const UPLOAD_MS_STILL = 3.5;
const ERR_RETRY_MS = 5000;
const TITLE_SIZES_PX: Record<string, number> = { s: 32, m: 64, l: 128, xl: 256, xxl: 512 };
const TITLE_FONT_FAMILY = '"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
const TITLE_LETTER_SPACING_EM = -0.02;
const TITLE_LINE_HEIGHT = 1.12;
const TITLE_PAD_X_EM = 0.0625;
const TITLE_PAD_Y_EM = 0.125;

let titleMeasureCtx: CanvasRenderingContext2D | null = null;
function getTitleMeasureCtx(): CanvasRenderingContext2D | null {
  if (titleMeasureCtx) return titleMeasureCtx;
  if (typeof document === "undefined") return null;
  titleMeasureCtx = document.createElement("canvas").getContext("2d");
  return titleMeasureCtx;
}

function setCanvasLetterSpacing(c: CanvasRenderingContext2D, px: number) {
  (c as CanvasRenderingContext2D & { letterSpacing?: string }).letterSpacing = `${px}px`;
}

/** Measure a title node using the exact Inter font, -0.02em tracking, padding, and 1.12 line-height used in DOM CSS. */
function measureTitleMetrics(text: string, size: string) {
  const fs = TITLE_SIZES_PX[size] ?? 64;
  const lh = fs * TITLE_LINE_HEIGHT;
  const padX = fs * TITLE_PAD_X_EM;
  const padY = fs * TITLE_PAD_Y_EM;
  const lines = (text || "").split("\n");
  const c = getTitleMeasureCtx();
  let maxLineW = 0;
  let fontAscent = fs * 0.8;
  let fontDescent = fs * 0.2;
  if (c) {
    c.font = `500 ${fs}px ${TITLE_FONT_FAMILY}`;
    setCanvasLetterSpacing(c, fs * TITLE_LETTER_SPACING_EM);
    c.textBaseline = "alphabetic";
    const refM = c.measureText("Hg");
    if (typeof refM.fontBoundingBoxAscent === "number" && refM.fontBoundingBoxAscent > 0) {
      fontAscent = refM.fontBoundingBoxAscent;
      fontDescent = typeof refM.fontBoundingBoxDescent === "number" ? refM.fontBoundingBoxDescent : fs * 0.2;
    }
    for (let i = 0; i < lines.length; i++) {
      const m = c.measureText(lines[i]);
      const bboxW = (m.actualBoundingBoxRight || 0) + Math.max(0, -(m.actualBoundingBoxLeft || 0));
      const lw = Math.max(m.width, bboxW);
      if (lw > maxLineW) maxLineW = lw;
    }
  } else {
    const longest = Math.max(0, ...lines.map((l) => [...l].length));
    maxLineW = longest * fs * 0.6;
  }
  return {
    w: Math.max(20, Math.ceil(maxLineW + padX * 2) + 2),
    h: Math.max(20, Math.ceil(lines.length * lh + padY * 2)),
    fs,
    lh,
    padX,
    padY,
    fontAscent,
    fontDescent,
  };
}

const VS = `#version 300 es
precision highp float;
layout(location = 0) in vec2 aPos;
uniform vec2 uViewport;
uniform vec2 uPan;
uniform float uZoom;
uniform vec4 uRect;      // full card bounds in world coords: x, y, w, h
uniform vec4 uQuadRect;  // actual quad to rasterize in world coords (card+pad OR tight tile sub-rect)

out vec2 vLocal;         // px relative to card top-left (world coords)
out vec2 vSize;

void main() {
  vec2 world = uQuadRect.xy + aPos * uQuadRect.zw;
  vec2 screen = world * uZoom + uPan;
  vec2 ndc = (screen / uViewport) * 2.0 - 1.0;
  gl_Position = vec4(ndc.x, -ndc.y, 0.0, 1.0);
  vLocal = world - uRect.xy;
  vSize = uRect.zw;
}`;

// Premultiplied alpha throughout (matching ImageBitmap premultiplyAlpha:"premultiply" & canvas UNPACK_PREMULTIPLY_ALPHA_WEBGL=1).
// texture() is sampled BEFORE any non-uniform branch so GPU mipmap derivatives are always well-defined.
const FS = `#version 300 es
precision highp float;
in vec2 vLocal;
in vec2 vSize;

uniform sampler2D uTex;
uniform float uHasTex;
uniform float uLodBias;
uniform vec4 uUvRect;    // [y0Frac, y1Frac, x0Frac, x1Frac] in card UV space (handles tiles + object-fit:contain!)
uniform float uZoom;
uniform float uDpr;
uniform float uRadius;
uniform vec4 uFill;      // card background RGBA (straight rgb, alpha 0 for transparent cards)
uniform vec4 uBorderCol; // hairline or accent RGBA
uniform float uBorderPx;
uniform float uShadow;   // 1 = draw ambient shadow, 0 = none

out vec4 outColor;

float sdRoundBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + vec2(r);
  return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}

void main() {
  vec2 uv = vLocal / vSize;
  float tx = (uv.x - uUvRect.z) / max(0.0001, uUvRect.w - uUvRect.z);
  float ty = (uv.y - uUvRect.x) / max(0.0001, uUvRect.y - uUvRect.x);
  // Sample unconditionally for well-defined screen-space mipmap derivatives.
  vec4 texSample = texture(uTex, vec2(clamp(tx, 0.0, 1.0), clamp(ty, 0.0, 1.0)), uLodBias);

  vec2 halfS = vSize * 0.5 * uZoom;
  vec2 p = (vLocal - vSize * 0.5) * uZoom;
  float r = min(uRadius, min(halfS.x, halfS.y));
  float d = sdRoundBox(p, halfS, r);
  float aa = 0.75 / uDpr;

  float shadowAlpha = 0.0;
  if (uShadow > 0.5 && d > 0.0 && uZoom > 0.08) {
    float sd = sdRoundBox(p - vec2(0.0, 2.0), halfS, r);
    shadowAlpha = exp(-max(sd, 0.0) * 0.24) * 0.055;
  }

  float inside = 1.0 - smoothstep(-aa, aa, d);
  vec3 bodyRgb = uFill.rgb * uFill.a;
  float bodyA = uFill.a;

  if (uHasTex > 0.5 && inside > 0.001) {
    if (uv.y >= uUvRect.x && uv.y <= uUvRect.y && uv.x >= uUvRect.z && uv.x <= uUvRect.w) {
      // texSample is premultiplied RGBA; composite over uFill cleanly without double-premultiplication.
      bodyRgb = texSample.rgb + bodyRgb * (1.0 - texSample.a);
      bodyA = texSample.a + bodyA * (1.0 - texSample.a);
    }
  }

  vec3 premulRgb = bodyRgb * inside;
  float outA = bodyA * inside + shadowAlpha * (1.0 - bodyA * inside);

  if (uBorderPx > 0.0 && uBorderCol.a > 0.001) {
    float bMask = (1.0 - smoothstep(uBorderPx - aa, uBorderPx + aa, abs(d))) * uBorderCol.a;
    premulRgb = uBorderCol.rgb * bMask + premulRgb * (1.0 - bMask);
    outA = bMask + outA * (1.0 - bMask);
  }

  if (outA < 0.003) discard;
  outColor = vec4(premulRgb, outA);
}`;

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type);
  if (!sh) throw new Error("Failed to create WebGL2 shader");
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh);
    gl.deleteShader(sh);
    throw new Error(`Shader error: ${log}`);
  }
  return sh;
}

/** React Flow's exact 0.5-curvature Bezier control-point offset (matches ui/WireEdge.tsx). */
function controlOffset(d: number): number {
  return d >= 0 ? d * 0.5 : 0.5 * 25 * Math.sqrt(-d);
}

/** Clean inline Markdown markup for preview cards and captions. */
function cleanMdLine(s: string): string {
  return s
    .replace(/^#{1,6}\s+/, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\{(?:tag|wait|ok|warn|err):\s*([^}]+)\}/gi, "[$1]")
    .replace(/\*\*(.*?)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1");
}

function makeBakeKey(d: BoardNode, w: number, h: number, fontEpoch: number): string | null {
  if (d.kind === "text") {
    const style = d.style ?? "title";
    return `bake:text:v3:${fontEpoch}:${style}:${d.size ?? "m"}:${w}x${h}:${d.text ?? ""}`;
  }
  if (d.kind === "settings") {
    return `bake:${d.kind}:${fontEpoch}:${w}x${h}:${d.title ?? ""}`;
  }
  return null;
}

/** Build a GpuNodeItem snapshot list from React Flow nodes + BoardCtx metadata. */
export function buildGpuNodeItems(args: {
  nodes: readonly { id: string; position: { x: number; y: number }; style?: { width?: unknown; height?: unknown }; measured?: { width?: number; height?: number }; selected?: boolean; data: BoardNode }[];
  domIds: ReadonlySet<string>;
  readyDomIds: ReadonlySet<string>;
  activeId: string | null;
  snaps: Record<string, string>;
  stale: ReadonlySet<string>;
  missing: ReadonlySet<string>;
  fresh: ReadonlySet<string>;
  covered: ReadonlySet<string>;
  busy: ReadonlyMap<string, string>;
  flash: ReadonlySet<string>;
  notes: Record<string, { star?: boolean }>;
  revs: Record<string, number>;
  artifactBase: string;
  sketchUrl: (id: string) => string;
}): GpuNodeItem[] {
  const { nodes, domIds, readyDomIds, activeId, snaps, stale, missing, fresh, covered, busy, flash, notes, revs, artifactBase, sketchUrl } = args;
  const out: GpuNodeItem[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const fn = nodes[i];
    const d = fn.data;
    const isTitleNode = d.kind === "text" && (d.style ?? "title") === "title";
    const titleMetrics = isTitleNode ? measureTitleMetrics(d.text ?? "", d.size ?? "m") : null;
    const w = isTitleNode
      ? Math.max(Math.round(Number(fn.style?.width ?? fn.measured?.width ?? 0)), titleMetrics!.w)
      : Math.max(20, Math.round(Number(fn.style?.width ?? fn.measured?.width ?? d.w) || 320));
    const h = isTitleNode
      ? Math.max(Math.round(Number(fn.style?.height ?? fn.measured?.height ?? 0)), titleMetrics!.h)
      : Math.max(20, Math.round(Number(fn.style?.height ?? fn.measured?.height ?? d.h) || 200));
    const snap = snaps[fn.id];
    const tiles = parseSnapTiles(snap);
    const smallSnap = tiles ? tiles.base : snap ? snap.split("#")[0] : null;
    const hdSnap = !tiles && snap?.endsWith("#hd") ? snap.replace(/\.jpg(\?[^#]*)?#hd$/, ".hd.jpg$1") : null;
    const kind = d.src ? mediaKind(d.src) : null;
    const isImage = kind === "image";
    const isSketch = d.kind === "sketch";
    const isSvg = isSketch || Boolean(d.src && isImage && /\.svg(?:[?#].*)?$/i.test(d.src));
    const rev = d.src ? (revs[d.src] ?? 0) : 0;
    const rawArt = d.src ? artifactUrl(artifactBase, { id: fn.id, src: d.src, root: d.root }) : "";
    const bustedArt = rev > 0 && rawArt && !/^https?:\/\//i.test(d.src ?? "") && !d.src?.startsWith("blob:") ? `${rawArt}${rawArt.includes("?") ? "&" : "?"}v=${rev}` : rawArt;

    let smallUrl: string | null = null;
    let hdUrl: string | null = null;
    let origUrl: string | null = null;
    if (isSketch) {
      smallUrl = sketchUrl(fn.id) || null;
    } else if (d.kind === "text" || d.kind === "settings") {
      smallUrl = smallSnap;
    } else if (isImage) {
      // Proper ladder: small.jpg -> same-origin .hd.jpg -> full original only when zoomed past HD!
      smallUrl = smallSnap || bustedArt || null;
      hdUrl = isSvg ? null : hdSnap;
      origUrl = isSvg ? null : bustedArt && bustedArt !== smallUrl && bustedArt !== hdSnap ? bustedArt : null;
    } else {
      smallUrl = smallSnap;
      hdUrl = hdSnap;
    }

    const inDom = domIds.has(fn.id);
    const isWarmableImage = isImage && !isSvg && Boolean(bustedArt);
    const warmable = !d.kind && (Boolean(smallSnap) || isWarmableImage) && !stale.has(fn.id) && !missing.has(fn.id);
    const hideGpuBody = inDom && (!warmable || readyDomIds.has(fn.id));

    out.push({
      id: fn.id,
      data: d,
      x: fn.position.x,
      y: fn.position.y,
      w,
      h,
      selected: Boolean(fn.selected),
      active: fn.id === activeId,
      hideGpuBody,
      inDom,
      smallUrl,
      hdUrl,
      origUrl,
      tiles: tiles ? { base: tiles.base, count: tiles.count, tileCssH: tiles.tileCssH } : null,
      isImage,
      isSvg,
      isSketch,
      stale: stale.has(fn.id),
      missing: missing.has(fn.id),
      fresh: fresh.has(fn.id),
      starred: Boolean(notes[fn.id]?.star),
      covered: covered.has(fn.id),
      busyBy: busy.get(fn.id) ?? null,
      flash: flash.has(fn.id),
      metaText: `${w} × ${h}`,
      bakeKey: makeBakeKey(d, w, h, 0),
    });
  }
  return out;
}

export class GpuCanvasEngine {
  private gl: WebGL2RenderingContext;
  private hud: CanvasRenderingContext2D;
  private glCanvas: HTMLCanvasElement;
  private hudCanvas: HTMLCanvasElement;
  private prog!: WebGLProgram;
  private vao!: WebGLVertexArrayObject;
  private vbo!: WebGLBuffer;
  private whiteTex!: WebGLTexture;
  private maxTexSize = 8192;
  private U: Record<string, WebGLUniformLocation | null> = {};

  private vw = 1;
  private vh = 1;
  private dpr = 1;
  private disposed = false;
  private contextLost = false;
  private fontEpoch = 0;

  private texCache = new Map<string, TexEntry>();
  private vramBytes = 0;
  private pendingUploadBytes = 0;
  private uploadQueue: UploadItem[] = [];
  private fetchQueue: FetchItem[] = [];
  private fetchIndex = new Map<string, FetchItem>();
  private inFlight = new Set<string>();
  private nodeLastTexUrl = new Map<string, string>();
  private frameCounter = 0;

  // Reusable per-frame containers & caches (eliminates GC pressure and 2D measureText churn!)
  private lastNodesRef: readonly GpuNodeItem[] | null = null;
  private byIdCache = new Map<string, GpuNodeItem>();
  private visibleCards: { n: GpuNodeItem; x: number; y: number }[] = [];
  private visibleSketches: { n: GpuNodeItem; x: number; y: number }[] = [];
  private labelWidthCache = new Map<string, number>();
  private captionCache = new Map<string, string>();
  private hudHasContent = true;

  private onNeedRedraw: () => void;
  private onFontsLoaded: (() => void) | null = null;

  constructor(glCanvas: HTMLCanvasElement, hudCanvas: HTMLCanvasElement, onNeedRedraw: () => void) {
    this.glCanvas = glCanvas;
    this.hudCanvas = hudCanvas;
    this.onNeedRedraw = onNeedRedraw;

    const gl = glCanvas.getContext("webgl2", {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: "high-performance",
      preserveDrawingBuffer: false,
    });
    if (!gl) throw new Error("WebGL2 context unavailable");
    const hud = hudCanvas.getContext("2d");
    if (!hud) throw new Error("2D overlay context unavailable");

    this.gl = gl;
    this.hud = hud;
    this.initGlResources();

    // Re-bake text cards & clear cached label widths whenever web fonts (Paper Mono / Inter / subsets) finish loading.
    if (typeof document !== "undefined" && document.fonts) {
      const rebakeFonts = () => {
        if (this.disposed) return;
        this.fontEpoch++;
        this.labelWidthCache.clear();
        this.invalidateBakedTextures();
        this.onNeedRedraw();
      };
      this.onFontsLoaded = rebakeFonts;
      document.fonts.addEventListener?.("loadingdone", rebakeFonts);
      if (document.fonts.ready) void document.fonts.ready.then(rebakeFonts);
    }
  }

  private initGlResources() {
    const gl = this.gl;
    this.maxTexSize = Math.min(8192, gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096);

    const prog = gl.createProgram()!;
    const vs = compileShader(gl, gl.VERTEX_SHADER, VS);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, FS);
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error(`Program link error: ${gl.getProgramInfoLog(prog)}`);
    }
    this.prog = prog;

    this.U = {
      viewport: gl.getUniformLocation(prog, "uViewport"),
      pan: gl.getUniformLocation(prog, "uPan"),
      zoom: gl.getUniformLocation(prog, "uZoom"),
      rect: gl.getUniformLocation(prog, "uRect"),
      quadRect: gl.getUniformLocation(prog, "uQuadRect"),
      tex: gl.getUniformLocation(prog, "uTex"),
      hasTex: gl.getUniformLocation(prog, "uHasTex"),
      lodBias: gl.getUniformLocation(prog, "uLodBias"),
      uvRect: gl.getUniformLocation(prog, "uUvRect"),
      dpr: gl.getUniformLocation(prog, "uDpr"),
      radius: gl.getUniformLocation(prog, "uRadius"),
      fill: gl.getUniformLocation(prog, "uFill"),
      borderCol: gl.getUniformLocation(prog, "uBorderCol"),
      borderPx: gl.getUniformLocation(prog, "uBorderPx"),
      shadow: gl.getUniformLocation(prog, "uShadow"),
    };

    const vao = gl.createVertexArray()!;
    gl.bindVertexArray(vao);
    const vbo = gl.createBuffer()!;
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    this.vao = vao;
    this.vbo = vbo;

    const whiteTex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, whiteTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
    this.whiteTex = whiteTex;

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.viewport(0, 0, this.glCanvas.width, this.glCanvas.height);
  }

  handleContextLost() {
    this.contextLost = true;
    for (const item of this.uploadQueue) {
      if (item.isBitmap) (item.source as ImageBitmap).close();
    }
    this.uploadQueue.length = 0;
    this.pendingUploadBytes = 0;
    for (const entry of this.texCache.values()) {
      entry.abort?.abort();
    }
    this.texCache.clear();
    this.fetchQueue.length = 0;
    this.fetchIndex.clear();
    this.inFlight.clear();
    this.vramBytes = 0;
  }

  handleContextRestored() {
    if (this.disposed) return;
    this.contextLost = false;
    this.initGlResources();
    this.onNeedRedraw();
  }

  private invalidateBakedTextures() {
    const gl = this.gl;
    for (const [key, entry] of this.texCache.entries()) {
      if (entry.tier !== "baked") continue;
      if (entry.tex && !this.contextLost) gl.deleteTexture(entry.tex);
      this.vramBytes = Math.max(0, this.vramBytes - entry.bytes);
      this.texCache.delete(key);
    }
  }

  resize(w: number, h: number) {
    if (this.disposed) return;
    const nw = Math.max(1, Math.round(w));
    const nh = Math.max(1, Math.round(h));
    const ndpr = window.devicePixelRatio || 1;
    if (nw === this.vw && nh === this.vh && ndpr === this.dpr) return;
    this.vw = nw;
    this.vh = nh;
    this.dpr = ndpr;
    this.glCanvas.width = Math.round(nw * ndpr);
    this.glCanvas.height = Math.round(nh * ndpr);
    this.hudCanvas.width = Math.round(nw * ndpr);
    this.hudCanvas.height = Math.round(nh * ndpr);
    this.hudHasContent = true;
    if (!this.contextLost) this.gl.viewport(0, 0, this.glCanvas.width, this.glCanvas.height);
  }

  private ensureBakedTexture(n: GpuNodeItem, priority: number): TexEntry | undefined {
    if (!n.bakeKey || this.disposed || this.contextLost) return undefined;
    const key = `${n.bakeKey}@f${this.fontEpoch}`;
    const existing = this.texCache.get(key);
    if (existing) {
      existing.lastUsed = this.frameCounter;
      return existing;
    }
    // Cap baked uploads queued per frame so first-load of 57 notes spreads smoothly across frames!
    if (this.pendingUploadBytes > MAX_PENDING_UPLOAD_BYTES) return undefined;

    const d = n.data;
    const isTitle = d.kind === "text" && (d.style ?? "title") === "title";
    const isNote = d.kind === "text" && d.style === "note";
    // Re-measure titles with the current loaded font so wide glyphs never clip and GPU/DOM match 1:1.
    const titleMetrics = isTitle ? measureTitleMetrics(d.text ?? "", d.size ?? "m") : null;
    const bw = titleMetrics ? Math.max(n.w, titleMetrics.w) : n.w;
    const bh = titleMetrics ? Math.max(n.h, titleMetrics.h) : n.h;
    // High enough resolution to stay razor-sharp up to ~160-200% zoom before DOM selection takes over;
    // tall Markdown spec notes (e.g. 600×5000 px) use an area cap + 4096 px max height so text stays legible.
    const maxDim = isTitle ? Math.min(4096, this.maxTexSize) : isNote ? Math.min(4096, this.maxTexSize) : 1200;
    const areaScale = isNote ? Math.sqrt(2_400_000 / Math.max(1, bw * bh)) : 2;
    const scale = Math.min(2, areaScale, maxDim / Math.max(bw, bh, 1));
    const cw = Math.max(2, Math.min(this.maxTexSize, Math.round(bw * scale)));
    const ch = Math.max(2, Math.min(this.maxTexSize, Math.round(bh * scale)));
    const sx = cw / bw;
    const sy = ch / bh;

    const off = document.createElement("canvas");
    off.width = cw;
    off.height = ch;
    const c = off.getContext("2d");
    if (!c) return undefined;
    c.scale(sx, sy);

    if (isTitle && titleMetrics) {
      if (d.text) {
        c.font = `500 ${titleMetrics.fs}px ${TITLE_FONT_FAMILY}`;
        setCanvasLetterSpacing(c, titleMetrics.fs * TITLE_LETTER_SPACING_EM);
        c.fillStyle = "#18181b";
        c.textBaseline = "alphabetic";
        const lines = d.text.split("\n");
        const halfLeading = (titleMetrics.lh - (titleMetrics.fontAscent + titleMetrics.fontDescent)) / 2;
        for (let l = 0; l < lines.length; l++) {
          const baselineY = titleMetrics.padY + l * titleMetrics.lh + halfLeading + titleMetrics.fontAscent;
          c.fillText(lines[l], titleMetrics.padX, baselineY);
        }
      }
    } else if (isNote) {
      drawMarkdownNote(c, d.text || "", n.w, n.h);
    } else if (d.kind === "settings") {
      c.fillStyle = "#ffffff";
      c.fillRect(0, 0, n.w, n.h);
      const px = 14;
      c.font = `600 13px Inter, -apple-system, sans-serif`;
      c.fillStyle = "#18181b";
      c.textBaseline = "top";
      c.fillText(d.title || "Settings", px, 12);
      const rowStart = 38;
      const rowH = 10;
      const gap = 16;
      const rows = Math.min(6, Math.max(0, Math.floor((n.h - 16 - rowStart) / (rowH + gap))));
      for (let r = 0; r < rows; r++) {
        const ry = rowStart + r * (rowH + gap);
        c.fillStyle = "#f1f1f3";
        c.fillRect(px, ry, Math.max(10, n.w - px * 2), rowH);
        c.fillStyle = "#d4d4d8";
        c.fillRect(px, ry, Math.max(6, (n.w - px * 2) * (0.35 + ((r * 23) % 45) / 100)), rowH);
      }
    }

    const bytes = Math.round(cw * ch * 4 * 1.33);
    const entry: TexEntry = {
      tex: null,
      w: cw,
      h: ch,
      bytes,
      mips: true,
      tier: "baked",
      state: "loading",
      errAt: 0,
      lastUsed: this.frameCounter,
      svg: false,
      ...(titleMetrics ? { worldW: bw, worldH: bh } : {}),
    };
    this.texCache.set(key, entry);
    this.enqueueUpload({ url: key, source: off, isBitmap: false, bytes, mips: true, priority, tier: "baked" });
    return entry;
  }

  private enqueueUpload(item: UploadItem) {
    this.uploadQueue.push(item);
    this.pendingUploadBytes += item.bytes;
    this.onNeedRedraw();
  }

  private requestTexture(url: string, priority: number, tier: TexEntry["tier"], svg = false, mips = true, hintW = 512, hintH = 512) {
    if (!url || this.disposed || this.contextLost) return;
    const existing = this.texCache.get(url);
    if (existing) {
      existing.lastUsed = this.frameCounter;
      // Dynamically bump priority if already queued (fixes Codex/Claude priority inversion!)
      if (existing.state === "queued") {
        const qi = this.fetchIndex.get(url);
        if (qi && priority > qi.priority) qi.priority = priority;
        return;
      }
      if (existing.state === "err" && performance.now() - existing.errAt >= ERR_RETRY_MS) {
        // Retry failed texture after cooldown instead of leaving permanently stuck!
        existing.state = "queued";
        existing.errAt = 0;
        const item: FetchItem = { url, priority, svg, tier, mips, hintW, hintH };
        this.fetchQueue.push(item);
        this.fetchIndex.set(url, item);
        this.pumpFetches();
      }
      return;
    }

    this.texCache.set(url, {
      tex: null,
      w: 0,
      h: 0,
      bytes: 0,
      mips,
      tier,
      state: "queued",
      errAt: 0,
      lastUsed: this.frameCounter,
      svg,
    });
    const item: FetchItem = { url, priority, svg, tier, mips, hintW, hintH };
    this.fetchQueue.push(item);
    this.fetchIndex.set(url, item);
    this.pumpFetches();
  }

  private pumpFetches() {
    while (
      !this.disposed &&
      !this.contextLost &&
      this.inFlight.size < MAX_CONCURRENT_FETCH &&
      this.pendingUploadBytes < MAX_PENDING_UPLOAD_BYTES &&
      this.fetchQueue.length
    ) {
      // Pick highest-priority queued request
      let bestIdx = 0;
      for (let i = 1; i < this.fetchQueue.length; i++) {
        if (this.fetchQueue[i].priority > this.fetchQueue[bestIdx].priority) bestIdx = i;
      }
      const item = this.fetchQueue.splice(bestIdx, 1)[0];
      this.fetchIndex.delete(item.url);

      const entry = this.texCache.get(item.url);
      if (!entry || entry.state !== "queued") continue;
      // Drop stale speculative HD/tile/orig requests that left the viewport while waiting in queue
      if (item.tier !== "small" && this.frameCounter - entry.lastUsed > 18) {
        this.texCache.delete(item.url);
        continue;
      }
      entry.state = "loading";
      this.inFlight.add(item.url);

      if (item.svg) {
        const img = new Image();
        img.crossOrigin = "anonymous";
        img.decoding = "async";
        img.onload = () => {
          if (this.texCache.get(item.url) !== entry) return;
          this.inFlight.delete(item.url);
          if (this.disposed || this.contextLost) return;
          const nw = Math.max(1, img.naturalWidth || item.hintW || 512);
          const nh = Math.max(1, img.naturalHeight || item.hintH || 512);
          const scale = Math.min(2, Math.min(2048, this.maxTexSize) / Math.max(nw, nh));
          const cw = Math.max(1, Math.round(nw * scale));
          const ch = Math.max(1, Math.round(nh * scale));
          const off = document.createElement("canvas");
          off.width = cw;
          off.height = ch;
          const ctx = off.getContext("2d");
          if (ctx) {
            ctx.drawImage(img, 0, 0, cw, ch);
            const bytes = Math.round(cw * ch * 4 * (item.mips ? 1.33 : 1));
            this.enqueueUpload({ url: item.url, source: off, isBitmap: false, bytes, mips: item.mips, priority: item.priority, tier: item.tier });
          } else {
            entry.state = "err";
            entry.errAt = performance.now();
          }
          this.pumpFetches();
        };
        img.onerror = () => {
          if (this.texCache.get(item.url) !== entry) return;
          this.inFlight.delete(item.url);
          entry.state = "err";
          entry.errAt = performance.now();
          this.pumpFetches();
        };
        img.src = item.url;
      } else {
        const ac = new AbortController();
        entry.abort = ac;
        fetch(item.url, { signal: ac.signal })
          .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(`HTTP ${r.status}`))))
          .then((blob) => createImageBitmap(blob, { premultiplyAlpha: "premultiply" }))
          .then((bitmap) => {
            if (this.texCache.get(item.url) !== entry) {
              bitmap.close();
              return;
            }
            this.inFlight.delete(item.url);
            entry.abort = undefined;
            if (this.disposed || this.contextLost) {
              bitmap.close();
              return;
            }
            // Discard obsolete offscreen HD/tile bitmaps before GPU upload
            if (item.tier !== "small" && this.frameCounter - entry.lastUsed > 45) {
              bitmap.close();
              this.texCache.delete(item.url);
              this.pumpFetches();
              return;
            }
            const bytes = Math.round(bitmap.width * bitmap.height * 4 * (item.mips ? 1.33 : 1));
            this.enqueueUpload({ url: item.url, source: bitmap, isBitmap: true, bytes, mips: item.mips, priority: item.priority, tier: item.tier });
            this.pumpFetches();
          })
          .catch(() => {
            if (this.texCache.get(item.url) !== entry) return;
            this.inFlight.delete(item.url);
            entry.abort = undefined;
            if (!ac.signal.aborted) {
              entry.state = "err";
              entry.errAt = performance.now();
            } else {
              this.texCache.delete(item.url);
            }
            this.pumpFetches();
          });
      }
    }
  }

  private evictIfNeeded() {
    if (this.vramBytes <= MAX_VRAM_BYTES) return;
    const evictable: [string, TexEntry][] = [];
    for (const kv of this.texCache.entries()) {
      const e = kv[1];
      // Never evict textures used in the last 4 frames (prevents thrashing on >360 visible cards!)
      if (e.state === "ready" && e.tex && this.frameCounter - e.lastUsed > 4) {
        evictable.push(kv);
      }
    }
    if (!evictable.length) return;
    // Evict unused heavy originals/tiles/HD first, then oldest small textures.
    const tierRank = (t: TexEntry["tier"]) => (t === "orig" ? 0 : t === "tile" ? 1 : t === "hd" ? 2 : t === "baked" ? 3 : 4);
    evictable.sort((a, b) => {
      const dr = tierRank(a[1].tier) - tierRank(b[1].tier);
      return dr !== 0 ? dr : a[1].lastUsed - b[1].lastUsed;
    });
    const target = Math.floor(MAX_VRAM_BYTES * 0.8);
    for (let i = 0; i < evictable.length && this.vramBytes > target; i++) {
      const [url, entry] = evictable[i];
      if (entry.tex && !this.contextLost) this.gl.deleteTexture(entry.tex);
      this.vramBytes = Math.max(0, this.vramBytes - entry.bytes);
      this.texCache.delete(url);
    }
  }

  /** Adaptive byte- and time-budgeted GPU texture upload (strict <= 1 upload / 4 MiB during motion!). */
  private uploadBudgeted(moving: boolean): boolean {
    if (this.disposed || this.contextLost || !this.uploadQueue.length) return false;
    const gl = this.gl;
    const t0 = performance.now();
    const maxBytes = moving ? UPLOAD_BYTES_MOVING : UPLOAD_BYTES_STILL;
    const maxMs = moving ? UPLOAD_MS_MOVING : UPLOAD_MS_STILL;
    const maxCount = moving ? 1 : 8;
    let uploadedCount = 0;
    let uploadedBytes = 0;

    // Sort highest priority upload first so focal card never waits behind background priming!
    if (this.uploadQueue.length > 1) {
      this.uploadQueue.sort((a, b) => b.priority - a.priority);
    }

    while (this.uploadQueue.length && uploadedCount < maxCount) {
      if (uploadedCount > 0 && (uploadedBytes >= maxBytes || performance.now() - t0 >= maxMs)) break;
      const item = this.uploadQueue.shift()!;
      this.pendingUploadBytes = Math.max(0, this.pendingUploadBytes - item.bytes);
      const entry = this.texCache.get(item.url);
      if (!entry) {
        if (item.isBitmap) (item.source as ImageBitmap).close();
        continue;
      }

      // Guard against oversized originals exceeding GPU MAX_TEXTURE_SIZE
      let uploadSource: ImageBitmap | HTMLCanvasElement = item.source;
      let uw = item.source.width;
      let uh = item.source.height;
      if (uw > this.maxTexSize || uh > this.maxTexSize) {
        const s = this.maxTexSize / Math.max(uw, uh);
        const dw = Math.max(1, Math.round(uw * s));
        const dh = Math.max(1, Math.round(uh * s));
        const down = document.createElement("canvas");
        down.width = dw;
        down.height = dh;
        down.getContext("2d")?.drawImage(item.source, 0, 0, dw, dh);
        if (item.isBitmap) (item.source as ImageBitmap).close();
        uploadSource = down;
        uw = dw;
        uh = dh;
      }

      const tex = gl.createTexture();
      if (!tex) {
        if (item.isBitmap && uploadSource === item.source) (item.source as ImageBitmap).close();
        continue;
      }
      gl.bindTexture(gl.TEXTURE_2D, tex);
      // HTMLCanvasElement is straight alpha -> premultiply on upload; ImageBitmap was decoded premultiplied!
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, uploadSource instanceof HTMLCanvasElement ? 1 : 0);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, item.mips ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, uploadSource);
      if (item.mips) gl.generateMipmap(gl.TEXTURE_2D);

      const realBytes = Math.round(uw * uh * 4 * (item.mips ? 1.33 : 1));
      if (entry.tex) {
        gl.deleteTexture(entry.tex);
        this.vramBytes = Math.max(0, this.vramBytes - entry.bytes);
      }
      entry.tex = tex;
      entry.w = uw;
      entry.h = uh;
      entry.bytes = realBytes;
      entry.mips = item.mips;
      entry.state = "ready";
      entry.lastUsed = this.frameCounter;
      this.vramBytes += realBytes;

      if (item.isBitmap && uploadSource === item.source) (item.source as ImageBitmap).close();
      uploadedCount++;
      uploadedBytes += realBytes;
    }

    this.evictIfNeeded();
    if (uploadedCount > 0) this.pumpFetches();
    if (this.uploadQueue.length) this.onNeedRedraw();
    return uploadedCount > 0;
  }

  /** Pre-warm small overview textures for the current page's nodes (nearest center first, WITHOUT starving visible cards). */
  primeSmallTextures(nodes: readonly GpuNodeItem[], tx: number, ty: number, zoom: number) {
    if (this.vramBytes > MAX_VRAM_BYTES * 0.75) return;
    const cx = (-tx + this.vw / 2) / Math.max(0.01, zoom);
    const cy = (-ty + this.vh / 2) / Math.max(0.01, zoom);
    // Queue all first without pumping halfway so nearest-center cards genuinely sort first!
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (!n.smallUrl || n.stale || n.missing) continue;
      if (this.texCache.has(n.smallUrl)) continue;
      const dx = n.x + n.w / 2 - cx;
      const dy = n.y + n.h / 2 - cy;
      const prio = 2 / (1 + (dx * dx + dy * dy) / 2e6);
      this.texCache.set(n.smallUrl, {
        tex: null,
        w: 0,
        h: 0,
        bytes: 0,
        mips: true,
        tier: "small",
        state: "queued",
        errAt: 0,
        lastUsed: this.frameCounter,
        svg: n.isSvg,
      });
      const fi: FetchItem = { url: n.smallUrl, priority: prio, svg: n.isSvg, tier: "small", mips: true, hintW: n.w, hintH: n.h };
      this.fetchQueue.push(fi);
      this.fetchIndex.set(n.smallUrl, fi);
    }
    this.pumpFetches();
  }

  /** Called after camera settles: upgrade visible cards by exact physical pixel coverage (`w * zoom * dpr`). */
  upgradeSettledTextures(nodes: readonly GpuNodeItem[], tx: number, ty: number, zoom: number, fx?: number, fy?: number) {
    const x0 = -tx / zoom;
    const y0 = -ty / zoom;
    const x1 = x0 + this.vw / zoom;
    const y1 = y0 + this.vh / zoom;
    const cx = fx ?? (x0 + x1) / 2;
    const cy = fy ?? (y0 + y1) / 2;
    const tilePad = (0.4 * this.vh) / zoom;

    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (n.stale || n.missing) continue;
      if (n.x + n.w < x0 || n.x > x1 || n.y + n.h < y0 || n.y > y1) continue;
      const dist = Math.hypot(n.x + n.w / 2 - cx, n.y + n.h / 2 - cy);
      const focalBoost = 40 / (1 + dist / 400);
      const sw = n.w * zoom;
      const reqPx = sw * this.dpr;

      if (n.tiles && sw >= 140) {
        const localY0 = Math.max(0, y0 - tilePad - n.y);
        const localY1 = Math.min(n.h, y1 + tilePad - n.y);
        let first = Math.max(0, Math.floor(localY0 / n.tiles.tileCssH));
        let last = Math.min(n.tiles.count - 1, Math.floor(Math.max(0, localY1 - 1) / n.tiles.tileCssH));
        if (last - first + 1 > 4) {
          const mid = Math.max(0, Math.min(n.tiles.count - 1, Math.floor(((y0 + y1) / 2 - n.y) / n.tiles.tileCssH)));
          first = Math.max(0, Math.min(n.tiles.count - 4, mid - 1));
          last = Math.min(n.tiles.count - 1, first + 3);
        }
        for (let t = first; t <= last; t++) {
          this.requestTexture(snapTileUrl(n.tiles.base, t), 55 + focalBoost, "tile", false, false, n.w, n.tiles.tileCssH);
        }
      } else {
        if (n.hdUrl && reqPx >= 460) {
          this.requestTexture(n.hdUrl, 50 + focalBoost, "hd", false, true, n.w, n.h);
        }
        if (n.origUrl && reqPx >= 800) {
          this.requestTexture(n.origUrl, 45 + focalBoost, "orig", false, true, n.w, n.h);
        }
      }
    }
  }

  private nodePos(n: GpuNodeItem, st: GpuSceneState, out: { x: number; y: number }) {
    if (st.dragIds && st.dragIds.has(n.id)) {
      out.x = n.x + st.dragDx;
      out.y = n.y + st.dragDy;
    } else {
      out.x = n.x;
      out.y = n.y;
    }
  }

  private drawCard(
    n: GpuNodeItem,
    x: number,
    y: number,
    y0: number,
    y1: number,
    zoom: number,
    padWorld: number,
    st: GpuSceneState,
  ) {
    const gl = this.gl;
    const U = this.U;
    const d = n.data;
    const isTitle = d.kind === "text" && (d.style ?? "title") === "title";
    const isNote = d.kind === "text" && d.style === "note";
    const isBakedKind = Boolean(n.bakeKey);
    const isSel = n.selected;
    const isHov = n.id === st.hoveredId;
    const isFlash = n.flash;

    const dist = Math.hypot(x + n.w / 2 - st.focusWorldX, y + n.h / 2 - st.focusWorldY);
    const focalBoost = 40 / (1 + dist / 400);
    const sw = n.w * zoom;
    const reqPx = sw * this.dpr;

    // Request textures proactively by physical pixel coverage (always keeping DOM-promoted cards warm too!)
    let bestEntry: TexEntry | undefined;
    if (isBakedKind && !n.smallUrl) {
      bestEntry = this.ensureBakedTexture(n, 30 + focalBoost);
    } else if (!n.stale && !n.missing) {
      if (n.smallUrl) this.requestTexture(n.smallUrl, 20 + focalBoost, "small", n.isSvg, true, n.w, n.h);
      if (n.hdUrl && !n.tiles && reqPx >= 460) {
        this.requestTexture(n.hdUrl, 50 + focalBoost, "hd", false, true, n.w, n.h);
      }
      if (n.origUrl && reqPx >= 800) {
        this.requestTexture(n.origUrl, 45 + focalBoost, "orig", false, true, n.w, n.h);
      }
      if (n.tiles && sw >= 140) {
        const tilePad = (0.35 * this.vh) / zoom;
        const localY0 = Math.max(0, y0 - tilePad - y);
        const localY1 = Math.min(n.h, y1 + tilePad - y);
        let first = Math.max(0, Math.floor(localY0 / n.tiles.tileCssH));
        let last = Math.min(n.tiles.count - 1, Math.floor(Math.max(0, localY1 - 1) / n.tiles.tileCssH));
        if (last - first + 1 > 4) {
          const mid = Math.max(0, Math.min(n.tiles.count - 1, Math.floor(((y0 + y1) / 2 - y) / n.tiles.tileCssH)));
          first = Math.max(0, Math.min(n.tiles.count - 4, mid - 1));
          last = Math.min(n.tiles.count - 1, first + 3);
        }
        for (let t = first; t <= last; t++) {
          this.requestTexture(snapTileUrl(n.tiles.base, t), 55 + focalBoost, "tile", false, false, n.w, n.tiles.tileCssH);
        }
      }

      const origE = n.origUrl ? this.texCache.get(n.origUrl) : undefined;
      const hdE = n.hdUrl ? this.texCache.get(n.hdUrl) : undefined;
      const smE = n.smallUrl ? this.texCache.get(n.smallUrl) : undefined;
      const sh = n.h * zoom;
      const maxPhys = Math.max(sw, sh) * this.dpr;
      const smReady = Boolean(smE?.state === "ready" && smE.tex);
      const hdReady = Boolean(hdE?.state === "ready" && hdE.tex);
      const origReady = Boolean(origE?.state === "ready" && origE.tex);
      // Only touch/use heavy orig/HD tiers when card screen size justifies them (or no lower tier is ready yet),
      // so zooming out lets `evictIfNeeded()` actually reclaim giant original textures after the 4-frame grace window!
      const wantOrig = maxPhys >= 760 || (!hdReady && !smReady);
      const wantHd = maxPhys >= 360 || !smReady;
      const useOrig = origReady && wantOrig;
      const useHd = hdReady && wantHd;
      if (smE) smE.lastUsed = this.frameCounter;
      if (hdE && wantHd) hdE.lastUsed = this.frameCounter;
      if (origE && wantOrig) origE.lastUsed = this.frameCounter;

      if (useOrig && origE) {
        bestEntry = origE;
        this.nodeLastTexUrl.set(n.id, n.origUrl!);
      } else if (useHd && hdE) {
        bestEntry = hdE;
        this.nodeLastTexUrl.set(n.id, n.hdUrl!);
      } else if (smReady && smE) {
        bestEntry = smE;
        this.nodeLastTexUrl.set(n.id, n.smallUrl!);
      } else {
        // Fallback to previous snapshot texture of this node so snapshot refresh never flashes grey!
        const prevUrl = this.nodeLastTexUrl.get(n.id);
        const prevE = prevUrl ? this.texCache.get(prevUrl) : undefined;
        if (prevE?.state === "ready" && prevE.tex) {
          prevE.lastUsed = this.frameCounter;
          bestEntry = prevE;
        }
      }
    }

    // If this node is mounted AND ready in DOM overlay (and not frozen back to GPU during active zoom), skip GPU painting.
    if (n.hideGpuBody && !(st.zoomFreeze && !n.active)) return;

    const baseTex = bestEntry?.state === "ready" ? bestEntry.tex : null;
    const hasCardChrome = !n.isSketch && !isTitle;
    const isGreyWait =
      !n.isSketch &&
      !isTitle &&
      !isNote &&
      d.kind !== "settings" &&
      (!baseTex || n.stale || n.missing);

    // Compute object-fit:contain UV sub-rect for image nodes (prevents aspect-ratio stretch!)
    let uvX0 = 0;
    let uvX1 = 1;
    let uvY0 = 0;
    let uvY1 = 1;
    if (n.isImage && baseTex && bestEntry && bestEntry.w > 0 && bestEntry.h > 0) {
      const cardRatio = n.w / n.h;
      const texRatio = bestEntry.w / bestEntry.h;
      if (Math.abs(cardRatio - texRatio) > 0.02) {
        if (texRatio > cardRatio) {
          const frac = cardRatio / texRatio;
          uvY0 = (1 - frac) * 0.5;
          uvY1 = 1 - uvY0;
        } else {
          const frac = texRatio / cardRatio;
          uvX0 = (1 - frac) * 0.5;
          uvX1 = 1 - uvX0;
        }
      }
    }

    const qPad = hasCardChrome && zoom > 0.08 ? padWorld : 3 / zoom;
    const radius = n.isSketch || isTitle ? 0 : isNote ? Math.min(10, Math.max(2, 10 * zoom)) : Math.min(6, Math.max(1.5, 6 * zoom));

    const drawW = isTitle && bestEntry?.worldW ? bestEntry.worldW : n.w;
    const drawH = isTitle && bestEntry?.worldH ? bestEntry.worldH : n.h;
    gl.bindTexture(gl.TEXTURE_2D, baseTex || this.whiteTex);
    gl.uniform1f(U.hasTex, baseTex ? 1.0 : 0.0);
    gl.uniform1f(U.lodBias, bestEntry?.mips ? -0.45 : 0.0);
    gl.uniform4f(U.uvRect, uvY0, uvY1, uvX0, uvX1);
    gl.uniform4f(U.rect, x, y, drawW, drawH);
    gl.uniform4f(U.quadRect, x - qPad, y - qPad, drawW + qPad * 2, drawH + qPad * 2);
    gl.uniform1f(U.radius, radius);
    gl.uniform1f(U.shadow, hasCardChrome && !isNote && zoom > 0.12 ? 1.0 : 0.0);

    if (n.isSketch || isTitle) {
      gl.uniform4f(U.fill, 0, 0, 0, 0);
    } else if (isNote) {
      gl.uniform4f(U.fill, 0.984, 0.969, 0.925, 1.0); // #fbf7ec
    } else if (isGreyWait) {
      gl.uniform4f(U.fill, 0.941, 0.941, 0.941, 1.0); // #f0f0f0
    } else {
      gl.uniform4f(U.fill, 1.0, 1.0, 1.0, 1.0);
    }

    let br = 0.902;
    let bg = 0.902;
    let bb = 0.902;
    let ba = 1.0;
    let bpx = 1.0;
    if (isSel || isFlash) {
      br = 0.851;
      bg = 0.467;
      bb = 0.341;
      ba = 1.0;
      bpx = isFlash ? 2.2 : 1.5;
    } else if (isHov) {
      br = 0.52;
      bg = 0.52;
      bb = 0.56;
      ba = 0.78;
      bpx = 1.15;
    } else if (n.isSketch || isTitle) {
      ba = 0;
      bpx = 0;
    } else if (isNote) {
      br = 0;
      bg = 0;
      bb = 0;
      ba = 0.07;
      bpx = 1.0;
    }
    gl.uniform4f(U.borderCol, br, bg, bb, ba);
    gl.uniform1f(U.borderPx, bpx);

    gl.drawArrays(gl.TRIANGLES, 0, 6);

    // Composite crisp vertical tiles using TIGHT tile sub-quads (eliminates 5x full-card overdraw!)
    if (n.tiles && sw >= 140 && !n.stale && !n.missing) {
      const visTop = Math.max(0, y0 - y);
      const visBot = Math.min(n.h, y1 - y);
      const first = Math.max(0, Math.floor(visTop / n.tiles.tileCssH));
      const last = Math.min(n.tiles.count - 1, Math.floor(Math.max(0, visBot - 1) / n.tiles.tileCssH));
      const maxT = Math.min(last, first + 3);
      for (let t = first; t <= maxT; t++) {
        const tEntry = this.texCache.get(snapTileUrl(n.tiles.base, t));
        if (!tEntry || tEntry.state !== "ready" || !tEntry.tex) continue;
        tEntry.lastUsed = this.frameCounter;
        const tileWorldY0 = t * n.tiles.tileCssH;
        const tileWorldH = Math.min(n.tiles.tileCssH, Math.max(1, n.h - tileWorldY0));
        const tileY0 = tileWorldY0 / n.h;
        const tileY1 = (tileWorldY0 + tileWorldH) / n.h;
        gl.bindTexture(gl.TEXTURE_2D, tEntry.tex);
        gl.uniform1f(U.hasTex, 1.0);
        gl.uniform1f(U.lodBias, 0.0);
        gl.uniform4f(U.uvRect, tileY0, tileY1, 0, 1);
        // Tight sub-quad: shades ONLY pixels inside this visible tile slice, while keeping card border intact!
        gl.uniform4f(U.quadRect, x - 2 / zoom, y + tileWorldY0, n.w + 4 / zoom, tileWorldH);
        gl.uniform1f(U.shadow, 0.0);
        gl.uniform4f(U.fill, 0, 0, 0, 0);
        gl.uniform4f(U.borderCol, br, bg, bb, ba);
        gl.uniform1f(U.borderPx, bpx);
        gl.drawArrays(gl.TRIANGLES, 0, 6);
      }
    }
  }

  private measureLabel(txt: string): number {
    let w = this.labelWidthCache.get(txt);
    if (w !== undefined) return w;
    if (this.labelWidthCache.size > 2000) this.labelWidthCache.clear();
    w = this.hud.measureText(txt).width;
    this.labelWidthCache.set(txt, w);
    return w;
  }

  render(tx: number, ty: number, zoom: number, st: GpuSceneState) {
    if (this.disposed || this.contextLost) return;
    this.frameCounter++;
    this.uploadBudgeted(st.moving);
    if (this.vramBytes > MAX_VRAM_BYTES && (this.frameCounter & 15) === 0) this.evictIfNeeded();

    const gl = this.gl;
    const U = this.U;
    const vw = this.vw;
    const vh = this.vh;
    const dpr = this.dpr;

    // Maintain cached node-by-id lookup only when nodes array changes (zero per-frame Map churn!)
    if (st.nodes !== this.lastNodesRef) {
      this.lastNodesRef = st.nodes;
      this.byIdCache.clear();
      for (let i = 0; i < st.nodes.length; i++) this.byIdCache.set(st.nodes[i].id, st.nodes[i]);
      if (this.nodeLastTexUrl.size > this.byIdCache.size + 32) {
        for (const id of this.nodeLastTexUrl.keys()) {
          if (!this.byIdCache.has(id)) this.nodeLastTexUrl.delete(id);
        }
      }
    }

    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.useProgram(this.prog);
    gl.bindVertexArray(this.vao);
    gl.uniform2f(U.viewport, vw, vh);
    gl.uniform2f(U.pan, tx, ty);
    gl.uniform1f(U.zoom, zoom);
    gl.uniform1f(U.dpr, dpr);
    gl.uniform1i(U.tex, 0);
    gl.activeTexture(gl.TEXTURE0);

    const x0 = -tx / zoom;
    const y0 = -ty / zoom;
    const x1 = x0 + vw / zoom;
    const y1 = y0 + vh / zoom;
    const padWorld = 18 / zoom;

    this.visibleCards.length = 0;
    this.visibleSketches.length = 0;
    const pos = { x: 0, y: 0 };

    for (let i = 0; i < st.nodes.length; i++) {
      const n = st.nodes[i];
      this.nodePos(n, st, pos);
      if (pos.x + n.w < x0 - padWorld || pos.x > x1 + padWorld || pos.y + n.h < y0 - padWorld || pos.y > y1 + padWorld) continue;
      if (n.isSketch) this.visibleSketches.push({ n, x: pos.x, y: pos.y });
      else this.visibleCards.push({ n, x: pos.x, y: pos.y });
    }

    for (let i = 0; i < this.visibleCards.length; i++) {
      const it = this.visibleCards[i];
      this.drawCard(it.n, it.x, it.y, y0, y1, zoom, padWorld, st);
    }

    // Pass 2: sketches ALWAYS render on top of cards (matches DOM zIndex: 1100!)
    for (let i = 0; i < this.visibleSketches.length; i++) {
      const it = this.visibleSketches[i];
      this.drawCard(it.n, it.x, it.y, y0, y1, zoom, padWorld, st);
    }

    // 2. Ultra-light 2D HUD Overlay: wires, floating 12px labels (FIXED font size, cached widths!), marquee.
    // ZERO note Markdown word-wrapping, ZERO fractional font sizes -> eliminates the 19.2ms RasterCHROMIUM stall!
    const ctx = this.hud;
    const needWires = st.edges.length > 0;
    const needMarquee = Boolean(st.marquee);
    let anyHud = needWires || needMarquee;
    if (!anyHud) {
      for (let i = 0; i < this.visibleCards.length; i++) {
        const n = this.visibleCards[i].n;
        const hiddenByDom = n.hideGpuBody && !(st.zoomFreeze && !n.active);
        if (!hiddenByDom && n.w * zoom >= 56 && !n.data.kind) {
          anyHud = true;
          break;
        }
      }
    }
    if (!anyHud) {
      if (this.hudHasContent) {
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.clearRect(0, 0, vw, vh);
        this.hudHasContent = false;
      }
      return;
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, vw, vh);
    this.hudHasContent = true;

    // 2a. Cubic Bezier wires (exact WireEdge.tsx geometry)
    if (needWires) {
      ctx.lineWidth = 1.5;
      for (let i = 0; i < st.edges.length; i++) {
        const e = st.edges[i];
        const src = this.byIdCache.get(e.sourceId);
        const tgt = this.byIdCache.get(e.targetId);
        if (!src || !tgt) continue;
        if (src.hideGpuBody && tgt.hideGpuBody) continue;
        const srcDx = st.dragIds?.has(src.id) ? st.dragDx : 0;
        const srcDy = st.dragIds?.has(src.id) ? st.dragDy : 0;
        const tgtDx = st.dragIds?.has(tgt.id) ? st.dragDx : 0;
        const tgtDy = st.dragIds?.has(tgt.id) ? st.dragDy : 0;
        const sx = (src.x + srcDx + src.w) * zoom + tx;
        const sy = (src.y + srcDy + src.h / 2) * zoom + ty;
        const ex = (tgt.x + tgtDx) * zoom + tx;
        const ey = (tgt.y + tgtDy + tgt.h / 2) * zoom + ty;
        if (Math.max(sx, ex) < -80 || Math.min(sx, ex) > vw + 80 || Math.max(sy, ey) < -80 || Math.min(sy, ey) > vh + 80) continue;
        const off = controlOffset((ex - sx) / zoom) * zoom;
        ctx.beginPath();
        ctx.moveTo(sx, sy);
        ctx.bezierCurveTo(sx + off, sy, ex - off, ey, ex, ey);
        ctx.strokeStyle = e.sel
          ? "#d97757"
          : "rgba(161, 161, 170, 0.65)";
        ctx.stroke();
      }
    }

    // 2b. Floating 12px labels above the cards (a fixed font: each label is drawn from the glyph cache)
    ctx.font = "500 12px Inter, -apple-system, BlinkMacSystemFont, sans-serif";
    ctx.textBaseline = "bottom";
    let drawnLabels = 0;
    const maxLabels = st.moving ? 48 : 96;

    for (let i = 0; i < this.visibleCards.length; i++) {
      const { n, x, y } = this.visibleCards[i];
      if (n.hideGpuBody && !(st.zoomFreeze && !n.active)) continue;
      const d = n.data;
      if (d.kind === "text" || d.kind === "settings") continue;
      const sx = x * zoom + tx;
      const sy = y * zoom + ty;
      const sw = n.w * zoom;
      const sh = n.h * zoom;

      // Centered title inside grey nopic / stale / missing HTML boxes
      if (!d.kind && (n.stale || n.missing || !n.smallUrl || this.texCache.get(n.smallUrl)?.state !== "ready") && sw >= 68 && sh >= 36) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(sx + 6, sy + 4, Math.max(0, sw - 12), Math.max(0, sh - 8));
        ctx.clip();
        ctx.fillStyle = "#71717a";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(n.missing ? `Not on this Mac · ${d.src || ""}` : d.title || "", sx + sw / 2, sy + sh / 2);
        ctx.textAlign = "left";
        ctx.textBaseline = "bottom";
        ctx.restore();
      }

      if (sw >= 56 && d.title && drawnLabels < maxLabels) {
        drawnLabels++;
        const titleTxt = d.title;
        const tw = this.measureLabel(titleTxt);
        const clipped = tw > sw - 4;
        if (clipped) {
          ctx.save();
          ctx.beginPath();
          ctx.rect(sx, sy - 22, sw, 22);
          ctx.clip();
        }
        ctx.fillStyle = n.selected || n.id === st.hoveredId ? "#18181b" : "#71717a";
        ctx.fillText(titleTxt, sx, sy - 7);
        let labelX = sx + tw + 7;
        if (n.fresh && labelX < sx + sw - 6) {
          ctx.fillStyle = "#d97757";
          ctx.beginPath();
          ctx.arc(labelX + 3, sy - 13, 3.5, 0, Math.PI * 2);
          ctx.fill();
          labelX += 11;
        }
        if (n.starred && labelX < sx + sw - 12) {
          ctx.fillStyle = "#d97757";
          ctx.fillText("★", labelX, sy - 7);
          labelX += 14;
        }
        if ((n.id === st.hoveredId || n.selected) && labelX < sx + sw - 30) {
          ctx.font = "400 11px Inter, -apple-system, sans-serif";
          ctx.fillStyle = "#a1a1aa";
          ctx.fillText(n.covered ? `cover · ${n.metaText}` : n.metaText, labelX, sy - 7);
          ctx.font = "500 12px Inter, -apple-system, BlinkMacSystemFont, sans-serif";
        }
        if (clipped) ctx.restore();
      }

      // Captions: only draw when stationary (keeps pan/zoom 2D HUD flush < 0.3ms!)
      // From far, the status it starts with is all that is left of a caption: a pill, then a dot.
      if (!st.moving && d.caption && zoom < STATUS_DOT) {
        if (sw >= 16) drawStatusDot(ctx, d.caption, sx, sy + sh);
      } else if (!st.moving && d.caption && sw >= 56) {
        const capFs = 22 * zoom;
        const capY = sy + sh + 14 * zoom;
        const capH = Math.max(capFs * 1.4, STATUS_PX * 1.5) + capFs * 1.4 * 2 + 4;
        ctx.save();
        ctx.beginPath();
        ctx.rect(sx - 2, capY - 2, sw + 4, capH + 4);
        ctx.clip();
        drawMarkdownCaption(ctx, d.caption, sx, capY, sw, capFs, 3, n.selected ? "#18181b" : "#6e6e73");
        ctx.restore();
        ctx.font = "500 12px Inter, -apple-system, BlinkMacSystemFont, sans-serif";
        ctx.textBaseline = "bottom";
      }
    }

    // 2c. Marquee box selection overlay
    if (st.marquee) {
      const mx = Math.min(st.marquee.x0, st.marquee.x1);
      const my = Math.min(st.marquee.y0, st.marquee.y1);
      const mw = Math.abs(st.marquee.x1 - st.marquee.x0);
      const mh = Math.abs(st.marquee.y1 - st.marquee.y0);
      ctx.fillStyle = "rgba(217, 119, 87, 0.08)";
      ctx.fillRect(mx, my, mw, mh);
      ctx.strokeStyle = "rgba(217, 119, 87, 0.72)";
      ctx.lineWidth = 1;
      ctx.strokeRect(mx + 0.5, my + 0.5, mw, mh);
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    if (this.onFontsLoaded && typeof document !== "undefined" && document.fonts) {
      document.fonts.removeEventListener?.("loadingdone", this.onFontsLoaded);
      this.onFontsLoaded = null;
    }
    const gl = this.gl;
    for (const item of this.uploadQueue) {
      if (item.isBitmap) (item.source as ImageBitmap).close();
    }
    this.uploadQueue.length = 0;
    this.pendingUploadBytes = 0;
    this.fetchQueue.length = 0;
    this.fetchIndex.clear();
    for (const entry of this.texCache.values()) {
      entry.abort?.abort();
      if (entry.tex && !this.contextLost) gl.deleteTexture(entry.tex);
    }
    this.texCache.clear();
    this.vramBytes = 0;
    if (!this.contextLost) {
      gl.deleteTexture(this.whiteTex);
      gl.deleteBuffer(this.vbo);
      gl.deleteVertexArray(this.vao);
      gl.deleteProgram(this.prog);
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    }
  }
}

/** Hit-test top-most GPU node at world coordinates `(wx, wy)` (skips visible DOM nodes; sketches tested on top just like z-order!). */
export function hitTestGpuNode(nodes: readonly GpuNodeItem[], wx: number, wy: number, pad = 0): GpuNodeItem | null {
  // Prefer non-sketch cards first? No — matching visual z-order, sketches sit on top,
  // EXCEPT sketches are mostly transparent strokes so only match non-sketch cards first unless clicking directly on a sketch when no card is underneath,
  // OR match DOM behavior: in DOM sketches have zIndex 1100 and pointer-events on their box.
  // Actually check non-sketch topmost first for better UX (Claude's catch: sketches shouldn't swallow clicks on cards underneath!), then sketches.
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i];
    if (n.hideGpuBody || n.isSketch) continue;
    const topExtra = n.data.kind !== "text" && n.data.kind !== "settings" ? pad : 0;
    if (wx >= n.x && wx <= n.x + n.w && wy >= n.y - topExtra && wy <= n.y + n.h) return n;
  }
  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i];
    if (n.hideGpuBody || !n.isSketch) continue;
    if (wx >= n.x && wx <= n.x + n.w && wy >= n.y && wy <= n.y + n.h) return n;
  }
  return null;
}
