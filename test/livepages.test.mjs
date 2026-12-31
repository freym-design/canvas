import { test } from "node:test";
import assert from "node:assert/strict";
import { FOCUS_OFF, FOCUS_ON, LARGE_MAX, MOVING_MAX, NEAR_PX, PARKED_LARGE_MAX, PARKED_MAX, RECENT_PAGES, RecentPages, VIEW_OFF, VIEW_ON, admitStep, nearestPage, pageLargeSpan, pageLiveWhy, parkPages, pickLargeIds } from "../dist/livepages.js";
import { earlyAt } from "../dist/server.js";

const base = { snap: true, active: false, selected: false, big: false, recent: false, view: false };

test("a page with a picture shows the picture unless a reason holds; the first reason is named", () => {
  assert.equal(pageLiveWhy(base), null);
  assert.equal(pageLiveWhy({ ...base, snap: false }), "nopic");
  assert.equal(pageLiveWhy({ ...base, view: true }), "view");
  assert.equal(pageLiveWhy({ ...base, recent: true, view: true }), "recent");
  assert.equal(pageLiveWhy({ ...base, big: true, recent: true }), "large");
  assert.equal(pageLiveWhy({ ...base, selected: true, big: true }), "selected");
  assert.equal(pageLiveWhy({ ...base, active: true, selected: true }), "active");
  assert.ok(VIEW_ON >= 1 && VIEW_OFF > VIEW_ON && RECENT_PAGES >= 1 && LARGE_MAX === 4);
});

test("moving pages stay on their picture for large/view and large slots cap at LARGE_MAX nearest-first", () => {
  assert.equal(pageLiveWhy({ ...base, big: true, moving: true }), null);
  assert.equal(pageLiveWhy({ ...base, big: true, moving: true, focus: true }), "large");
  assert.equal(pageLiveWhy({ ...base, view: true, moving: true }), null);
  assert.equal(pageLiveWhy({ ...base, big: true, moving: false }), "large");
  assert.equal(pageLiveWhy({ ...base, snap: false, moving: true }), "nopic");
  assert.equal(pageLiveWhy({ ...base, active: true, moving: true }), "active");
  assert.equal(pageLiveWhy({ ...base, selected: true, moving: true }), "selected");
  assert.equal(pageLiveWhy({ ...base, kept: true, moving: true }), "settings");
  assert.equal(pageLiveWhy({ ...base, oldpic: true, moving: true }), "oldpic");
  assert.equal(pageLiveWhy({ ...base, big: true, recent: true, moving: true }), "recent");

  const weights = new Map([
    ["p0", "still"],
    ["p1", "moving"],
    ["p3", "still"],
  ]);
  const weight = (id) => weights.get(id);
  // Nearest-first, skips moving (p1), admits unknown (p2, p4) up to LARGE_MAX (4).
  assert.deepEqual(pickLargeIds({ inView: ids(7), weight }), ["p0", "p2", "p3", "p4"]);
  // Once p2 reports moving, p2 drops out and p5 fills its slot.
  weights.set("p2", "moving");
  assert.deepEqual(pickLargeIds({ inView: ids(7), weight }), ["p0", "p3", "p4", "p5"]);
  assert.deepEqual(pickLargeIds({ inView: ids(5), weight: () => "moving" }), []);
});

test("focus mode auto-plays up to MOVING_MAX moving boards at ≤ FOCUS_ON with FOCUS_OFF hysteresis, and pageLargeSpan handles phone vs tall strips", () => {
  assert.equal(MOVING_MAX, 2);
  assert.equal(FOCUS_ON, 4);
  assert.equal(FOCUS_OFF, 6);

  const w = new Map([
    ["m0", "moving"],
    ["m1", "moving"],
    ["m2", "moving"],
    ["s0", "still"],
    ["s1", "still"],
  ]);
  const weight = (id) => w.get(id);

  // Overview (> FOCUS_OFF): 0 moving pages auto-play.
  assert.deepEqual(pickLargeIds({ inView: ["m0", "m1", "m2", "s0", "s1"], weight, focused: 8 }), ["s0", "s1"]);

  // Focus (≤ FOCUS_ON): at most MOVING_MAX (2) nearest moving pages auto-play inside LARGE_MAX (4).
  const focusedPick = pickLargeIds({ inView: ["m0", "m1", "m2", "s0", "s1"], weight, focused: 4 });
  assert.deepEqual(focusedPick, ["m0", "m1", "s0", "s1"]);

  // Between FOCUS_ON and FOCUS_OFF: already-running moving pages keep playing, no new moving page starts.
  assert.deepEqual(
    pickLargeIds({ inView: ["m2", "m0", "m1", "s0", "s1"], weight, focused: 5, admitted: focusedPick }),
    ["m0", "m1", "s0", "s1"],
  );
  assert.deepEqual(
    pickLargeIds({ inView: ["m0", "m1", "s0"], weight, focused: 5, admitted: [] }),
    ["s0"],
  );

  // Past FOCUS_OFF: moving pages return to snapshots even if previously admitted.
  assert.deepEqual(
    pickLargeIds({ inView: ["m0", "m1", "s0"], weight, focused: 7, admitted: focusedPick }),
    ["s0"],
  );

  // pageLargeSpan: desktop & mega-tall strips use width; tall phone boards use height (capped at min(2.2w, 900)).
  assert.equal(pageLargeSpan(1440, 900), 1440);
  assert.equal(pageLargeSpan(1440, 45000), 1440);
  assert.equal(pageLargeSpan(390, 844), 844);
  assert.equal(Math.round(pageLargeSpan(390, 19034)), 858);
  assert.equal(Math.round(pageLargeSpan(100, 2000)), 220);
});

