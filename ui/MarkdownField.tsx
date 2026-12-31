// A Markdown text that is read more than it is written: it shows its formatting, and a press on
// it, or Enter, opens the raw words in the same place, at the word that was pressed. Escape or a press outside shows the
// formatting again. The project rules (ui/SettingsModal.tsx) and the prompt of a folder or a page (ui/PagePanel.tsx) use it.
// Both texts lie in one cell that is as high as the higher one, so nothing under it moves (.bd-mdf, ui/styles.css).
import { useEffect, useLayoutEffect, useRef, type MouseEvent } from "react";
import { Markdown } from "./markdown";

const share = (el: HTMLElement) => el.scrollTop / Math.max(1, el.scrollHeight - el.clientHeight);

export function MarkdownField({
  value,
  onChange,
  editing,
  onEditing,
  onSubmit,
  label,
  placeholder,
  className,
  autoFocus,
}: {
  value: string;
  onChange: (value: string) => void;
  editing: boolean;
  onEditing: (on: boolean) => void;
  /** ⌘↵. Without it, ⌘↵ shows the formatting. */
  onSubmit?: () => void;
  label: string;
  placeholder: string;
  /** The look of the box, for both texts. */
  className: string;
  autoFocus?: boolean;
}) {
  const view = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const press = useRef<{ at: number; y: number } | null>(null);
  const selected = useRef(false);
  const empty = !value.trim();
  const raw = editing || empty; // an empty field is open from the start: its placeholder invites to write

  useEffect(() => {
    if (autoFocus) (empty ? field : view).current?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const was = useRef(editing);
  useLayoutEffect(() => {
    if (was.current === editing) return;
    was.current = editing;
    const f = field.current!;
    const v = view.current!;
    if (editing) {
      const p = press.current;
      press.current = null;
      if (document.activeElement === f) return; // an empty field that got the focus itself
      f.focus({ preventScroll: true });
      f.setSelectionRange(p?.at ?? 0, p?.at ?? 0);
      f.scrollTop = p ? lineTop(f, p.at) - (p.y - f.getBoundingClientRect().top) + 10 : share(v) * (f.scrollHeight - f.clientHeight);
      return;
    }
    v.scrollTop = share(f) * (v.scrollHeight - v.clientHeight);
    if (document.activeElement !== f) return;
    if (empty) f.blur();
    else v.focus({ preventScroll: true });
  }, [editing, empty]);

  // Before the listeners of the window around it: Escape closes the field first, the next one closes the window.
  useEffect(() => {
    if (!editing || empty) return;
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      onEditing(false);
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [editing, empty, onEditing]);

  // A press that makes a selection, or ends one, is not a press on the text.
  const selection = () => {
    const s = getSelection();
    return Boolean(s && !s.isCollapsed && view.current!.contains(s.anchorNode));
  };
  const open = (e?: MouseEvent) => {
    const at = e ? wordAt(view.current!, value, e.clientX, e.clientY) : null;
    press.current = at === null ? null : { at, y: e!.clientY };
    onEditing(true);
  };

  return (
    <div className={`bd-mdf${raw ? " raw" : ""}`}>
      <div
        ref={view}
        className={`${className} bd-md-read`}
        role="group"
        tabIndex={raw ? -1 : 0}
        aria-label={`${label}. Press Enter to edit.`}
        onMouseDown={() => (selected.current = selection())}
        onClick={(e) => {
          if (!(e.target as HTMLElement).closest("a") && !selected.current && !selection()) open(e);
        }}
        onKeyDown={(e) => {
          if (e.key !== "Enter" || e.target !== view.current) return;
          e.preventDefault();
          open();
        }}
      >
        <Markdown text={value} />
      </div>
      <textarea
        ref={field}
        className={className}
        aria-label={label}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onFocus={() => !editing && onEditing(true)}
        // Another window in front is not «left the field»: the page still says that the field is the active one.
        onBlur={() => document.activeElement !== field.current && onEditing(false)}
        onKeyDown={(e) => {
          if (e.key !== "Enter" || !(e.metaKey || e.ctrlKey) || e.nativeEvent.isComposing) return;
          e.preventDefault();
          if (onSubmit) onSubmit();
          else onEditing(false);
        }}
      />
    </div>
  );
}

/** The place in the raw text of the word at this point: the same piece of text, the same time that it comes. */
function wordAt(view: HTMLElement, raw: string, x: number, y: number): number | null {
  const doc = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null; // Safari
  };
  const spot = doc.caretPositionFromPoint?.(x, y);
  const range = spot ? null : doc.caretRangeFromPoint?.(x, y);
  const node = spot?.offsetNode ?? range?.startContainer;
  if (!(node instanceof Text) || !view.contains(node) || !node.data.trim()) return null;
  let nth = 0;
  for (const walk = document.createTreeWalker(view, NodeFilter.SHOW_TEXT); walk.nextNode() && walk.currentNode !== node; ) {
    nth += (walk.currentNode as Text).data.split(node.data).length - 1;
  }
  let from = -1;
  do from = raw.indexOf(node.data, from + 1);
  while (from >= 0 && nth-- > 0);
  return from < 0 ? null : from + (spot?.offset ?? range!.startOffset);
}

/** How far the line of this place is from the top of the raw text. */
function lineTop(field: HTMLTextAreaElement, at: number): number {
  const copy = document.createElement("div");
  const { font, padding } = getComputedStyle(field);
  Object.assign(copy.style, { position: "absolute", visibility: "hidden", boxSizing: "border-box", width: `${field.clientWidth}px`, font, padding, whiteSpace: "pre-wrap", overflowWrap: "anywhere" });
  const mark = document.createElement("span");
  mark.textContent = "\u200b";
  copy.append(field.value.slice(0, at), mark);
  field.parentElement!.append(copy);
  const top = mark.offsetTop;
  copy.remove();
  return top;
}
