// The red line of a comment's or a task's drawing on the canvas. The outline of a sketch (src/strokes.ts) has its width in
// board px, and takes a pressure from the steps between the points in board px: the same line was 0.3 px on the screen at
// 10 % and 25 px at 400 %. This line is a sign on the canvas, as a pin is: its middle, stroked at a width of the screen
// (`.bd-ink-line` in ui/styles.css has the non-scaling stroke), so a zoom needs no new path. Pure: the canvas uses it
// (ui/Pins.tsx, ui/Pen.tsx), the tests check it. The pictures an agent gets keep their own size (`marksSvg`).
import { getStrokePoints } from "perfect-freehand";
import { PEN, type Stroke } from "./strokes.js";

/** The line's width on the screen (px) at a zoom: 4 from 50 % up, evenly down to 2 at 10 %, never under 2. */
export const inkWidth = (zoom: number) => Math.min(4, Math.max(2, 1.5 + 5 * zoom));

const f = (n: number) => (Math.round(n * 100) / 100).toString();
const at = ([x, y]: number[]) => `${f(x)} ${f(y)}`;

/** The middle of one stroke as an SVG path, smoothed as a sketch is. One point: a line of no length, its round ends draw a dot. */
export function inkPath(points: Stroke["points"]): string {
  if (!points.length) return "";
  // `size: 0`: every point counts (it drops the first ones up to that many board px). One point is drawn here: the
  // library adds a second one a board px away, 16 px at 1600 %.
  const p = points.length > 1 ? getStrokePoints(points, { streamline: PEN.streamline, size: 0, last: true }).map((s) => s.point) : [points[0]];
  const end = p.length - 1;
  if (end < 2) return `M${at(p[0])}L${at(p[end])}`;
  let d = `M${at(p[0])}`;
  for (let i = 1; i < end; i++) {
    const [x, y] = p[i];
    const [nx, ny] = p[i + 1];
    d += `Q${at(p[i])} ${i === end - 1 ? at(p[end]) : at([(x + nx) / 2, (y + ny) / 2])}`;
  }
  return d;
}
