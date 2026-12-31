// The agent's sidebar takes a part of the window at the right (ui/AgentPanel.tsx): the canvas, its toolbar, pills and
// field stand in what is left. Code that asks for the canvas's width asks here, not `window.innerWidth`.
export const SIDE_MIN = 340;
export const SIDE_DEFAULT = 420;
/** The window must have room for a canvas beside it. */
export const SIDE_WINDOW = 1000;

let width = 0;

/** 0: closed. */
export function setSide(px: number) {
  const changed = px !== width;
  width = px;
  if (px > 0) document.documentElement.style.setProperty("--side", `${px}px`);
  else document.documentElement.style.removeProperty("--side");
  document.documentElement.classList.toggle("agent-open", px > 0);
  // What stands by the window's size (a pinned panel, a followed view) takes its place again.
  if (changed) window.dispatchEvent(new Event("resize"));
}
export const canvasW = () => window.innerWidth - width;
export const clampSide = (px: number) => Math.round(Math.max(SIDE_MIN, Math.min(px, Math.max(SIDE_MIN, Math.min(760, window.innerWidth - 620)))));

const KEY = "board:side-w";
export function sideWidth(): number {
  try {
    return clampSide(Number(localStorage.getItem(KEY)) || SIDE_DEFAULT);
  } catch {
    return clampSide(SIDE_DEFAULT);
  }
}
export function keepSideWidth(px: number) {
  try {
    localStorage.setItem(KEY, String(px));
  } catch {
    /* a private window: for this visit only */
  }
}
