// «Agent connected»: the plug goes into the agent, the drawn logo becomes the full
// mark and the two lamps start to blink. One time on each Mac, in the panel's «<agent> is connected» (ui/AgentSetup.tsx), at the
// place of the agent's mark. When: src/agent-trust.ts (firstConnection). The pictures are drawn by
// freym/design-experiments/agent-connect-motion/build/export.mjs, and the numbers here are the boxes that it writes.
//
// The CSS alone (ui/agent-setup.css, .ac-connects) is the last picture. The script plays the story on top of it with Web
// Animations, transform and opacity only, and takes each of them away at the end: the panel can stay open for hours.
import { useEffect, useRef, type CSSProperties, type ReactNode } from "react";
import cable from "./art/agent-connects/cable.png";
import collar from "./art/agent-connects/collar.png";
import dash from "./art/agent-connects/dash2.png";
import lampOne from "./art/agent-connects/lamp0.png";
import lampTwo from "./art/agent-connects/lamp2.png";
import loop from "./art/agent-connects/loop.png";
import outline from "./art/agent-connects/outline.png";
import plug from "./art/agent-connects/plug.png";
import prongs from "./art/agent-connects/prongs.png";
import server from "./art/agent-connects/server.png";
import shade from "./art/agent-connects/shade.png";
import sparks from "./art/agent-connects/sparks.png";

/** The user's speed: the story takes about one second. */
const SPEED = 2.75;
/** Each lamp blinks this many times, then both stay on. */
const BLINKS = 3;

// The plug: 32 steps of one unit, soft at both ends. The cable has one drawn frame for each step.
const STEPS = 32;
const REST = 600;
const TRAVEL = 1000;
const half = (test: (m: number) => boolean) => {
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 30; i++) {
    const m = (lo + hi) / 2;
    if (test(m)) lo = m;
    else hi = m;
  }
  return hi;
};
/** cubic-bezier(0.45, 0, 0.25, 1) */
const ease = (x: number) => {
  const at = (a: number, b: number, t: number) => 3 * a * t * (1 - t) ** 2 + 3 * b * t * t * (1 - t) + t ** 3;
  return at(0, 1, half((t) => at(0.45, 0.25, t) < x));
};
const when = (p: number) => half((m) => ease(m) < p) * TRAVEL;

// The story, in ms at speed 1.
const CONTACT = Math.round(REST + when(30.5 / STEPS)); // the plug is less than one step from the socket
const POWER = CONTACT + 160; // the shading starts at the cable
const MARK = POWER + 380; // the full mark comes over the shading
const WAKE = MARK + 340; // lamp one, then lamp two
const LAMP2 = WAKE + 340;
const BLINK = LAMP2 + 240;

function play(art: HTMLElement): Animation[] {
  const all: Animation[] = [];
  const part = (name: string) => art.querySelector<HTMLElement>(`[data-part="${name}"]`)!;
  const tell = (el: Element, frames: Keyframe[], timing: KeyframeAnimationOptions) => {
    const a = el.animate(frames, { fill: "both", ...timing });
    a.playbackRate = SPEED;
    all.push(a);
  };
  const steps = (el: Element, transform: (i: number) => string) =>
    tell(
      el,
      [
        ...Array.from({ length: STEPS + 1 }, (_, i) => ({ offset: i ? when((i - 0.5) / STEPS) / TRAVEL : 0, transform: transform(i), easing: "steps(1, end)" })),
        { offset: 1, transform: transform(STEPS) },
      ],
      { delay: REST, duration: TRAVEL },
    );
  /** Opacity through points: [ms, value], … */
  const fade = (el: Element, ...points: [number, number][]) => {
    const from = points[0][0];
    const duration = points[points.length - 1][0] - from;
    tell(el, points.map(([t, opacity]) => ({ offset: (t - from) / duration, opacity, easing: "ease-in-out" })), { delay: from, duration });
  };
  /** The lamp goes low in 340 ms, waits 140 ms and comes back in 380 ms; then it is on until the next blink. */
  const blink = (el: Element, delay: number, duration: number) =>
    tell(
      el,
      [
        { offset: 0, opacity: 1, easing: "ease-in-out" },
        { offset: 340 / duration, opacity: 0.12 },
        { offset: 480 / duration, opacity: 0.12, easing: "ease-in-out" },
        { offset: 860 / duration, opacity: 1 },
        { offset: 1, opacity: 1 },
      ],
      { delay, duration, iterations: BLINKS, fill: "backwards" },
    );

  steps(part("plug"), (i) => `translateX(${(i / 33) * 100}%)`);
  steps(part("prongs"), (i) => `translateX(${(i / 14) * 100}%)`);
  steps(part("film"), (i) => `translate(${(-(i % 3) / 3) * 100}%, ${(-Math.floor(i / 3) / 11) * 100}%)`);
  fade(part("sparks"), [REST, 1], [CONTACT - 160, 0.25], [CONTACT - 60, 0.25], [CONTACT + 40, 1], [CONTACT + 180, 1], [CONTACT + 480, 0]);

  // The edge of the shading leans like its pencil lines (28°) and goes from the cable to the left. The boxes move, the
  // pictures in them stand still.
  const go = { delay: POWER, duration: 520, easing: "cubic-bezier(0.4, 0, 0.3, 1)" };
  for (const [box, from, to] of [["come", 100, 0], ["leave", 0, -100]] as const) {
    tell(part(box), [from, to].map((x) => ({ transform: `translateX(${x}%) skewX(-28deg)` })), go);
    tell(part(box).firstElementChild!, [from, to].map((x) => ({ transform: `skewX(28deg) translateX(${-x}%)` })), go);
  }
  fade(part("shade"), [0, 1], [MARK + 300, 1], [MARK + 420, 0]);
  fade(part("loop"), [0, 1], [POWER + 519, 1], [POWER + 520, 0]);
  fade(part("mark"), [MARK, 0], [MARK + 300, 1]);
  fade(part("outline"), [0, 1], [MARK + 180, 1], [MARK + 420, 0]);

  fade(part("one"), [CONTACT + 40, 1], [CONTACT + 300, 0.15], [WAKE, 0.15], [WAKE + 240, 1]);
  fade(part("two"), [LAMP2, 0], [LAMP2 + 240, 1]);
  fade(part("dash"), [LAMP2, 1], [LAMP2 + 160, 0]);
  // Lamp two is 0.9 s after lamp one and a blink takes 0.86 s, so one lamp is always fully on.
  blink(part("one").firstElementChild!, BLINK, 2400);
  blink(part("two").firstElementChild!, BLINK + 900, 2400);
  return all;
}

