// Pure identity and organic flight-path helpers for live AI agent cursors over working nodes
// (placeholders with live progress and existing screens currently being edited by an agent).
// No DOM/React imports so both the canvas UI and Node unit tests import the exact same logic.

export type AgentBrand = "claude" | "codex" | "gemini" | "antigravity" | "cursor" | "agent";

export type AgentCursorInfo = {
  brand: AgentBrand;
  /** Compact label inside the cursor pill, e.g. "Claude", "Codex · teaser", "Gemini". */
  label: string;
  /** Pill and pointer fill colour (harmonized with Freym's studio palette). */
  color: string;
  /** Optional focus point in 0..1 of the node box (e.g. an active comment pin). */
  anchor?: { x: number; y: number };
};

export type AgentCursorInput = {
  /** Agent runtime stamped on live placeholder progress (`freym progress`). */
  progressAgent?: string;
  /** Explicit `node.agent` set on a placeholder. */
  nodeAgent?: string;
  /** Active worker / subagent label from a working comment or task (`row.who`). */
  busyWho?: string;
  /** Running local agent runtime (matched by targets or sole active session) or `watch.agent`. */
  runtimeHint?: string;
  /** Optional focus point in 0..1 of the node box. */
  anchor?: { x: number; y: number };
};

const BRAND_STYLE: Record<Exclude<AgentBrand, "agent">, { name: string; color: string }> = {
  claude: { name: "Claude", color: "#d97757" },
  codex: { name: "Codex", color: "#10a37f" },
  gemini: { name: "Gemini", color: "#2f6fec" },
  antigravity: { name: "Antigravity", color: "#6366f1" },
  cursor: { name: "Cursor", color: "#232323" },
};

const FALLBACK_COLORS = ["#d97757", "#10a37f", "#2f6fec", "#8b5cf6", "#0f9488", "#d97706"];

const GENERIC_LABELS = new Set([
  "",
  "agent",
  "lead",
  "worker",
  "ai",
  "claude",
  "claude code",
  "codex",
  "openai",
  "antigravity",
  "agy",
  "gemini",
  "gemini cli",
  "cursor",
  "cursor-agent",
]);

/** Detect a known AI runtime brand from a free-form agent label or runtime name. */
export function detectAgentBrand(raw: string | undefined): AgentBrand | null {
  if (!raw) return null;
  const s = raw.trim();
  if (!s) return null;
  if (/(?:^|[\s·/_-])(?:claude|anthropic|opus|sonnet|haiku)(?:$|[\s·/_-\d])/i.test(s)) return "claude";
  if (/(?:^|[\s·/_-])(?:codex|openai|gpt)(?:$|[\s·/_-\d])/i.test(s)) return "codex";
  if (/(?:^|[\s·/_-])(?:antigravity|agy)(?:$|[\s·/_-\d])/i.test(s)) return "antigravity";
  if (/(?:^|[\s·/_-])(?:gemini)(?:$|[\s·/_-\d])/i.test(s)) return "gemini";
  if (/(?:^|[\s·/_-])(?:cursor)(?:$|[\s·/_-\d])/i.test(s)) return "cursor";
  return null;
}

