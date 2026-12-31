// Touch and keyboard numbers of the canvas on a phone: the finger pinch
// (ui/pinch.ts), the keyboard inset of the comment box (ui/keyboard.ts) and the tool layers' guard
// against a second finger (ui/CommentLayer.tsx, ui/Pen.tsx, ui/Box.tsx).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  pinchViewport,
  oneFingerZoomViewport,
  OneFingerZoom,
  ONE_FINGER_ZOOM_PX,
  ONE_FINGER_ENGAGE_DY,
  ONE_FINGER_DOUBLE_MS,
  ONE_FINGER_DOUBLE_DIST,
  ONE_FINGER_TAP_MS,
  keyboardInset,
  Fingers,
  ScreenFinger,
} from "../dist/gesture.js";

const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg}: ${a} ≠ ${b}`);

test("pinch: the zoom follows the fingers' distance; the board point under their middle stays there", () => {
  const v0 = { x: 16, y: 232, zoom: 0.358 };
  const a0 = { x: 145, y: 600 };
  const b0 = { x: 245, y: 600 };
  // apart, 100 → 200 px: × 2, around the middle (195, 600)
  const v = pinchViewport(v0, a0, b0, { x: 95, y: 600 }, { x: 295, y: 600 }, 0.02, 2);
  near(v.zoom, 0.716, "zoom × 2");
  const under = (vp, m) => ({ x: (m.x - vp.x) / vp.zoom, y: (m.y - vp.y) / vp.zoom });
  const p0 = under(v0, { x: 195, y: 600 });
  const p1 = under(v, { x: 195, y: 600 });
  near(p1.x, p0.x, "same board x under the middle");
  near(p1.y, p0.y, "same board y under the middle");
  // together, 100 → 50 px: × 0.5
  near(pinchViewport(v0, a0, b0, { x: 170, y: 600 }, { x: 220, y: 600 }, 0.02, 2).zoom, 0.179, "zoom × 0.5");
  // the same distance, both fingers 40 px down: no zoom, the view moves 40 px (a two-finger pan)
  const pan = pinchViewport(v0, a0, b0, { x: 145, y: 640 }, { x: 245, y: 640 }, 0.02, 2);
  near(pan.x, 16, "pan x");
  near(pan.y, 272, "pan y");
  assert.equal(pan.zoom, 0.358);
  // React Flow's limits
  assert.equal(pinchViewport({ x: 0, y: 0, zoom: 1.5 }, a0, b0, { x: 0, y: 600 }, { x: 390, y: 600 }, 0.02, 2).zoom, 2);
  assert.equal(pinchViewport({ x: 0, y: 0, zoom: 0.03 }, a0, b0, { x: 190, y: 600 }, { x: 200, y: 600 }, 0.02, 2).zoom, 0.02);
  // two fingers on one point: no zoom, no NaN
  const same = pinchViewport(v0, a0, a0, a0, a0, 0.02, 2);
  assert.ok(Number.isFinite(same.x) && same.zoom === 0.358);
});

test("keyboard: the comment box goes up by what the keyboard covers, whether iOS pans the page or not", () => {
  assert.equal(keyboardInset(844, { height: 844, offsetTop: 0 }), 0, "no keyboard");
  assert.equal(keyboardInset(844, { height: 508, offsetTop: 0 }), 336, "a 336 px keyboard, the page not panned");
  assert.equal(keyboardInset(844, { height: 508, offsetTop: 336 }), 0, "iOS panned the page by the keyboard: the bottom of the layout is the keyboard's top");
  assert.equal(keyboardInset(844, { height: 508, offsetTop: 100 }), 236, "a part pan");
  assert.equal(keyboardInset(844, { height: 900, offsetTop: 0 }), 0, "never below 0");
  assert.equal(keyboardInset(844, { height: 507.6, offsetTop: 0 }), 336, "whole px");
});

test("fingers: a second finger turns a press into a pinch until every finger is up", () => {
  const f = new Fingers();
  assert.equal(f.press(1), false, "one finger: a press (a pin, a line, a title)");
  assert.equal(f.lift(1), false, "its end counts");
  assert.equal(f.multi, false);
  assert.equal(f.press(2), false);
  assert.equal(f.press(3), true, "the second finger: a pinch");
  assert.equal(f.lift(3), true, "its end is ignored");
  assert.equal(f.multi, true, "one finger left from the pinch: still nothing");
  assert.equal(f.lift(2), true, "the last end of the pinch is ignored too");
  assert.equal(f.multi, false, "all up: the next press counts again");
  assert.equal(f.press(4), false);
  assert.equal(f.lift(4), false);
});

// A Mac with a touchscreen: Chrome says a finger's drag as a scroll (ScreenFinger). The recordings are real.
const REC = JSON.parse(fs.readFileSync(new URL("./fixtures/mac-touchscreen-chrome.json", import.meta.url), "utf8"));
/** The scrolls of a recording, one entry per run (a pause of 150 ms, or a pointer move, ends one). */
const runs = (rec, f = new ScreenFinger()) => {
  const out = [];
  let run = null;
  for (const [t, kind, x, y, a, b, momentum] of rec.events) {
    if (kind === "move") {
      f.move(x, y, a, b, t);
      run = null;
    } else if (kind === "wheel") {
      const on = f.scroll(x, y, a, b, momentum === 1, t);
      if (!run || t - run.t > 150) out.push((run = { on: [] }));
      run.t = t;
      run.on.push(on);
      run.to = { ...f.at };
    }
  }
  return out;
};

test("a finger on a Mac's screen: each of its scrolls is known from the first event, with one finger or two", () => {
  for (const [name, n] of [["oneFinger", 4], ["moreFingers", 5]]) {
    const r = runs(REC[name]).filter((q) => q.on.length > 5);
    assert.equal(r.length, n, `${name}: the runs`);
    for (const q of r) assert.ok(q.on.every(Boolean), `${name}: every event of a run`);
  }
});

test("the trackpad is never a finger: after a travel, at rest, after a jump, when the cursor comes back to the window", () => {
  const r = runs(REC.trackpad);
  assert.equal(r.length, 5);
  assert.ok(r.every((q) => q.on.every((v) => !v)));
  // After a finger the pointer goes back to the cursor; a trackpad's scroll there is the trackpad's again.
  const f = new ScreenFinger();
  runs(REC.oneFinger, f);
  assert.equal(f.on, false, "the last finger is over");
  assert.equal(f.scroll(308, 279, 0, 10, false, 144_570), false);
  // The browser shows the resting cursor again (no jump), then the trackpad scrolls at once.
  f.move(308.171875, 279.984375, 0, 0, 150_000);
  assert.equal(f.scroll(308, 279, 0, 10, false, 150_005), false);
});

test("a finger's line: from where it landed to where it lifted, without the momentum", () => {
  const [A, B] = REC.oneFinger.targets;
  const r = runs(REC.oneFinger).filter((q) => q.on.length > 5);
  const off = (p, [x, y]) => Math.hypot(p.x - x, p.y - y);
  // The person's aim is loose (the targets are 52 px wide); the first run was let go before B and has momentum.
  assert.ok(off(r[1].to, B) < 60 && off(r[2].to, B) < 60, `A to B ends at ${JSON.stringify([r[1].to, r[2].to])}`);
  assert.ok(off(r[3].to, A) < 60, `B to A ends at ${JSON.stringify(r[3].to)}`);
});

test("one-finger zoom math: drag down zooms in, drag up zooms out, anchor point stays fixed", () => {
  const v0 = { x: 40, y: 120, zoom: 0.5 };
  const anchor = { x: 200, y: 350 };
  const under = (vp) => ({ x: (anchor.x - vp.x) / vp.zoom, y: (anchor.y - vp.y) / vp.zoom });
  const p0 = under(v0);

  // Drag down by ONE_FINGER_ZOOM_PX doubles zoom.
  const zoomedIn = oneFingerZoomViewport(v0, anchor, ONE_FINGER_ZOOM_PX, 0.02, 16);
  near(zoomedIn.zoom, 1.0, "down doubles zoom");
  near(under(zoomedIn).x, p0.x, "anchor board x stays pinned (zoom in)");
  near(under(zoomedIn).y, p0.y, "anchor board y stays pinned (zoom in)");

  // Drag up by ONE_FINGER_ZOOM_PX halves zoom.
  const zoomedOut = oneFingerZoomViewport(v0, anchor, -ONE_FINGER_ZOOM_PX, 0.02, 16);
  near(zoomedOut.zoom, 0.25, "up halves zoom");
  near(under(zoomedOut).x, p0.x, "anchor board x stays pinned (zoom out)");
  near(under(zoomedOut).y, p0.y, "anchor board y stays pinned (zoom out)");

  // Clamped to min/max cleanly.
  assert.equal(oneFingerZoomViewport(v0, anchor, 5000, 0.02, 16).zoom, 16);
  assert.equal(oneFingerZoomViewport(v0, anchor, -5000, 0.02, 16).zoom, 0.02);
  // Non-finite dy returns original viewport.
  assert.deepEqual(oneFingerZoomViewport(v0, anchor, Number.NaN, 0.02, 16), v0);
});

test("OneFingerZoom state machine: double-tap-drag zooms, plain double-tap does not, horizontal swipe bails out", () => {
  const v0 = { x: 10, y: 20, zoom: 1 };
  const anchor = { x: 180, y: 300 };
  const cap = () => ({ anchor, viewport: v0 });

  // 1. Tap 1 + quick Tap 2 + drag down -> zooms in smoothly from threshold edge.
  const g = new OneFingerZoom();
  assert.equal(g.down(1, { x: 180, y: 300 }, 1000, true, cap), "tap1");
  assert.deepEqual(g.up(1, { x: 182, y: 301 }, 1080), { zoomed: false });
  assert.equal(g.down(2, { x: 185, y: 304 }, 1200, true, cap), "armed");
  assert.equal(g.armed, true);
  assert.deepEqual(g.move(2, { x: 185, y: 307 }, 0.02, 16), { kind: "pending" });
  const start = g.move(2, { x: 185, y: 304 + ONE_FINGER_ENGAGE_DY }, 0.02, 16);
  assert.equal(start.kind, "zoom");
  assert.equal(start.started, true);
  near(start.viewport.zoom, 1, "zero jump right at engage threshold");
  const next = g.move(2, { x: 192, y: 304 + ONE_FINGER_ENGAGE_DY + ONE_FINGER_ZOOM_PX }, 0.02, 16);
  assert.equal(next.kind, "zoom");
  assert.equal(next.started, false);
  near(next.viewport.zoom, 2, "drag down by ONE_FINGER_ZOOM_PX doubles zoom");
  assert.equal(g.active, true);
  assert.deepEqual(g.up(2, { x: 192, y: 420 }, 1600), { zoomed: true });
  assert.equal(g.active, false);

  // 2. Plain double-tap (lift before threshold) does NOT zoom so normal double-tap still works.
  const g2 = new OneFingerZoom();
  g2.down(1, { x: 100, y: 100 }, 1000, true, cap);
  g2.up(1, { x: 100, y: 100 }, 1050);
  assert.equal(g2.down(2, { x: 102, y: 101 }, 1180, true, cap), "armed");
  assert.deepEqual(g2.move(2, { x: 102, y: 104 }, 0.02, 16), { kind: "pending" });
  assert.deepEqual(g2.up(2, { x: 102, y: 104 }, 1240), { zoomed: false });

  // 3. Slow tap 1 (> ONE_FINGER_TAP_MS) or too-late / too-far tap 2 does not arm.
  const g3 = new OneFingerZoom();
  g3.down(1, { x: 100, y: 100 }, 1000, true, cap);
  g3.up(1, { x: 100, y: 100 }, 1000 + ONE_FINGER_TAP_MS + 50);
  assert.equal(g3.down(2, { x: 100, y: 100 }, 1400, true, cap), "tap1");
  g3.up(2, { x: 100, y: 100 }, 1450);
  assert.equal(g3.down(3, { x: 100, y: 100 }, 1450 + ONE_FINGER_DOUBLE_MS + 50, true, cap), "tap1");
  g3.up(3, { x: 100, y: 100 }, 1900);
  assert.equal(g3.down(4, { x: 100 + ONE_FINGER_DOUBLE_DIST + 10, y: 100 }, 2000, true, cap), "tap1");

  // 4. Pure horizontal swipe after a tap bails out so normal horizontal pan still works.
  const g4 = new OneFingerZoom();
  g4.down(1, { x: 100, y: 200 }, 1000, true, cap);
  g4.up(1, { x: 100, y: 200 }, 1050);
  assert.equal(g4.down(2, { x: 100, y: 200 }, 1180, true, cap), "armed");
  assert.deepEqual(g4.move(2, { x: 120, y: 201 }, 0.02, 16), { kind: "none" });
  assert.equal(g4.armed, false);
  assert.equal(g4.active, false);

  // 5. Disallowed target (e.g. UI button/panel) cancels any armed tap.
  const g5 = new OneFingerZoom();
  g5.down(1, { x: 100, y: 200 }, 1000, true, cap);
  g5.up(1, { x: 100, y: 200 }, 1050);
  assert.equal(g5.down(2, { x: 100, y: 200 }, 1180, false, cap), "idle");

  // 6. Clamping at max zoom rebases so reversing upward responds immediately with no dead zone.
  const g6 = new OneFingerZoom();
  g6.down(1, { x: 100, y: 200 }, 1000, true, () => ({ anchor, viewport: { x: 0, y: 0, zoom: 12 } }));
  g6.up(1, { x: 100, y: 200 }, 1050);
  g6.down(2, { x: 100, y: 200 }, 1150, true, () => ({ anchor, viewport: { x: 0, y: 0, zoom: 12 } }));
  g6.move(2, { x: 100, y: 200 + ONE_FINGER_ENGAGE_DY }, 0.02, 16);
  const hitMax = g6.move(2, { x: 100, y: 500 }, 0.02, 16);
  assert.equal(hitMax.viewport.zoom, 16);
  const reverse = g6.move(2, { x: 100, y: 490 }, 0.02, 16);
  assert.ok(reverse.viewport.zoom < 16, `expected immediate zoom-out on reverse, got ${reverse.viewport.zoom}`);
});
