// Touch and keyboard numbers of the canvas on a phone. Pure functions: the canvas (ui/pinch.ts, ui/keyboard.ts) uses them, the tests check them.

export type Point = { x: number; y: number };
export type Viewport = { x: number; y: number; zoom: number };

/**
 * A two-finger pinch: the canvas view when the fingers went from a0, b0 to a1, b1 (px of the canvas
 * box). The zoom follows the distance between the fingers, within min…max; the board point that was
 * under the fingers' middle at the start stays under their middle now (so the view also follows a
 * two-finger move, as in a map).
 */
export function pinchViewport(v0: Viewport, a0: Point, b0: Point, a1: Point, b1: Point, min: number, max: number): Viewport {
  const d0 = Math.hypot(b0.x - a0.x, b0.y - a0.y);
  const d1 = Math.hypot(b1.x - a1.x, b1.y - a1.y);
  const zoom = d0 > 0 && d1 > 0 ? Math.max(min, Math.min(max, (v0.zoom * d1) / d0)) : v0.zoom;
  const m0 = { x: (a0.x + b0.x) / 2, y: (a0.y + b0.y) / 2 };
  const m1 = { x: (a1.x + b1.x) / 2, y: (a1.y + b1.y) / 2 };
  // The board point under the first middle.
  const px = (m0.x - v0.x) / v0.zoom;
  const py = (m0.y - v0.y) / v0.zoom;
  return { x: m1.x - px * zoom, y: m1.y - py * zoom, zoom };
}

/** Vertical drag pixels that double (down) or halve (up) the zoom in Google Maps–style one-finger zoom. */
export const ONE_FINGER_ZOOM_PX = 110;

/**
 * Google Maps–style one-finger double-tap-and-drag zoom: dragging down (`dy > 0`) zooms in,
 * dragging up (`dy < 0`) zooms out, keeping the board point under `anchor` (px of the canvas box)
 * pinned in place within `[min, max]`.
 */
export function oneFingerZoomViewport(
  v0: Viewport,
  anchor: Point,
  dy: number,
  min: number,
  max: number,
  pxPerDouble = ONE_FINGER_ZOOM_PX,
): Viewport {
  if (!Number.isFinite(dy) || !(v0.zoom > 0) || !(pxPerDouble > 0)) return v0;
  const zoom = Math.max(min, Math.min(max, v0.zoom * 2 ** (dy / pxPerDouble)));
  if (!Number.isFinite(zoom)) return v0;
  const px = (anchor.x - v0.x) / v0.zoom;
  const py = (anchor.y - v0.y) / v0.zoom;
  return { x: anchor.x - px * zoom, y: anchor.y - py * zoom, zoom };
}

export const ONE_FINGER_TAP_MS = 280;
export const ONE_FINGER_TAP_MOVE = 14;
export const ONE_FINGER_DOUBLE_MS = 340;
export const ONE_FINGER_DOUBLE_DIST = 48;
export const ONE_FINGER_ENGAGE_DY = 6;
const ONE_FINGER_HORIZ_BAIL = 14;
const ONE_FINGER_HORIZ_RATIO = 2.2;

type OneFingerState =
  | { kind: "idle" }
  | { kind: "tap1"; id: number; x0: number; y0: number; at: number; moved: boolean }
  | { kind: "armed"; id: number; x0: number; y0: number; anchor: Point; v0: Viewport; at: number }
  | { kind: "zooming"; id: number; anchor: Point; originY: number; v0: Viewport };

/**
 * Pure state machine for Google Maps–style one-finger zoom (tap, then quick second tap + vertical drag).
 * Plain double-taps (lifting before crossing `ONE_FINGER_ENGAGE_DY`) return `{ zoomed: false }` so normal
 * double-tap interactions (opening a node or editing text) stay untouched.
 */
export class OneFingerZoom {
  private state: OneFingerState = { kind: "idle" };
  private lastTap: { x: number; y: number; at: number } | null = null;

  /** Actively zooming with one finger. */
  get active(): boolean {
    return this.state.kind === "zooming";
  }

  /** Second tap is down, waiting to see if the finger drags vertically or lifts as a double-tap. */
  get armed(): boolean {
    return this.state.kind === "armed";
  }

