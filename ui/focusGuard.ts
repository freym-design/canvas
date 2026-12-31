import { typingNow } from "./edit/frameEdit";

let allowedUntil = 0;
/** The canvas focuses a frame on purpose (a copy key pressed in a page): no guard for `ms`. */
export function allowFrameFocus(ms = 500): void {
  allowedUntil = performance.now() + ms;
}

const isField = (el: EventTarget | null): el is HTMLElement =>
  el instanceof HTMLElement && (el.matches("textarea, input:not([type=button]):not([type=checkbox]):not([type=radio])") || el.isContentEditable);

/** A field just lost the focus: its own check puts it back (the window's check waits for it). */
let fieldLeaving = false;
/** At most 20 times a second: a page that takes the focus again at once cannot make a loop with us. */
let takenBack = 0;
let takenSince = 0;
const mayTakeBack = () => {
  const t = performance.now();
  if (t - takenSince > 1000) {
    takenSince = t;
    takenBack = 0;
  }
  return ++takenBack <= 20;
};

export function watchFocusGuard(): void {
  window.addEventListener("blur", () =>
    setTimeout(() => {
      const now = document.activeElement;
      if (fieldLeaving || !(now instanceof HTMLIFrameElement)) return;
      if (performance.now() < allowedUntil || now.closest(".bd-node.active") || typingNow()) return;
      if (!mayTakeBack()) return;
      const layer = document.querySelector<HTMLElement>(".bd-draw.edit");
      if (layer) layer.focus({ preventScroll: true });
      else now.blur();
    }, 0),
  );
  document.addEventListener(
    "focusout",
    (e) => {
      const field = e.target;
      if (!isField(field)) return;
      const start = field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement ? [field.selectionStart, field.selectionEnd, field.scrollTop] : null;
      fieldLeaving = true;
      // the new active element is known only after the event
      setTimeout(() => {
        fieldLeaving = false;
        const now = document.activeElement;
        if (!(now instanceof HTMLIFrameElement) || !field.isConnected) return;
        if (performance.now() < allowedUntil) return;
        if (now.closest(".bd-node.active")) return; // a page the user opened and pressed
        if (document.querySelector(".bd-draw.edit")) return; // the Edit tool types in its pages on purpose
        field.focus({ preventScroll: true });
        if (start && (field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement)) {
          try {
            if (start[0] !== null && start[1] !== null) field.setSelectionRange(start[0], start[1]);
            field.scrollTop = start[2] ?? 0;
          } catch {
            /* an input type with no selection */
          }
        }
      }, 0);
    },
    true,
  );
}