/** The place of a part, in units of the drawing (360 × 142). */
const at = (x: number, y: number, w: number, h: number) => ({ "--x": x, "--y": y, "--w": w, "--h": h }) as CSSProperties;
const Pic = ({ part, src, box }: { part?: string; src: string; box: CSSProperties }) => <img data-part={part} src={src} alt="" draggable={false} style={box} />;
const Clip = ({ part, box, children }: { part?: string; box: CSSProperties; children: ReactNode }) => (
  <div className="ac-clip" data-part={part} style={box}>
    {children}
  </div>
);

/** `onGone`: the picture left the panel, so the next time the agent's own mark stands here. */
export function AgentConnects({ onGone }: { onGone: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const art = ref.current!;
    let story: Animation[] = [];
    let over = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const end = () => {
      over = true;
      story.forEach((a) => a.cancel());
      story = [];
      window.removeEventListener("pointerdown", end, true);
    };
    window.addEventListener("pointerdown", end, true); // a click skips it
    void Promise.all([...art.querySelectorAll("img")].map((i) => i.decode().catch(() => {}))).then(() => {
      if (!over) {
        story = play(art);
        void Promise.all(story.map((a) => a.finished)).then(end, () => {});
      }
      art.style.visibility = "visible";
    });
    return () => {
      end();
      onGone();
    };
  }, []);
  return (
    <div className="ac-connects" aria-hidden="true">
      <div className="ac-art" ref={ref}>
        <Pic part="outline" src={outline} box={at(15, 28, 86, 87)} />
        <Clip part="leave" box={at(-9, 30, 135, 84)}>
          <div style={at(0, 0, 135, 84)}>
            <Pic part="loop" src={loop} box={at(37, 14, 61, 56)} />
          </div>
        </Clip>
        <Clip part="come" box={at(-9, 30, 135, 84)}>
          <div style={at(0, 0, 135, 84)}>
            <Pic part="shade" src={shade} box={at(25, 0, 85, 84)} />
          </div>
        </Clip>
        <Pic src={collar} box={at(95, 67, 10, 17)} />
        <svg data-part="mark" viewBox="-413.16 -413.16 826.32 826.32" style={at(18, 31.5, 81, 81)}>
          <rect x="-413.16" y="-413.16" width="826.32" height="826.32" rx="180.76" />
          <path d="M0 -90.5L134.89 -90.5C215.36 -90.5 282.5 -141.32 282.5 -195.27C282.5 -233.9 248.09 -265.22 205.64 -265.22C146.34 -265.22 90.5 -204.12 90.5 -130.9L90.5 130.9C90.5 204.12 146.34 265.22 205.64 265.22C248.09 265.22 282.5 233.9 282.5 195.27C282.5 141.32 215.36 90.5 134.89 90.5L-134.89 90.5C-215.36 90.5 -282.5 141.32 -282.5 195.27C-282.5 233.9 -248.09 265.22 -205.64 265.22C-146.34 265.22 -90.5 204.12 -90.5 130.9L-90.5 -130.9C-90.5 -204.12 -146.34 -265.22 -205.64 -265.22C-248.09 -265.22 -282.5 -233.9 -282.5 -195.27C-282.5 -141.32 -215.36 -90.5 -134.89 -90.5Z" />
        </svg>
        <Clip box={at(103, 66, 117, 46)}>
          <Pic part="film" src={cable} box={at(0, 0, 351, 506)} />
        </Clip>
        <Pic src={server} box={at(239, 11, 103, 118)} />
        {/* The prongs go behind the mouth of the socket (x 246). */}
        <Clip box={at(200, 60, 46, 28)}>
          <Pic part="prongs" src={prongs} box={at(12, 6, 14, 14)} />
        </Clip>
        <Pic part="plug" src={plug} box={at(183, 60, 33, 28)} />
        <Pic part="sparks" src={sparks} box={at(225, 40, 25, 65)} />
        <Pic part="dash" src={dash} box={at(310, 83, 6, 5)} />
        <div data-part="one" style={at(308, 30, 11, 10)}>
          <img src={lampOne} alt="" draggable={false} />
        </div>
        <div data-part="two" style={at(308, 80, 11, 11)}>
          <img src={lampTwo} alt="" draggable={false} />
        </div>
      </div>
    </div>
  );
}