test("the page nearest to the middle of the view runs live at any weight, from NEAR_PX on screen", () => {
  assert.equal(pageLiveWhy({ ...base, near: true, moving: true }), "near");
  assert.equal(pageLiveWhy({ ...base, near: true, oldpic: true }), "oldpic");
  const page = (id, x, y, w = 1440, h = 900) => ({ id, x, y, w, h });
  const list = [page("a", 0, 0), page("b", 1600, 0), page("tall", 3200, 0, 1440, 18_000)];
  assert.equal(nearestPage(list, 100, 100, 0.5), "a", "the middle is in it");
  assert.equal(nearestPage(list, 1590, 100, 0.5), "b", "between two: the nearest edge");
  assert.equal(nearestPage(list, 3300, 17_000, 0.5), "tall", "at the foot of a long page: its centre is far, its edge is not");
  assert.equal(nearestPage(list, 100, 100, (NEAR_PX - 1) / pageLargeSpan(1440, 900)), null, "too small on screen");
  assert.equal(nearestPage([], 0, 0, 1), null);
});

test("the pages that stand still: the newest stay, the ones the user looked at first, few very tall ones", () => {
  const p = (id, large = false, used = true) => ({ id, large, used });
  const ten = Array.from({ length: PARKED_MAX + 2 }, (_, i) => p(`p${i}`));
  assert.deepEqual(parkPages(ten), ten.slice(0, PARKED_MAX).map((x) => x.id));
  const tall = Array.from({ length: PARKED_LARGE_MAX + 2 }, (_, i) => p(`t${i}`, true));
  assert.deepEqual(parkPages([...tall, p("s")]), [...tall.slice(0, PARKED_LARGE_MAX).map((x) => x.id), "s"]);
  assert.deepEqual(parkPages([p("seen1", true, false), p("seen2", true, false), p("used", true)], 8, 2), ["used", "seen1"], "a page that was only in view goes first");
});

test("the pages used last: newest first, a use again moves it to the front, the oldest goes past the limit", () => {
  const r = new RecentPages(3);
  assert.equal(r.touch("a"), true);
  assert.equal(r.touch("a"), false, "the same page again changes nothing");
  r.touch("b");
  r.touch("c");
  assert.deepEqual(r.ids, ["c", "b", "a"]);
  r.touch("a");
  assert.deepEqual(r.ids, ["a", "c", "b"]);
  r.touch("d");
  assert.deepEqual(r.ids, ["d", "a", "c"]);
  assert.equal(r.has("b"), false, "b was the oldest: back to its picture");
  assert.equal(new RecentPages().max, RECENT_PAGES);
});

const ids = (n, p = "p") => Array.from({ length: n }, (_, i) => `${p}${i}`);

test("few pages in view come in a few at a time, the nearest first; pages that move never come in", () => {
  const known = new Map();
  const weight = (id) => known.get(id);
  for (const id of ids(6)) known.set(id, "still");
  known.set("p1", "moving");
  let a = admitStep({ inView: ids(6), weight, admitted: [], step: 2 });
  assert.deepEqual(a, ["p0", "p2"], "two per step, in the order given (the nearest first); p1 moves");
  a = admitStep({ inView: ids(6), weight, admitted: a, step: 2 });
  assert.deepEqual(a, ["p0", "p2", "p3", "p4"]);
  a = admitStep({ inView: ids(6), weight, admitted: a, step: 2 });
  assert.deepEqual(a, ["p0", "p2", "p3", "p4", "p5"]);
  known.set("p3", "moving");
  a = admitStep({ inView: ids(6), weight, admitted: a, step: 2 });
  assert.deepEqual(a, ["p0", "p2", "p4", "p5"], "a page found to move goes at once");
  a = admitStep({ inView: ["p4", "p9"], weight, admitted: a, step: 2 });
  assert.deepEqual(a, ["p4", "p9"], "the pages out of view go; p9 (weight not known yet) comes in");
});

