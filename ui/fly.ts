import { ROLL_MS } from "./Roll";

const DROP_MS = 380;

/** The first element of the selectors that is on screen now. */
function find(selectors: string[]): Element | null {
  for (const s of selectors) {
    const el = document.querySelector(s);
    if (el && el.getBoundingClientRect().width > 0) return el;
  }
  return null;
}

/** The small bump of the pill that took the task. */
function bump(target: Element | null) {
  // The whole pill («◌ 1 working · ○ 2 waiting» is one pill), or the queue's «N tasks».
  const el = target?.closest(".bd-activity") ?? target;
  if (!el) return;
  el.classList.remove("bd-catch");
  // A reflow restarts the bump when two tasks land one after the other.
  void (el as HTMLElement).offsetWidth;
  el.classList.add("bd-catch");
  setTimeout(() => el.classList.remove("bd-catch"), 500);
}

/**
 * Drop `words` out of `from` (the field's text box, screen px); `onDropped` when they are gone (the
 * count may go up then); the first of `targets` on screen bumps when its count has rolled.
 */
export function flyTask(from: DOMRect, words: string, targets: string[], onDropped: () => void) {
  let dropped = false;
  const drop = (wait: number) => {
    if (dropped) return;
    dropped = true;
    onDropped();
    setTimeout(() => bump(find(targets)), wait);
  };
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    // The pill may appear only with this count: a frame later.
    drop(50);
    return;
  }
  const chip = document.createElement("div");
  chip.className = "bd-fly";
  chip.textContent = words.replace(/\s+/g, " ").trim() || "(the drawing)";
  chip.setAttribute("aria-hidden", "true");
  document.body.append(chip);
  const h = chip.offsetHeight;
  // Where the words were: the text's start in the field.
  const x0 = from.left + 10;
  const y0 = from.top + 10 - h / 2;
  const fall = chip.animate(
    [
      { transform: `translate(${x0}px, ${y0}px)` },
      { transform: `translate(${x0 + 6}px, ${y0 - 16}px) rotate(-3deg)`, offset: 0.3 },
      { transform: `translate(${x0 + 24}px, ${window.innerHeight + 30}px) rotate(14deg)` },
    ],
    { duration: DROP_MS, easing: "cubic-bezier(0.5, 0, 1, 0.6)", fill: "forwards" },
  );
  const end = () => {
    chip.remove();
    drop(ROLL_MS);
  };
  fall.onfinish = end;
  fall.oncancel = end;
  // A guard: the count never waits on an animation that does not end (a tab in the background).
  setTimeout(end, DROP_MS + 300);
}
