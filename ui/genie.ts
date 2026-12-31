
/** The whole motion (the way back is as long). */
export const GENIE_MS = 620;
/** A strip's height, px: thin enough for a smooth bend. */
const STRIP = 4;
/** The funnel's neck at the button: this share of the button's width. */
const NECK = 0.55;
/** The funnel forms in the first part of the time; the slide starts a little before it ends. */
const FORM_END = 0.4;
const SLIDE_START = 0.22;

const clamp = (v: number) => Math.max(0, Math.min(1, v));
const smooth = (t: number) => t * t * (3 - 2 * t);
const easeIn = (t: number) => t * t * t;
const easeInOut = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

/** A copy of the field for one strip: the same look, the same text, no events. */
function copyOf(el: HTMLElement, r: DOMRect): HTMLElement {
  const c = el.cloneNode(true) as HTMLElement;
  const from = el.querySelectorAll("textarea");
  c.querySelectorAll("textarea").forEach((t, i) => {
    t.value = from[i]?.value ?? "";
    t.scrollTop = from[i]?.scrollTop ?? 0;
  });
  c.removeAttribute("id");
  c.setAttribute("aria-hidden", "true");
  Object.assign(c.style, {
    position: "fixed",
    left: `${r.left}px`,
    top: `${r.top}px`,
    right: "auto",
    bottom: "auto",
    width: `${r.width}px`,
    height: `${r.height}px`,
    maxWidth: "none",
    maxHeight: "none",
    margin: "0",
    transform: "none",
    transformOrigin: "0 0",
    pointerEvents: "none",
    willChange: "transform",
    boxShadow: "none",
  });
  return c;
}

/**
 * Runs the genie on `el` into (`"in"`) or out of (`"out"`) the `target` box (the button, above the
 * field). Resolves when it ends. `el` must be laid out where it rests; it is hidden while the strips
 * run and shown again at the end of "out" (after "in" the caller removes it).
 */
export function genie(el: HTMLElement, target: DOMRect, dir: "in" | "out"): Promise<void> {
  const r = el.getBoundingClientRect();
  const tx = target.left + target.width / 2;
  const ty = target.top + target.height / 2;
  const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  // The strips need the button above the field (it is: the toolbar is on top, or on a phone's left
  // side above the docked field); anything else, and no motion, fades.
  if (still || ty >= r.top || r.height < 8 || typeof requestAnimationFrame !== "function") {
    const fade = el.animate?.([{ opacity: 1 }, { opacity: 0 }], { duration: 160, easing: "ease", direction: dir === "in" ? "normal" : "reverse", fill: "both" });
    return (fade?.finished ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => {
        if (dir === "out") fade?.cancel();
      });
  }

  const W = r.width;
  const H = r.height;
  const neck = Math.max(6, target.width * NECK) / 2;
  const n = Math.ceil(H / STRIP);
  const layer = document.createElement("div");
  layer.setAttribute("aria-hidden", "true");
  Object.assign(layer.style, { position: "fixed", inset: "0", pointerEvents: "none", zIndex: "40" });
  // the panel's own soft shadow under the strips would be cut into bands: one shadow for the whole
  // shape is not possible, so the strips go without (as the Mac's genie drops the window's shadow)
  const strips: HTMLElement[] = [];
  for (let i = 0; i < n; i++) {
    const c = copyOf(el, r);
    const top = i * STRIP;
    // 0.6 px over the next strip: no hairline gaps between them at fractional scales
    c.style.clipPath = `inset(${top}px 0 ${Math.max(0, H - top - STRIP - 0.6)}px 0)`;
    layer.appendChild(c);
    strips.push(c);
  }
  document.body.appendChild(layer);
  el.style.visibility = "hidden";

  // The funnel's edges at a screen height y, for a formed share p (0 = no funnel, 1 = formed).
  // Its narrow end is at the button; it widens to the field's width by `reach` under the field's top.
  const slideDist = r.bottom - ty;
  const edges = (y: number, p: number): [number, number] => {
    const reach = r.top + H * 0.55 * p;
    // the bend sits in a band just above the field (a long way to the button = a long thin neck,
    // as the Mac's window going into a far Dock icon), not spread over the whole way
    const band = Math.min(reach - ty, Math.max(H * 1.8, 180));
    const u = clamp((y - (reach - band)) / Math.max(1, band));
    const k = p * (1 - smooth(u)); // 1 = at the neck, 0 = the field's own width
    const left = r.left + (tx - neck - r.left) * k;
    const right = r.right + (tx + neck - r.right) * k;
    return [left, right];
  };

  const frame = (t: number) => {
    const p = easeInOut(clamp(t / FORM_END));
    const q = easeIn(clamp((t - SLIDE_START) / (1 - SLIDE_START)));
    const lift = q * slideDist;
    for (let i = 0; i < n; i++) {
      const y0 = r.top + i * STRIP;
      const y = y0 - lift; // the strip's top now
      const s = strips[i];
      if (y + STRIP < ty) {
        s.style.visibility = "hidden"; // gone into the button
        continue;
      }
      s.style.visibility = "";
      const [a, b] = edges(y + STRIP / 2, p);
      const sx = Math.max(0.001, (b - a) / W);
      // the strip's band sits at (r.top + i·STRIP) in the copy: move it to y, squeeze it to [a, b]
      s.style.transform = `translate(${(a - r.left).toFixed(2)}px, ${(y - y0).toFixed(2)}px) scaleX(${sx.toFixed(4)})`;
      // the last few px before the button: it fades as it goes in
      s.style.opacity = String(clamp((y - ty) / 24));
    }
  };

  return new Promise<void>((done) => {
    const start = performance.now();
    const tick = () => {
      const t = clamp((performance.now() - start) / GENIE_MS);
      frame(dir === "in" ? t : 1 - t);
      if (t < 1) return void requestAnimationFrame(tick);
      layer.remove();
      if (dir === "out") el.style.visibility = "";
      done();
    };
    frame(dir === "in" ? 0 : 1);
    requestAnimationFrame(tick);
  });
}