test("pages of unknown weight: only a few at a time", () => {
  const a = admitStep({ inView: ids(10), weight: () => undefined, admitted: [], step: 10, unknownMax: 3 });
  assert.deepEqual(a, ["p0", "p1", "p2"]);
  const b = admitStep({ inView: ids(10), weight: (id) => (a.includes(id) ? "still" : undefined), admitted: a, step: 10, unknownMax: 3 });
  assert.deepEqual(b, ["p0", "p1", "p2", "p3", "p4", "p5"], "the first three are known now: three more");
});

test("the count holds still between on and off: a small pan does not flip frames", () => {
  const still = () => "still";
  const many = ids(VIEW_ON + 2);
  const before = ids(VIEW_ON);
  assert.deepEqual(admitStep({ inView: many, weight: still, admitted: before, step: 100 }), before, "past VIEW_ON: the live ones stay, no new one");
  assert.deepEqual(admitStep({ inView: many, weight: still, admitted: [], step: 100 }), [], "past VIEW_ON with none live: none starts");
  assert.deepEqual(admitStep({ inView: ids(VIEW_OFF + 1), weight: still, admitted: before, step: 100 }), [], "past VIEW_OFF: all back to pictures");
  const mixed = [...ids(VIEW_ON, "s"), ...ids(20, "m")];
  const a = admitStep({ inView: mixed, weight: (id) => (id[0] === "m" ? "moving" : "still"), admitted: [], step: 100 });
  assert.equal(a.length, VIEW_ON, "pages that move do not count: their pictures cost nothing");
});

test("the weight probe goes early in a frame page: after <head>, else <html>, else the doctype", () => {
  const at = (h) => h.slice(0, earlyAt(h));
  assert.equal(at('<!doctype html><html lang="en"><head><meta charset="utf-8"><script src=a.js></script>'), '<!doctype html><html lang="en"><head>');
  assert.equal(at("<!DOCTYPE html>\n<html>\n<body>x"), "<!DOCTYPE html>\n<html>");
  assert.equal(at("<!doctype html><header>no head tag</header>"), "<!doctype html>");
  assert.equal(at("<p>a fragment</p>"), "");
});

