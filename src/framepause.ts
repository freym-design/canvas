// @ts-nocheck — this function runs inside a page's frame (the DOM), never in Node: server.ts puts its source right after
// frameWeight, before the page's own scripts.
/**
 * Stop a page on the picture it shows now, and let it go on. Before, a page that moves by itself went back to its old picture when it had no live place: the
 * canvas jumped from the page to a picture and back. Now it stays loaded and stands still.
 *
 * The canvas (or the frame above) sends `{ freym: "pause", on }`. What stops: animation frames, timers, CSS animations
 * (a style sheet of its own, so the page's own states come back as they were), transitions and Web Animations, SVG
 * animations, videos and sounds, and each frame in the page. What was due during the pause runs after it, in its order;
 * an interval only goes on. Time itself does not stop: an animation that follows the clock goes on at a later point.
 * A frame that loads during the pause asks the one above and stops too.
 *
 * With `shot` (src/cdp.ts, before a picture is taken) an entrance goes to its end in place of a stop in the middle, and
 * a transition that begins while the tiles are taken ends at once: no half-transparent window in a picture.
 *
 * It wraps the page's timers, so it does nothing else than hold: the same ids, the same `this`, the same arguments.
 * freym's own scripts take the real ones from `window[Symbol.for("freym.real")]`: a pin on a stopped page still moves.
 */
export function framePause() {
  try {
    if (document.currentScript) document.currentScript.remove();
  } catch (e) {}
  if (window === top) return;
  /** The browser's own timers; `stops`: how many times the page was stopped or went on (odd = it stands still now). */
  const real = { stops: 0 };
  for (const k of ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "requestAnimationFrame", "cancelAnimationFrame"]) real[k] = window[k];
  try {
    Object.defineProperty(window, Symbol.for("freym.real"), { value: real });
  } catch (e) {}
  let paused = false;
  let shot = false;
  /** What came due during the pause: the page's id → how to ask for it again. */
  const held = new Map();
  /** After a pause a held callback has a new id; the page knows the old one. */
  const now = new Map();
  const set = (name, fn) => {
    try {
      Object.defineProperty(window, name, { value: fn, writable: true, configurable: true, enumerable: true });
    } catch (e) {
      window[name] = fn;
    }
  };
  const due = (id, kind, run, ...args) => {
    if (paused) held.set(id, { kind, run });
    else run.apply(window, args);
  };
  set("requestAnimationFrame", function (cb) {
    if (typeof cb !== "function") return real.requestAnimationFrame.call(window, cb);
    const id = real.requestAnimationFrame.call(window, (t) => due(id, "raf", cb, t));
    return id;
  });
  set("setTimeout", function (cb, ms, ...args) {
    if (typeof cb !== "function") return real.setTimeout.call(window, cb, ms, ...args);
    const id = real.setTimeout.call(window, () => due(id, "time", () => cb.apply(window, args)), ms);
    return id;
  });
  set("setInterval", function (cb, ms, ...args) {
    if (typeof cb !== "function") return real.setInterval.call(window, cb, ms, ...args);
    return real.setInterval.call(window, () => {
      if (!paused) cb.apply(window, args);
    }, ms);
  });
  const forget = (cancel) =>
    function (id) {
      held.delete(id);
      if (now.has(id)) {
        cancel.call(window, now.get(id));
        now.delete(id);
      }
      cancel.call(window, id);
    };
  set("cancelAnimationFrame", forget(real.cancelAnimationFrame));
  set("clearTimeout", forget(real.clearTimeout));
  set("clearInterval", forget(real.clearInterval));

  let sheet = null;
  let stopped = [];
  let media = [];
  let svgs = [];
  const tell = (on) => {
    for (let i = 0; i < window.frames.length; i++)
      try {
        window.frames[i].postMessage({ freym: "pause", on, shot }, "*");
      } catch (e) {}
  };
  const stopMedia = (m) => {
    if (m.paused || media.includes(m)) return;
    media.push(m);
    m.pause();
  };
  /** What still moves: once at the pause and once more after it (a transition that began in the last frame). */
  const hold = () => {
    if (!paused) return;
    for (const a of document.getAnimations ? document.getAnimations() : [])
      try {
        const t = shot && a.effect && a.effect.getComputedTiming ? a.effect.getComputedTiming() : null;
        if (t && t.endTime !== Infinity && a.playState !== "finished" && a.playState !== "idle") {
          a.finish();
          continue;
        }
        if (a.playState === "running" && !stopped.includes(a)) {
          a.pause();
          stopped.push(a);
        }
        // A pause waits for the next drawn frame, and a page off the screen draws none: it would go on until then. A set
        // time ends that wait at once.
        if (a.pending && a.playState === "paused") a.currentTime = a.currentTime;
      } catch (e) {}
    for (const m of document.querySelectorAll("video,audio")) stopMedia(m);
    for (const s of document.querySelectorAll("svg"))
      if (s.pauseAnimations && !s.animationsPaused() && s.querySelector("animate,animateTransform,animateMotion,set")) {
        s.pauseAnimations();
        svgs.push(s);
      }
  };
  document.addEventListener("play", (e) => paused && e.target && e.target.pause && stopMedia(e.target), true);
  const pause = () => {
    paused = true;
    real.stops++;
    try {
      if (!sheet) {
        sheet = new CSSStyleSheet();
        sheet.replaceSync(`*,*::before,*::after{animation-play-state:paused!important${shot ? ";transition:none!important" : ""}}`);
      }
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    } catch (e) {}
    hold();
    real.setTimeout.call(window, hold, 150);
    tell(true);
  };
  const go = () => {
    paused = false;
    real.stops++;
    try {
      document.adoptedStyleSheets = [...document.adoptedStyleSheets].filter((s) => s !== sheet);
    } catch (e) {}
    for (const a of stopped)
      try {
        if (a.playState === "paused") a.play();
      } catch (e) {}
    stopped = [];
    for (const s of svgs) s.unpauseAnimations();
    svgs = [];
    for (const m of media) {
      const p = m.play();
      if (p && p.catch) p.catch(() => {});
    }
    media = [];
    const list = [...held];
    held.clear();
    for (const [id, h] of list) {
      const run = (t) => {
        now.delete(id);
        due(id, h.kind, h.run, t);
      };
      now.set(id, h.kind === "raf" ? real.requestAnimationFrame.call(window, run) : real.setTimeout.call(window, run, 0));
    }
    tell(false);
  };
  addEventListener(
    "message",
    (e) => {
      const d = e.data;
      if (!d || typeof d !== "object") return;
      if (d.freym === "pause" && e.source === parent) {
        e.stopImmediatePropagation();
        if (Boolean(d.on) === paused) return;
        shot = Boolean(d.shot);
        (d.on ? pause : go)();
      } else if (d.freym === "paused?") {
        e.stopImmediatePropagation();
        if (paused && e.source) e.source.postMessage({ freym: "pause", on: true, shot }, "*");
      }
    },
    true,
  );
  if (parent !== top) parent.postMessage({ freym: "paused?" }, "*");
}
