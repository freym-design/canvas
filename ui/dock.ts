
/** The keyboard counts as up from this many px (a toolbar strip under 40 px does not). */
const KB_UP_PX = 40;
/** The phone's top line: 10 px + the 32 px pills + 8 px (as --top-line in styles.css). */
const TOP_LINE_PX = 50;

export function watchDock(): void {
  const root = document.documentElement;
  const phone = window.matchMedia("(max-width: 720px)");
  let observed: Element | null = null;
  let raf = 0;
  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => soon()) : null;
  const update = () => {
    raf = 0;
    const kb = parseFloat(getComputedStyle(root).getPropertyValue("--kb")) || 0;
    const up = phone.matches && kb > KB_UP_PX;
    root.classList.toggle("kb-up", up);
    // the docked box: an open comment box first (it takes the place), else the task field
    const dock = document.querySelector(".bd-thread") ?? document.querySelector(".bd-task:not(.bd-ag *)");
    if (dock !== observed) {
      if (observed) ro?.unobserve(observed);
      observed = dock;
      if (dock) ro?.observe(dock);
    }
    const h = dock ? Math.round(dock.getBoundingClientRect().height) : 0;
    root.style.setProperty("--field-h", `${h}px`);
    // visibility, not display: the column keeps its height, so the next check does not flip back
    const bar = document.querySelector<HTMLElement>(".bd-toolbar");
    const room = window.innerHeight - kb - h - 8 - TOP_LINE_PX - 8;
    root.classList.toggle("kb-no-tools", up && !!bar && bar.offsetHeight > room);
  };
  const soon = () => {
    if (!raf) raf = requestAnimationFrame(update);
  };
  window.visualViewport?.addEventListener("resize", soon);
  window.visualViewport?.addEventListener("scroll", soon);
  window.addEventListener("resize", soon);
  phone.addEventListener?.("change", soon);
  // a box that opens or closes (the comment box, the task field after a tool change)
  new MutationObserver(soon).observe(document.body, { childList: true, subtree: true });
  soon();
}
