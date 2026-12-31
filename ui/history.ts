// ⌘Z / ⌘⇧Z on the canvas. What this tab did to
// nodes: a move, a resize, a delete, an add (a title, a note, a sketch, a picture, a paste) and a
// text's words or size. Per page: an undo never changes a page you do not see. A step that
// someone else (an agent, the CLI, another tab) changed since is dropped, never overwritten.
// A delete comes back through the board's trash (op "restore"): the same node, the same id.
import { editStep, type BoardNode, type CanvasOp, type OpResult, type TextSize } from "./api";

/** A node's place (optionally its page for cross-page moves), and its size for a resize. */
export type Box = { x: number; y: number; w?: number; h?: number; page?: string };
type Words = { text?: string; size?: TextSize; title?: string };
export type Step =
  | { kind: "move"; page: string; items: { id: string; from: Box; to: Box }[] }
  | { kind: "add"; page: string; ids: string[] }
  | { kind: "remove"; page: string; ids: string[] }
  | { kind: "text"; page: string; id: string; from: Words; to: Words }
  /** «Make default» on a settings node: one write to the file of each of its pages, undone by the files' own steps (src/handedit.ts). */
  | { kind: "file"; page: string; nodes: string[] };
export type Dir = "undo" | "redo";

const KEEP = 100;

export class History {
  private done: Step[] = [];
  private undone: Step[] = [];
  /** `changed`: after each change of the lists (the ↶ button shows only while a step is there). */
  constructor(private changed: () => void = () => {}) {}
  /** A new action: it ends the redo steps of its page. */
  push(s: Step) {
    this.done.push(s);
    if (this.done.length > KEEP) this.done.shift();
    this.undone = this.undone.filter((u) => u.page !== s.page);
    this.changed();
  }
  /** The newest step of `page` to undo (or redo), taken off its list. */
  take(dir: Dir, page: string): Step | undefined {
    const list = dir === "undo" ? this.done : this.undone;
    for (let i = list.length - 1; i >= 0; i--)
      if (list[i].page === page) {
        const s = list.splice(i, 1)[0];
        this.changed();
        return s;
      }
    return undefined;
  }
  /** A step that was undone can be redone, and the other way round. */
  put(dir: Dir, s: Step) {
    (dir === "undo" ? this.undone : this.done).push(s);
    this.changed();
  }
  /** A step that got no answer goes back to the list it came from: the next ⌘Z tries it again. */
  back(dir: Dir, s: Step) {
    this.put(dir === "undo" ? "redo" : "undo", s);
  }
  /** `page` has a step to undo (or redo). */
  has(dir: Dir, page: string): boolean {
    return (dir === "undo" ? this.done : this.undone).some((s) => s.page === page);
  }
  /** A step undone another way (a phone's «Deleted · Undo»): it moves to the redo list. */
  undoneElsewhere(s: Step) {
    const i = this.done.indexOf(s);
    if (i < 0) return;
    this.done.splice(i, 1);
    this.put("undo", s);
  }
}

// A note's height follows its words (the canvas measures it), so a resize compares x, y and w only.
const at = (n: BoardNode, b: Box) => n.x === b.x && n.y === b.y && (b.w === undefined || n.w === b.w) && (b.page === undefined || n.page === b.page);
// A title with no size is M (ui/TextNode.tsx).
const says = (n: BoardNode, w: Words) => (w.text === undefined || n.text === w.text) && (w.size === undefined || (n.size ?? "m") === w.size) && (w.title === undefined || n.title === w.title);

/** `step`: what was done (it goes to the other list). `keep`: what got no answer (it stays on its list). */
export type Ran = { step?: Step; keep?: Step; error?: string; select: string[] };

/**
 * Undo or redo one step. `node` reads the board as this tab knows it: it may not show this
 * tab's own last write yet, so a node that is at either end of the step is still this step's.
 */
export async function runStep(s: Step, dir: Dir, send: (op: CanvasOp) => Promise<OpResult>, node: (id: string) => BoardNode | undefined): Promise<Ran> {
  const back = dir === "undo";
  if (s.kind === "move" || s.kind === "text") {
    const items = s.kind === "move" ? s.items : [{ id: s.id, from: s.from, to: s.to }];
    for (const it of items) {
      const n = node(it.id);
      if (!n) return { error: "it was removed since", select: [] };
      const fits = s.kind === "move" ? at(n, it.from as Box) || at(n, it.to as Box) : says(n, it.from as Words) || says(n, it.to as Words);
      if (!fits) return { error: "it was changed since", select: [] };
    }
    const results = await Promise.all(
      items.map((it) => {
        const v = back ? it.from : it.to;
        return send({ op: "set", id: it.id, ...v } as CanvasOp);
      }),
    );
    const failed = results.find((r) => !r.ok);
    const select = items.map((it) => it.id);
    // No answer for one: the whole step stays (a node that did move is at this end of it already).
    if (results.some((r) => r.lost)) return { keep: s, error: failed?.error, select };
    // Refused for some of the nodes: the others moved, so the step goes on with them.
    if (failed && s.kind === "move") {
      const moved = s.items.filter((_, i) => results[i].ok);
      return { step: moved.length ? { ...s, items: moved } : undefined, error: failed.error, select };
    }
    return { step: failed ? undefined : s, error: failed?.error, select };
  }
  if (s.kind === "file") {
    const done: string[] = [];
    let error: string | undefined;
    for (const [i, node] of s.nodes.entries()) {
      const r = await editStep(node, dir, "settings");
      if (r.ok) done.push(node);
      else if (r.status === 0) return { step: done.length ? { ...s, nodes: done } : undefined, keep: { ...s, nodes: s.nodes.slice(i) }, error: "the board server did not answer", select: [] };
      else error ??= r.error;
    }
    return { step: done.length ? { ...s, nodes: done } : undefined, error, select: [] };
  }
  // add: undo removes, redo brings back; remove: the other way round. One at a time: removed in
  // the step's order and brought back in the reverse order, each node gets its old place in the
  // list again (the list order is which node is drawn on top).
  const bring = (s.kind === "remove") === back;
  const order = bring ? [...s.ids].reverse() : s.ids;
  const ok = new Set<string>();
  let error: string | undefined;
  let left: string[] = [];
  for (const [i, id] of order.entries()) {
    const r = await send(bring ? { op: "restore", id } : { op: "rm", id });
    if (r.ok) ok.add(id);
    else error ??= r.error;
    if (!r.lost) continue;
    // No answer: this one and the rest wait on their list, in their order (never the next one first).
    left = order.slice(i);
    break;
  }
  const ids = s.ids.filter((id) => ok.has(id));
  const keep = s.ids.filter((id) => left.includes(id));
  return { step: ids.length ? { ...s, ids } : undefined, keep: keep.length ? { ...s, ids: keep } : undefined, error, select: bring ? ids : [] };
}
