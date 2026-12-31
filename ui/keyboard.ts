// The phone keyboard. iOS Safari keeps the page's size when the
// keyboard opens and only the visible part (the visual viewport) shrinks, and it may pan that part
// down to show the field; so a box fixed to the bottom of the page stays under the keyboard. This
// keeps two CSS values up to date for the comment box (ui/styles.css, position: fixed on a phone):
//   --kb   the height the keyboard (or anything) covers at the bottom of the layout viewport
//          (src/gesture.ts keyboardInset: innerHeight − visible height − pan)
//   --vvh  the height of the part that is still visible
// The box sits 8 px over the keyboard's top edge whether iOS pans the page or not. When the keyboard
// closes, a page that iOS left scrolled goes back to the top (the canvas is never a scrolled page).
// Android Chrome resizes the page itself (index.html: interactive-widget=resizes-content): --kb is 0.
import { keyboardInset } from "../src/gesture";
import { useEffect, useState } from "react";

/** Touch screens keep the composer docked in landscape too. */
const COMMENT_DOCK = "(max-width: 720px), (pointer: coarse)";
export function useDockedComment(): boolean {
  const [docked, setDocked] = useState(() => window.matchMedia(COMMENT_DOCK).matches);
  useEffect(() => {
    const query = window.matchMedia(COMMENT_DOCK);
    const update = () => setDocked(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return docked;
}

export function watchKeyboard() {
  const vv = window.visualViewport;
  const root = document.documentElement.style;
  let open = false;
  const update = () => {
    const kb = vv ? keyboardInset(window.innerHeight, vv) : 0;
    root.setProperty("--kb", `${kb}px`);
    root.setProperty("--vvh", `${Math.round(vv?.height ?? window.innerHeight)}px`);
    const was = open;
    open = kb > 0 || (vv?.offsetTop ?? 0) > 0;
    if (was && !open && (window.scrollX || window.scrollY)) window.scrollTo(0, 0);
  };
  vv?.addEventListener("resize", update);
  vv?.addEventListener("scroll", update);
  // Android may resize the layout viewport separately; rotation changes it too.
  window.addEventListener("resize", update);
  update();
  return () => {
    vv?.removeEventListener("resize", update);
    vv?.removeEventListener("scroll", update);
    window.removeEventListener("resize", update);
  };
}
