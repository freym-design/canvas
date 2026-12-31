// The words of an inline editor on a node: a title or a note (ui/TextNode.tsx), a node's name
// (ui/NodeTitle.tsx). words were lost with no message in three ways, so
// - an editor that leaves the page while it is open (a pan: React Flow unmounts a node out of view, and
//   a removed field gives no blur) saves its words;
// - it saves only when the person changed the words it OPENED with: an editor that is only open never
//   puts the old words back over the agent's new ones;
// - words that the board did not take come back in their editor, at once or when their node is on screen
//   again. That editor does not take the focus: the person may write in another place by now, and two
//   editors that take the focus from each other would save and open for ever.
import { useEffect, useRef, useState } from "react";

type Draft = { opened: string; text: string };
/** By editor key: words that wait for their node to be on screen again, and the editors on screen now. */
const waiting = new Map<string, Draft>();
const mounted = new Map<string, (d: Draft) => void>();

/**
 * `clean`: the words as they are saved ("" = never saved). `save`: false = the board did not take them.
 * `closed`: after each end of an edit.
 */
export function useDraft(key: string | null, clean: (s: string) => string, save: (words: string) => Promise<boolean> | void, closed?: () => void) {
  const [draft, setDraft] = useState<Draft | null>(null);
  /** The words came back after a failed save: the field does not take the focus. */
  const [back, setBack] = useState(false);
  const now = useRef<Draft | null>(null);
  const set = (d: Draft | null, returned = false) => {
    now.current = d;
    setDraft(d);
    setBack(returned);
  };
  /** Ends the edit, once: Enter, then the blur of the field that goes away, is one save. */
  const close = (keep: boolean) => {
    const d = now.current;
    if (!d) return;
    set(null);
    closed?.();
    const words = clean(d.text);
    if (!keep || !words || words === clean(d.opened)) return;
    void Promise.resolve(save(words)).then((ok) => {
      if (ok !== false || key === null) return;
      const open = mounted.get(key);
      if (open) open(d);
      else waiting.set(key, d);
    });
  };
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => () => latest.current(true), []);
  useEffect(() => {
    if (key === null) return;
    const open = (d: Draft) => {
      // Open again with new words in it: those stay.
      if (now.current && now.current.text !== now.current.opened) return;
      set(d, true);
    };
    mounted.set(key, open);
    const d = waiting.get(key);
    if (d) {
      waiting.delete(key);
      open(d);
    }
    return () => {
      if (mounted.get(key) === open) mounted.delete(key);
    };
  }, [key]);
  return {
    editing: draft !== null,
    text: draft?.text ?? "",
    back,
    /** Opens the editor; one that is open already keeps its words. */
    open: (text: string) => now.current || set({ opened: text, text }),
    type: (text: string) => {
      if (!now.current) return;
      now.current = { ...now.current, text };
      setDraft(now.current);
    },
    close,
  };
}
