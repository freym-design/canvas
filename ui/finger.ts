import { ScreenFinger } from "../src/gesture";

export const finger = new ScreenFinger();

/** The browser says which scroll events are momentum (Chrome): without it the end of a finger's line is not known. */
export const knowsLift = typeof WheelEvent !== "undefined" && "momentum" in WheelEvent.prototype;

// Before every other listener of the window (this module loads first, capture): the others ask `finger.on`.
if (typeof window !== "undefined" && navigator.userAgent.includes("Mac") && !(navigator.maxTouchPoints > 0)) {
  const opts = { capture: true, passive: true } as const;
  window.addEventListener(
    "pointermove",
    (e) => {
      if (e.pointerType === "mouse") finger.move(e.clientX, e.clientY, e.movementX, e.movementY, performance.now());
    },
    opts,
  );
  window.addEventListener(
    "wheel",
    (e) => {
      if (e.ctrlKey || e.deltaMode !== 0) return;
      finger.scroll(e.clientX, e.clientY, e.deltaX, e.deltaY, (e as WheelEvent & { momentum?: boolean }).momentum === true, performance.now());
    },
    opts,
  );
}