  /** Touch identifier currently tracked (tap1, armed, or zooming), or null. */
  get touchId(): number | null {
    return this.state.kind === "idle" ? null : this.state.id;
  }

  /** Single-finger touchstart. `capture` is called lazily only when arming a second tap. */
  down(
    id: number,
    client: Point,
    now: number,
    allowed: boolean,
    capture: () => { anchor: Point; viewport: Viewport },
  ): "idle" | "tap1" | "armed" {
    if (!allowed) {
      this.cancel();
      return "idle";
    }
    const prev = this.lastTap;
    this.lastTap = null;
    if (prev && now - prev.at <= ONE_FINGER_DOUBLE_MS && Math.hypot(client.x - prev.x, client.y - prev.y) <= ONE_FINGER_DOUBLE_DIST) {
      const { anchor, viewport } = capture();
      this.state = { kind: "armed", id, x0: client.x, y0: client.y, anchor, v0: viewport, at: now };
      return "armed";
    }
    this.state = { kind: "tap1", id, x0: client.x, y0: client.y, at: now, moved: false };
    return "tap1";
  }

  /** Single-finger touchmove. */
  move(
    id: number,
    client: Point,
    min: number,
    max: number,
  ): { kind: "none" } | { kind: "pending" } | { kind: "zoom"; started: boolean; viewport: Viewport } {
    const s = this.state;
    if (s.kind === "idle" || s.id !== id) return { kind: "none" };
    if (s.kind === "tap1") {
      if (Math.hypot(client.x - s.x0, client.y - s.y0) > ONE_FINGER_TAP_MOVE) s.moved = true;
      return { kind: "none" };
    }
    if (s.kind === "armed") {
      const dx = client.x - s.x0;
      const dy = client.y - s.y0;
      if (Math.abs(dy) >= ONE_FINGER_ENGAGE_DY) {
        // Start zooming smoothly from the threshold edge (zero initial jump, preserves fast flicks).
        const originY = s.y0 + Math.sign(dy) * ONE_FINGER_ENGAGE_DY;
        const nextDy = client.y - originY;
        const viewport = oneFingerZoomViewport(s.v0, s.anchor, nextDy, min, max);
        const clamped = (viewport.zoom === max && nextDy > 0) || (viewport.zoom === min && nextDy < 0);
        this.state = { kind: "zooming", id, anchor: s.anchor, originY: clamped ? client.y : originY, v0: clamped ? viewport : s.v0 };
        return { kind: "zoom", started: true, viewport };
      }
      // Purely horizontal swipe right after a tap: bail out so normal canvas panning still works.
      if (Math.hypot(dx, dy) >= ONE_FINGER_HORIZ_BAIL && Math.abs(dx) > Math.abs(dy) * ONE_FINGER_HORIZ_RATIO) {
        this.state = { kind: "idle" };
        return { kind: "none" };
      }
      return { kind: "pending" };
    }
    const dy = client.y - s.originY;
    const viewport = oneFingerZoomViewport(s.v0, s.anchor, dy, min, max);
    // Rebase at zoom limits so reversing direction responds immediately with no dead zone.
    if ((viewport.zoom === max && dy > 0) || (viewport.zoom === min && dy < 0)) {
      s.v0 = viewport;
      s.originY = client.y;
    }
    return { kind: "zoom", started: false, viewport };
  }

  /** Single-finger touchend. Returns `{ zoomed: true }` if one-finger zoom actually engaged. */
  up(id: number, client: Point, now: number): { zoomed: boolean } {
    const s = this.state;
    if (s.kind === "idle" || s.id !== id) return { zoomed: false };
    this.state = { kind: "idle" };
    if (s.kind === "zooming") {
      this.lastTap = null;
      return { zoomed: true };
    }
    const quick = now - s.at <= ONE_FINGER_TAP_MS && Math.hypot(client.x - s.x0, client.y - s.y0) <= ONE_FINGER_TAP_MOVE;
    if (s.kind === "tap1") {
      if (!s.moved && quick) this.lastTap = { x: client.x, y: client.y, at: now };
      return { zoomed: false };
    }
    // Plain double-tap without dragging: leave normal double-tap alone; keep tap ready if followed by a 3rd tap-drag.
    if (quick) this.lastTap = { x: client.x, y: client.y, at: now };
    return { zoomed: false };
  }

