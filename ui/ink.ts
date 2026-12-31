// A sketch's strokes (the pen tool, P) in the canvas: the same outline (perfect-freehand) and options as the
// server (src/strokes.ts), so a sketch looks the same while it is drawn, in its SVG file and in the PNG an agent
// reads. The red drawing of a comment or a task has one width on the screen: src/inkline.ts.
import { getStroke } from "perfect-freehand";

export type Pt = [number, number, number];
export type Stroke = { points: Pt[]; color?: string };

export const PEN = { thinning: 0.55, smoothing: 0.5, streamline: 0.45 };
export const MARK_COLOR = "#d97757";
export const SKETCH_COLOR = "#232323";
export const SKETCH_SIZE = 6;

const f = (n: number) => (Math.round(n * 100) / 100).toString();

export function strokeD(points: Pt[], size: number): string {
  if (!points.length) return "";
  const simulate = points.every((p) => p[2] === 0.5);
  const outline = getStroke(points, { size, ...PEN, simulatePressure: simulate, last: true });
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
