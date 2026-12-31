// Pen strokes. Two uses, apart: a comment's DRAWING (the pen in the comment box; kept with the
// comment: node space on a node, board px on the empty canvas) and a SKETCH (the pen tool; all
// strokes of one use are one node of kind "sketch", in node pixels, .board/sketches/<id>.svg).
// Comments from before keep their MARKS (node space 0–1), drawn the same way.
// The server draws every SVG from numbers only (perfect-freehand outlines); it never stores
// SVG text from the browser.
import { getStroke } from "perfect-freehand";
import { BoardError } from "./errors.js";

/** One stroke: points [x, y, pressure]. */
export type Stroke = { points: [number, number, number][]; color?: string };

/** The canvas accent (coral) first: marks; ink: sketches. ui/ink.ts uses the same values. */
export const PALETTE = ["#d97757", "#232323", "#2a9d8f", "#6f7fd6", "#c9921a"];
export const MARK_COLOR = PALETTE[0];
export const SKETCH_COLOR = PALETTE[1];
const MAX_STROKES = 200;
const MAX_POINTS = 20000;

/**
 * Strokes from the browser: numbers only, rounded; "unit" clamps x and y to 0–1 (a mark),
 * "near" to −100…100, "free" keeps pixels (a sketch, a drawing on the canvas).
 * Anything else is refused.
 */
export function cleanStrokes(raw: unknown, space: "unit" | "near" | "free" = "unit"): Stroke[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_STROKES) throw new BoardError(`strokes must be a list of at most ${MAX_STROKES}`, 1);
  let total = 0;
  const [lo, hi] = space === "near" ? [-100, 100] : [0, 1];
  const fine = space === "near" ? 1e6 : 1e4;
  const round = space === "free" ? (v: number) => Math.round(v * 10) / 10 : (v: number) => Math.round(Math.max(lo, Math.min(hi, v)) * fine) / fine;
  return raw.map((s) => {
    const pts = (s as { points?: unknown })?.points;
    if (!Array.isArray(pts) || pts.length < 1) throw new BoardError("a stroke needs points", 1);
    total += pts.length;
    if (total > MAX_POINTS) throw new BoardError(`at most ${MAX_POINTS} points in all`, 1);
    const points = pts.map((p) => {
      if (!Array.isArray(p) || p.length < 2 || !p.slice(0, 3).every((v) => typeof v === "number" && Number.isFinite(v))) {
        throw new BoardError("a point is [x, y] or [x, y, pressure], in numbers", 1);
      }
      if (space === "free" && (Math.abs(p[0]) > 1e5 || Math.abs(p[1]) > 1e5)) throw new BoardError("a point is too far away", 1);
      const pressure = typeof p[2] === "number" ? Math.max(0, Math.min(1, p[2])) : 0.5;
      return [round(p[0]), round(p[1]), Math.round(pressure * 100) / 100] as [number, number, number];
    });
    const color = (s as { color?: unknown }).color;
    return { points, ...(typeof color === "string" && PALETTE.includes(color.toLowerCase()) ? { color: color.toLowerCase() } : {}) };
  });
}

/** The box around all strokes (in their own space). */
export function strokesBox(strokes: Stroke[]): { x0: number; y0: number; x1: number; y1: number } | null {
  const pts = strokes.flatMap((s) => s.points);
  if (!pts.length) return null;
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
}

const f = (n: number) => (Math.round(n * 100) / 100).toString();

/** A closed outline (perfect-freehand) → an SVG path, with quadratic curves between points. */
function outlinePath(outline: number[][]): string {
  if (!outline.length) return "";
  if (outline.length < 3) return `M${f(outline[0][0])} ${f(outline[0][1])}Z`;
  let d = `M${f(outline[0][0])} ${f(outline[0][1])}Q`;
  for (let i = 0; i < outline.length; i++) {
    const [x0, y0] = outline[i];
    const [x1, y1] = outline[(i + 1) % outline.length];
    d += `${f(x0)} ${f(y0)} ${f((x0 + x1) / 2)} ${f((y0 + y1) / 2)} `;
  }
  return d.trim() + "Z";
}

/** The pen look: the same options in the canvas (ui/Pen.tsx) and here. */
export const PEN = { thinning: 0.55, smoothing: 0.5, streamline: 0.45 };

/** The SVG paths of strokes, with points scaled by sx/sy; size = the pen width in output pixels. */
export function strokePaths(strokes: Stroke[], sx: number, sy: number, size: number, fallback: string): string {
  return strokes
    .map((s) => {
      const pts = s.points.map(([x, y, p]) => [x * sx, y * sy, p]);
      const simulate = s.points.every((p) => p[2] === 0.5);
      const outline = getStroke(pts, { size, ...PEN, simulatePressure: simulate, last: true });
      return `<path d="${outlinePath(outline)}" fill="${s.color ?? fallback}"/>`;
    })
    .join("");
}

/** A sketch node's file: strokes in node pixels on a transparent w×h canvas. */
export function sketchSvg(strokes: Stroke[], w: number, h: number): string {
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.round(w)}" height="${Math.round(h)}" viewBox="0 0 ${Math.round(w)} ${Math.round(h)}">` +
    strokePaths(strokes, 1, 1, 6, SKETCH_COLOR) +
    `</svg>\n`
  );
}

/** Marks (node space 0–1) drawn over a node of w×h pixels. */
export function marksSvg(marks: Stroke[], w: number, h: number): string {
  const size = Math.max(4, Math.round(Math.max(w, h) / 220));
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${Math.round(w)}" height="${Math.round(h)}" viewBox="0 0 ${Math.round(w)} ${Math.round(h)}">` +
    strokePaths(marks, w, h, size, MARK_COLOR) +
    `</svg>\n`
  );
}
