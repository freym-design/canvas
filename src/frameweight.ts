// @ts-nocheck — this function runs inside a page's frame (the DOM), never in Node: server.ts puts its
// source early in the frame copy of an HTML page (before the page's own scripts), next to SCROLL_SCRIPT.
/**
 * Does this page keep moving when nobody touches it? The bench of that day: a board page of 23 landing pages fell to 29 fps
 * with all of them live, and the page scripts were only 7 % of the time over the frame budget: the rest
 * was drawing (videos, canvas animations, endless CSS animations, pages inside pages). So the frame
 * names what makes it draw every frame, not its script time.
 *
 * It only LISTENS (no animation loop of its own: a loop would make a still page draw): it counts the
 * page's requestAnimationFrame callbacks (it wraps the function before the page's scripts run, so a
 * library that keeps a reference to it is counted too), reads the running endless animations
 * (`document.getAnimations()`: CSS and Web Animations) and the playing videos. The first seconds after
 * the load do not count (an intro). Then it posts to the TOP window (the canvas), which finds the node
 * by walking up from the posting window, so a page inside a node page counts for that node:
 * `{ freym: "weight", moving, raf, rafMs, anims, videos }`, the first time and when `moving` changes.
 */
export function frameWeight() {
  try {
    if (document.currentScript) document.currentScript.remove();
  } catch (e) {}
  if (window === top) return;
  const SETTLE = 1500; // ms after the load that do not count
  const FIRST = 2500; // ms of the first look
  const EVERY = 4000; // ms between the next looks
  const RAF_MOVING = 20; // animation-frame callbacks a second that mean a loop
  let calls = 0;
  let ms = 0;
  const raf = window.requestAnimationFrame;
  if (typeof raf === "function") {
    const wrapped = function (cb) {
      if (typeof cb !== "function") return raf.call(window, cb);
      return raf.call(window, function (t) {
        calls++;
        const a = performance.now();
        try {
          return cb(t);
        } finally {
          ms += performance.now() - a;
        }
      });
    };
    try {
      Object.defineProperty(window, "requestAnimationFrame", { value: wrapped, writable: true, configurable: true });
    } catch (e) {
      window.requestAnimationFrame = wrapped;
    }
  }
  let since = 0;
  let last = null;
  /** How many times the page was stopped or went on (src/framepause.ts), and is it stopped now. */
  const stops = () => (window[Symbol.for("freym.real")] || {}).stops || 0;
  let seen = 0;
  const post = (m) => {
    try {
      top.postMessage(m, "*");
    } catch (e) {}
  };
  const look = () => {
    const now = performance.now();
    const secs = Math.max(0.5, (now - since) / 1000);
    const rate = calls / secs;
    const rateMs = ms / secs;
    calls = 0;
    ms = 0;
    since = now;
    // The page stood still for a part of this time: that says nothing about its weight.
    const n = stops();
    const stood = n !== seen || n % 2 === 1;
    seen = n;
    if (stood) return;
    let anims = 0;
    try {
      for (const a of document.getAnimations()) {
        if (a.playState !== "running") continue;
        const t = a.effect && a.effect.getComputedTiming ? a.effect.getComputedTiming() : null;
        if (t && t.endTime === Infinity) anims++;
      }
    } catch (e) {}
    let videos = 0;
    for (const v of document.querySelectorAll("video")) if (!v.paused && !v.ended && v.readyState > 2) videos++;
    const moving = rate >= RAF_MOVING || anims > 0 || videos > 0;
    // A hidden page (a tab in the back) gets no animation frames: its look says nothing.
    if (document.visibilityState !== "visible") return;
    if (moving === last) return;
    last = moving;
    post({ freym: "weight", moving, raf: Math.round(rate), rafMs: Math.round(rateMs * 10) / 10, anims, videos });
  };
  const start = () => {
    setTimeout(() => {
      calls = 0;
      ms = 0;
      since = performance.now();
      setTimeout(function next() {
        look();
        setTimeout(next, EVERY);
      }, FIRST);
    }, SETTLE);
  };
  if (document.readyState === "complete") start();
  else addEventListener("load", start, { once: true });
}
