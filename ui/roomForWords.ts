import { useLayoutEffect, useState, type RefObject } from "react";

/** The free space to keep between the toolbar and the pill. */
const AIR = 16;
/** A phone: the page's button keeps this much of the top line (its name and the arrow). */
const PAGE_BUTTON = 110;
const phone = () => window.matchMedia("(max-width: 720px)").matches;
let ink: CanvasRenderingContext2D | null | undefined;
const widthOf = (word: string, font: string) => {
  ink ??= document.createElement("canvas").getContext("2d");
  if (!ink) return word.length * 7;
  ink.font = font;
  return ink.measureText(word).width;
};

/** `words` in the order that they stay (the first = the last one to go) → how many of them fit in `room` px. */
export function fitWords(bare: number, words: number[], room: number): number {
  let w = bare;
  for (let i = 0; i < words.length; i++) if ((w += words[i]) > room) return i;
  return words.length;
}

/** The marks that show their word. `order`: [key, word], the most important first. A phone shows none (its line is the page's name). */
export function useWords(pill: RefObject<HTMLElement | null>, order: [string, string][]): Set<string> {
  const [n, setN] = useState(0);
  const key = order.map((o) => o.join(":")).join("|");
  useLayoutEffect(() => {
    const el = pill.current;
    const corner = el?.closest<HTMLElement>(".bd-corner");
    const area = corner?.parentElement;
    if (!el || !corner || !area) return;
    const measure = () => {
      // Who is on this page stands beside the pill.
      const beside = [...corner.children].reduce((w, k) => (k.contains(el) ? w : w + (k as HTMLElement).offsetWidth + 8), 0);
      if (phone()) {
        corner.classList.toggle("under", el.offsetWidth + beside > area.clientWidth - 26 - PAGE_BUTTON);
        return setN(0);
      }
      const bar = document.querySelector(".bd-toolbar")?.getBoundingClientRect();
      const box = area.getBoundingClientRect();
      const right = corner.getBoundingClientRect().right;
      const style = getComputedStyle(el);
      const font = `500 ${style.fontSize} ${style.fontFamily}`;
      const shown = [...el.querySelectorAll<HTMLElement>(".bd-act-word")].reduce((w, k) => w + k.offsetWidth + GAP, 0);
      const bare = el.offsetWidth - shown;
      const words = order.map(([, w]) => widthOf(w, font) + GAP);
      const above = right - (bar && bar.width ? bar.right + AIR : box.left + box.width / 2) - beside;
      const under = bare > above;
      corner.classList.toggle("under", under);
      // Under the toolbar the list of pages is at the left.
      const left = area.querySelector(".bd-left")?.getBoundingClientRect();
      setN(fitWords(bare, words, under ? right - Math.max(box.left, left?.width ? left.right : 0) - AIR - beside : above));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(area);
    ro.observe(corner);
    ro.observe(el);
    const bar = document.querySelector(".bd-toolbar");
    if (bar) ro.observe(bar);
    // The web font comes later than the first paint, and it is wider or narrower.
    void document.fonts?.ready.then(measure);
    return () => {
      ro.disconnect();
      corner.classList.remove("under");
    };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return new Set(order.slice(0, n).map(([k]) => k));
}
/** Between a number and its word (styles.css: the mark's gap 6, less the word's margin 2). */
const GAP = 4;