test("tall-page tiled snapshots, scaling, and mobile/desktop unsnapped live guards", async () => {
  const {
    isMobileOversizedFrame,
    isNopicOversizedFrame,
    NOPIC_LONG_DESKTOP,
    MAX_SNAP_TILES,
    TILE_PX_H,
    pickNopicIds,
    planSnapTiles,
    parseSnapTiles,
    snapTileUrl,
  } = await import("../dist/livepages.js");
  const { hdScale, smallScale, MAX_SNAP_SIDE, MAX_SMALL_SIDE, pageShot, pageShotTiled, hasChrome } = await import("../dist/snapshot.js");
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");

  const jpegDim = (buf) => {
    for (let i = 2; i < buf.length; ) {
      const m = buf.readUInt16BE(i);
      const l = buf.readUInt16BE(i + 2);
      if (m === 0xffc0 || m === 0xffc2) return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5) };
      i += 2 + l;
    }
    return null;
  };

  // Normal pages keep existing scales, stay single-image (no tiles), and stay live-eligible on mobile.
  assert.equal(smallScale(1440, 900), 0.5);
  assert.equal(Math.round(1440 * hdScale(1440, 900)), 1120);
  assert.equal(smallScale(390, 844), 0.5);
  assert.equal(hdScale(390, 844), 2);
  assert.equal(planSnapTiles(1440, 900), null);
  assert.equal(planSnapTiles(390, 844), null);
  assert.equal(planSnapTiles(1440, 8100), null);
  assert.equal(isMobileOversizedFrame(1440, 900), false);
  assert.equal(isMobileOversizedFrame(390, 844), false);
  assert.equal(isMobileOversizedFrame(1440, 2500), false);
  assert.equal(isNopicOversizedFrame(1440, 4000), false);

  // Mega-tall strips plan crisp vertical tiles (<= 3072 px tall each, <= 1120 px wide, capped at MAX_SNAP_TILES).
  const deskPlan = planSnapTiles(1440, 45000);
  assert.ok(deskPlan && deskPlan.count === 12, `1440×45000 -> 12 tiles, got ${deskPlan?.count}`);
  assert.ok(Math.round(1440 * deskPlan.scale) <= 1120);
  assert.ok(Math.round(deskPlan.tileCssH * deskPlan.scale) <= TILE_PX_H);
  assert.equal(deskPlan.slices.reduce((a, s) => a + s.h, 0), 45000);

  const mobPlan = planSnapTiles(390, 19034);
  assert.ok(mobPlan && mobPlan.count === 13, `390×19034 -> 13 tiles, got ${mobPlan?.count}`);
  assert.equal(mobPlan.scale, 2);
  assert.ok(Math.round(mobPlan.tileCssH * mobPlan.scale) <= TILE_PX_H);
  assert.equal(mobPlan.slices.reduce((a, s) => a + s.h, 0), 19034);

  const ultraPlan = planSnapTiles(1440, 200000);
  assert.ok(ultraPlan && ultraPlan.count === MAX_SNAP_TILES);
  assert.equal(ultraPlan.slices.reduce((a, s) => a + s.h, 0), 200000);

  // Tile URL parsing & cache-buster preservation.
  assert.deepEqual(parseSnapTiles("/snap/0123456789abcdef0123.jpg#tiles=12,3949"), {
    base: "/snap/0123456789abcdef0123.jpg",
    count: 12,
    tileCssH: 3949,
  });
  assert.equal(parseSnapTiles("/snap/0123456789abcdef0123.jpg#hd"), null);
  assert.equal(snapTileUrl("/snap/abc.jpg", 3), "/snap/abc.t3.jpg");
  assert.equal(snapTileUrl("snap/n_1.jpg?v=7", 11), "snap/n_1.t11.jpg?v=7");

  // Desktop allows up to NOPIC_LONG_DESKTOP (3) long unsnapped pages live; mobile skips all oversized frames.
  assert.equal(NOPIC_LONG_DESKTOP, 3);
  const fiveLong = [0, 1, 2, 3, 4].map((i) => ({ id: `l${i}`, w: 1440, h: 45000 }));
  assert.deepEqual(pickNopicIds(fiveLong, { coarse: false, limit: 4 }), ["l0", "l1", "l2"]);
  assert.deepEqual(
    pickNopicIds([...fiveLong, { id: "n0", w: 1440, h: 900 }, { id: "n1", w: 390, h: 844 }], { coarse: false, limit: 4 }),
    ["l0", "l1", "l2", "n0"],
  );
  assert.deepEqual(pickNopicIds(fiveLong, { coarse: true, limit: 1 }), []);
  assert.deepEqual(
    pickNopicIds([...fiveLong, { id: "n0", w: 390, h: 844 }], { coarse: true, limit: 1 }),
    ["n0"],
  );

  // Single-snap fallbacks stay within 8192 px (HD) and 4096 px (small), and never auto-boot live on mobile.
  for (const [w, h] of [
    [390, 19034],
    [1440, 45000],
  ]) {
    const hs = hdScale(w, h);
    const ss = smallScale(w, h);
    assert.ok(ss <= hs, `${w}×${h}: smallScale (${ss}) <= hdScale (${hs})`);
    assert.ok(Math.round(Math.max(w, h) * hs) <= MAX_SNAP_SIDE, `${w}×${h}: hd longest side <= ${MAX_SNAP_SIDE}`);
    assert.ok(Math.round(Math.max(w, h) * ss) <= MAX_SMALL_SIDE, `${w}×${h}: small longest side <= ${MAX_SMALL_SIDE}`);
    assert.equal(isMobileOversizedFrame(w, h), true);
    assert.equal(isNopicOversizedFrame(w, h), true);
  }

  if (hasChrome) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "freym-tall-snap-"));
    try {
      const html = path.join(dir, "tall.html");
      const small = path.join(dir, "tall.jpg");
      fs.writeFileSync(html, "<!doctype html><style>body{margin:0;height:45000px;background:linear-gradient(#f00,#0f0,#00f)}</style><h1>top</h1>");
      const tiled = await pageShotTiled("file://" + html, 1440, 45000, small, (i) => path.join(dir, `tall.t${i}.jpg`));
      assert.ok(tiled && tiled.count === 12 && tiled.tileCssH === 3949, `pageShotTiled captured 12 tiles: ${JSON.stringify(tiled)}`);
      const sDim = jpegDim(fs.readFileSync(small));
      assert.ok(sDim && sDim.h <= MAX_SMALL_SIDE, `overview JPEG <= 4096 tall: ${JSON.stringify(sDim)}`);
      for (let i = 0; i < tiled.count; i++) {
        const tf = path.join(dir, `tall.t${i}.jpg`);
        assert.ok(fs.existsSync(tf), `tile ${i} exists`);
        const d = jpegDim(fs.readFileSync(tf));
        assert.ok(d && d.w <= 1120 && d.h <= TILE_PX_H, `tile ${i} within 1120×${TILE_PX_H}: ${JSON.stringify(d)}`);
      }
      // Single-shot CDP fallback still works directly too.
      const single = path.join(dir, "single.jpg");
      const ok = await pageShot("file://" + html, 1440, 45000, single, hdScale(1440, 45000), 5000);
      assert.equal(ok, true, "pageShot captures 1440×45000 via CDP captureBeyondViewport");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});