/** Strip trailing progress meters (" · 3/5", " · 40%") and control whitespace from a worker tag. */
function cleanWho(raw: string | undefined): string {
  if (!raw) return "";
  return raw
    .replace(/\s*·\s*(?:\d+\s*\/\s*\d+|\d+\s*%)\s*$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Extract a concise role/subagent suffix (e.g. "teaser" from "codex · teaser" or "2" from "claude-2"). */
function roleSuffix(raw: string, brand: AgentBrand): string {
  const s = cleanWho(raw);
  if (!s) return "";
  const lower = s.toLowerCase();
  if (GENERIC_LABELS.has(lower)) return "";
  if (brand !== "agent") {
    const brandName = BRAND_STYLE[brand].name.toLowerCase();
    // "claude-2" / "codex_hero" / "Claude Code · teaser" / "hero-codex" → strip redundant brand token.
    const stripped = s
      .replace(new RegExp(`^(?:${brandName}(?:\\s+(?:code|cli))?|claude\\s+code|gemini\\s+cli|cursor-agent)(?:\\s*[·:/_-]+\\s*|\\s+)`, "i"), "")
      .replace(new RegExp(`(?:\\s*[·:/_-]+\\s*|\\s+)(?:${brandName}(?:\\s+(?:code|cli))?|claude\\s+code|gemini\\s+cli|cursor-agent)$`, "i"), "")
      .trim();
    if (!stripped || GENERIC_LABELS.has(stripped.toLowerCase())) return "";
    return stripped;
  }
  return s;
}

function clipLabel(s: string, max = 24): string {
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

/** Deterministic 32-bit FNV-1a seed from any string (node id or label). */
export function seedFromId(id: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < id.length; i++) {
    h ^= id.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h || 1;
}

/** Deterministic PRNG in [0, 1) (Mulberry32). */
export function createRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Resolve the real AI brand, crisp pill label, and colour for a working node's cursor. */
export function resolveAgentCursor(input: AgentCursorInput): AgentCursorInfo {
  const cleanBusy = cleanWho(input.busyWho);
  const cleanNode = cleanWho(input.nodeAgent);
  const cleanProg = cleanWho(input.progressAgent);
  const cleanHint = cleanWho(input.runtimeHint);

  const progBrand = detectAgentBrand(cleanProg);
  const busyBrand = detectAgentBrand(cleanBusy);
  const hintBrand = detectAgentBrand(cleanHint);
  const nodeBrand = detectAgentBrand(cleanNode);

  // Live active worker signals (progressAgent, busyWho, running runtimeHint) always win over
  // historical node creator metadata (`nodeAgent`), so e.g. Codex editing a node created by Antigravity shows Codex.
  const brand: AgentBrand = progBrand ?? busyBrand ?? hintBrand ?? nodeBrand ?? "agent";

  const role =
    roleSuffix(cleanBusy, brand) ||
    (!cleanBusy && (!nodeBrand || nodeBrand === brand) ? roleSuffix(cleanNode, brand) : "");
  let label: string;
  let color: string;
  if (brand !== "agent") {
    const style = BRAND_STYLE[brand];
    label = clipLabel(role ? `${style.name} · ${role}` : style.name);
    color = style.color;
  } else {
    const raw = role || cleanBusy || cleanProg || cleanHint || cleanNode || "Agent";
    label = clipLabel(GENERIC_LABELS.has(raw.toLowerCase()) ? "Agent" : raw);
    color = FALLBACK_COLORS[seedFromId(label.toLowerCase()) % FALLBACK_COLORS.length];
  }

  const anchor =
    input.anchor && Number.isFinite(input.anchor.x) && Number.isFinite(input.anchor.y)
      ? {
          x: Math.max(0.1, Math.min(0.84, input.anchor.x)),
          y: Math.max(0.1, Math.min(0.84, input.anchor.y)),
        }
      : undefined;

  return { brand, label, color, ...(anchor ? { anchor } : {}) };
}

export type CursorSegment = {
  /** Start point (0..1 of node box). */
  sx: number;
  sy: number;
  /** Quadratic Bezier control point (0..1 of node box). */
  cx: number;
  cy: number;
  /** End point (0..1 of node box). */
  tx: number;
  ty: number;
  /** Glide duration in ms. */
  moveMs: number;
  /** Settle/inspect pause in ms after arriving. */
  pauseMs: number;
  /** Subtle click ripple on arrival. */
  tap: boolean;
};

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** Pick the next organic curved glide inside [0.14..0.80] × [0.12..0.82] (or around an active pin anchor). */
export function nextCursorSegment(
  rand: () => number,
  from: { x: number; y: number },
  anchor?: { x: number; y: number },
): CursorSegment {
  let tx = from.x;
  let ty = from.y;
  const minStep = anchor ? 0.08 : 0.17;
  for (let i = 0; i < 8; i++) {
    if (anchor && rand() < 0.78) {
      const spread = rand() < 0.75 ? 0.15 : 0.28;
      tx = clamp(anchor.x + (rand() * 2 - 1) * spread, 0.1, 0.82);
      ty = clamp(anchor.y + (rand() * 2 - 1) * spread, 0.1, 0.84);
    } else {
      tx = 0.14 + rand() * 0.66;
      ty = 0.12 + rand() * 0.70;
    }
    if (Math.hypot(tx - from.x, ty - from.y) >= minStep) break;
  }
  const dx = tx - from.x;
  const dy = ty - from.y;
  const dist = Math.hypot(dx, dy) || 0.01;
  // Natural human hand arc: perpendicular offset proportional to chord length.
  const bend = (rand() < 0.5 ? -1 : 1) * (0.1 + rand() * 0.16) * dist;
  const cx = clamp((from.x + tx) / 2 + (-dy / dist) * bend, 0.06, 0.9);
  const cy = clamp((from.y + ty) / 2 + (dx / dist) * bend, 0.06, 0.9);
  const moveMs = Math.round(760 + Math.min(1, dist / 0.65) * 440 + rand() * 180);
  const pauseMs = Math.round(520 + rand() * 620);
  const tap = rand() < 0.48;
  return { sx: from.x, sy: from.y, cx, cy, tx, ty, moveMs, pauseMs, tap };
}

/** Smooth cubic ease-in-out in [0, 1]. */
export function easeInOutCubic(t: number): number {
  const u = clamp(t, 0, 1);
  return u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2;
}

/** Evaluate a quadratic Bezier point at normalized parameter t in [0, 1]. */
export function sampleBezier(seg: CursorSegment, t: number): { x: number; y: number } {
  const e = easeInOutCubic(t);
  const m = 1 - e;
  return {
    x: m * m * seg.sx + 2 * m * e * seg.cx + e * e * seg.tx,
    y: m * m * seg.sy + 2 * m * e * seg.cy + e * e * seg.ty,
  };
}

/**
 * Match board nodes on the active page whose `src` corresponds to one of the file paths
 * recently edited/written by a live terminal agent (`AgentRun.files`).
 * Checks exact normalized path, trailing `/<src>` suffix (for absolute paths), and, for a bare file name, a unique basename.
 */
export function matchNodesByFiles<N extends { id: string; src?: string }>(nodes: readonly N[], files: readonly string[] | undefined): string[] {
  if (!files?.length || !nodes.length) return [];
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+/g, "/");
  const normFiles = files.map(norm).filter(Boolean);
  if (!normFiles.length) return [];

  const matched = new Set<string>();
  const byBase = new Map<string, string[]>();
  for (const n of nodes) {
    if (!n.src) continue;
    const src = norm(n.src);
    const base = src.slice(src.lastIndexOf("/") + 1);
    if (base) (byBase.get(base) ?? byBase.set(base, []).get(base)!).push(n.id);
    for (const f of normFiles) {
      if (f === src || f.endsWith("/" + src) || (f.includes("/") && src.endsWith("/" + f))) {
        matched.add(n.id);
        break;
      }
    }
  }
  // A bare file name says no folder: only when one node has that name. A path in another folder is another file
  //.
  for (const f of normFiles) {
    const hits = f.includes("/") ? undefined : byBase.get(f);
    if (hits && hits.length === 1) matched.add(hits[0]);
  }
  return [...matched];
}

export type CanvasCursorArea = { x: number; y: number; w: number; h: number; anchor?: { x: number; y: number } };

/**
 * Compute a board-space flight area for a working process without a single target node
 * (a comment on the empty canvas, a general-agent page task, a terminal job, or a live terminal session).
 */
export function canvasWorkArea(
  pageNodes: readonly { x: number; y: number; w: number; h: number }[],
  opts: {
    pin?: { x: number; y: number };
    marksBox?: { x: number; y: number; w: number; h: number };
    slot?: number;
  } = {},
): CanvasCursorArea {
  if (opts.marksBox && opts.marksBox.w > 0 && opts.marksBox.h > 0) {
    const pad = 48;
    const w = Math.max(240, opts.marksBox.w + pad * 2);
    const h = Math.max(180, opts.marksBox.h + pad * 2);
    return {
      x: Math.round(opts.marksBox.x + opts.marksBox.w / 2 - w / 2),
      y: Math.round(opts.marksBox.y + opts.marksBox.h / 2 - h / 2),
      w: Math.round(w),
      h: Math.round(h),
      anchor: { x: 0.5, y: 0.5 },
    };
  }
  if (opts.pin && Number.isFinite(opts.pin.x) && Number.isFinite(opts.pin.y)) {
    const w = 280;
    const h = 200;
    return {
      x: Math.round(opts.pin.x - w / 2),
      y: Math.round(opts.pin.y - h / 2),
      w,
      h,
      anchor: { x: 0.5, y: 0.5 },
    };
  }
  const slot = opts.slot ?? 0;
  if (pageNodes.length) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const n of pageNodes) {
      if (n.x < minX) minX = n.x;
      if (n.y < minY) minY = n.y;
      if (n.x + n.w > maxX) maxX = n.x + n.w;
      if (n.y + n.h > maxY) maxY = n.y + n.h;
    }
    const w = Math.min(640, Math.max(360, maxX - minX));
    const h = Math.min(460, Math.max(260, maxY - minY));
    const cx = (minX + maxX) / 2 + (slot % 2 === 0 ? 0 : 120);
    const cy = (minY + maxY) / 2 + Math.floor(slot / 2) * 80;
    return { x: Math.round(cx - w / 2), y: Math.round(cy - h / 2), w: Math.round(w), h: Math.round(h) };
  }
  return { x: 80 + slot * 140, y: 80, w: 420, h: 280 };
}