  /** Cancel any in-flight state (2nd finger down, touchcancel, disallowed touch, unmount). */
  cancel(): { zoomed: boolean } {
    const zoomed = this.state.kind === "zooming";
    this.state = { kind: "idle" };
    this.lastTap = null;
    return { zoomed };
  }
}

/**
 * The height that the keyboard (or anything) covers at the bottom of the layout viewport: iOS Safari
 * keeps the page's size when the keyboard opens and only the visual viewport shrinks (and may be
 * panned down, offsetTop). A box fixed to the bottom of the layout viewport moves up by this much to
 * sit on the keyboard. Android Chrome resizes the page itself: 0 there.
 */
export function keyboardInset(innerHeight: number, vv: { height: number; offsetTop: number }): number {
  return Math.max(0, Math.round(innerHeight - vv.height - vv.offsetTop));
}

/**
 * One finger or more on a tool's layer (the comment tool, the pen, the text tool). A second finger
 * makes the touch a pinch: the press or stroke so far is dropped (no pin, no line, no title), and
 * nothing starts again until every finger is up.
 */
export class Fingers {
  private down = new Set<number>();
  /** True from a second finger until the last one is up. */
  multi = false;
  /** A pointer went down: true when it is the second (or more) finger. */
  press(id: number): boolean {
    this.down.add(id);
    if (this.down.size > 1) this.multi = true;
    return this.multi;
  }
  /** A pointer went up or was cancelled: true while it belongs to a pinch (ignore it). */
  lift(id: number): boolean {
    const was = this.multi;
    this.down.delete(id);
    if (this.down.size === 0) this.multi = false;
    return was;
  }
}

/**
 * A finger on the screen of a Mac. The page is told of no touch: a
 * finger that drags comes as a scroll, like the trackpad's. The two differ in the pointer before it
 * (recorded, test/fixtures/mac-touchscreen-chrome.json):
 *   a finger: the pointer is put at the finger in one jump that says «no movement» (movementX, Y 0), the
 *     scroll starts there 2–11 ms later, and after it (and its momentum) the pointer jumps back to the cursor;
 *   the trackpad: the scroll comes at the cursor, which travelled there or rests there.
 * In doubt it is the trackpad. A cursor that comes back to the window looks like a finger's landing too, so a
 * landing counts only for LAND_MS. The point of the scroll events stays where the finger landed; the finger
 * itself is that point less the scroll (1:1 with the glass), until it lifts.
 */
const LAND_MS = 120;
export class ScreenFinger {
  private last: Point | null = null;
  private land: (Point & { t: number }) | null = null;
  /** The scroll now is a finger's (also its momentum, until the pointer goes back). */
  on = false;
  /** The finger is up: what still comes is momentum. */
  lifted = false;
  /** Where the finger is, in window px. */
  at: Point = { x: 0, y: 0 };
  /** A pointer move (a mouse's, as the browser says): `mx`, `my` = its movementX, movementY; `t` = now, ms. */
  move(x: number, y: number, mx: number, my: number, t: number): void {
    // The same place again: Chrome says a landing twice.
    if (this.last && this.last.x === x && this.last.y === y) {
      if (this.land) this.land.t = t;
      return;
    }
    const jump = !this.last || Math.hypot(x - this.last.x, y - this.last.y) > 2;
    this.land = jump && mx === 0 && my === 0 ? { x, y, t } : null;
    this.last = { x, y };
    this.on = false;
  }
  /** A scroll (not a pinch): true when a finger on the screen makes it. */
  scroll(x: number, y: number, dx: number, dy: number, momentum: boolean, t: number): boolean {
    if (!this.on) {
      const l = this.land;
      if (!l || momentum || t - l.t > LAND_MS || Math.abs(x - l.x) > 1 || Math.abs(y - l.y) > 1) return false;
      this.on = true;
      this.lifted = false;
      this.at = { x: l.x, y: l.y };
    }
    if (momentum) this.lifted = true;
    if (!this.lifted) this.at = { x: this.at.x - dx, y: this.at.y - dy };
    return true;
  }
}
