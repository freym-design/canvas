// Where the board puts a node when no x/y is given (free flow, no regions):
//   - a title starts a new group: a new row under everything on the page;
//   - the node after a title goes under it (2 gaps: the node label floats above the node);
//   - any other node goes next to the last one while the row stays within MAX_ROW_W, then a new
//     row under everything;
//   - a node made FROM another node (a video from a key image) goes in a row under that node,
//     at the first free place from its left edge (slotNear).
//   - a node's caption sits under it (CAPTION_ZONE), a placeholder's words too (PH_ZONE): the next row
//     starts under them (footOf).
//   - a round inside a card: `--under <id>` starts a new row right under the row
//     of that node, and what lies under it moves down (a Push). The adds after it go on from there:
//     a slot that only the part under the row blocks pushes that part down instead of going to the
//     end of the page.
export type Box = { x: number; y: number; w: number; h: number };
export type Placed = Box & { kind?: string; style?: string; caption?: string; state?: string; src?: string };

export const GAP = 80;
export const MAX_ROW_W = 6000;

/** Lines of a row: items in order, a new line when the next one would pass MAX_ROW_W. */
export function wrapLines<T extends { w: number }>(items: T[]): T[][] {
  const lines: T[][] = [];
  let width = 0;
  for (const it of items) {
    const cur = lines[lines.length - 1];
    if (cur && width + GAP + it.w <= MAX_ROW_W) {
      cur.push(it);
      width += GAP + it.w;
    } else {
      lines.push([it]);
      width = it.w;
    }
  }
  return lines;
}

/** How wide the line of `n` is (the nodes at its y, titles aside), left edge to right edge. */
export function lineWidth(onPage: Placed[], n: Placed): number {
  const line = onPage.filter((m) => m.y === n.y && !isTitle(m));
  return Math.max(...line.map((m) => m.x + m.w)) - Math.min(...line.map((m) => m.x));
}
/** The space a caption takes under its node: 14 px, then at most 3 lines of 22 px × 1.4 (ui/styles.css). */
export const CAPTION_ZONE = 110;
export const PH_ZONE = CAPTION_ZONE;
/** A result that is not there yet or did not come: the canvas draws the dot box and its words under it. */
const isPlaceholder = (n: { state?: string; src?: string; kind?: string }) => !n.kind && !n.src && (n.state === "pending" || n.state === "failed");
/** The space under a node that its words take: a caption, a placeholder's words, or both. */
export const footOf = (n: { caption?: string; state?: string; src?: string; kind?: string }) =>
  (n.caption ? CAPTION_ZONE : 0) + (isPlaceholder(n) ? PH_ZONE : 0);
const foot = footOf;
/** A node with the words under it. */
const body = (n: Placed): Box => ({ x: n.x, y: n.y, w: n.w, h: n.h + foot(n) });

const overlaps = (a: Box, n: Placed) => {
  const b = body(n);
  return a.x < b.x + b.w + GAP && b.x < a.x + a.w + GAP && a.y < b.y + b.h + GAP && b.y < a.y + a.h + GAP;
};
const isTitle = (b: Placed) => b.kind === "text" && b.style !== "note";
const bottomOf = (n: Placed) => n.y + n.h + foot(n);

/**
 * Room for a new row inside a page: the nodes `moves` (indexes into the onPage list given) go down
 * `dy` px. `at` = the bottom of the row the new one goes under: a comment on the empty canvas lower
 * than that moves with them.
 */
export type Push = { dy: number; at: number; moves: number[] };
export type Slot = { x: number; y: number; push?: Push };

/** A row: `ref` and the nodes beside it (their height overlaps its own, captions included). */
function rowOf(onPage: Placed[], ref: Placed): Placed[] {
  return onPage.filter((n) => n === ref || (n.y < bottomOf(ref) && bottomOf(n) > ref.y));
}

/** What lies under a row: the nodes that are not in it and start lower than its top. */
function under(onPage: Placed[], row: Placed[]): Placed[] {
  const top = Math.min(...row.map((n) => n.y));
  return onPage.filter((n) => !row.includes(n) && n.y > top);
}

/**
 * The push that makes room under `row` for a slot that ends at `slotBottom`: what lies under the row
 * goes down so the gap under the row (the new one) stays as it was, at least GAP. None = no room needed.
 */
function pushFor(onPage: Placed[], below: Placed[], row: Placed[], slotBottom: number): Push | undefined {
  if (!below.length) return undefined;
  const at = Math.max(...row.map(bottomOf));
  const from = Math.min(...below.map((n) => n.y));
  const dy = Math.ceil(Math.max(at, slotBottom) + Math.max(from - at, GAP) - from);
  return dy > 0 ? { dy, at, moves: below.map((n) => onPage.indexOf(n)) } : undefined;
}

/**
 * onPage: the nodes of the page in creation order. title: the new node is a title.
 * push: the slot may make room in the middle of the page (see Push) instead of going to its end:
 * only when the last node has more of the page under its row (a round inside a card).
 */
/** A page: an HTML file, a web address that is not a picture or a video, or a placeholder (it becomes a page). */
export function isPageLike(n: Placed | undefined): boolean {
  if (!n || (n.kind !== undefined && n.kind !== "html")) return false;
  if (n.state !== undefined) return true;
  const src = n.src ?? "";
  return /\.html?$/i.test(src) || (/^https?:\/\//i.test(src) && !/\.(png|jpe?g|gif|webp|avif|svg|mp4|mov|webm|m4v)(\?|#|$)/i.test(src));
}

/**
 * The page a new node with no size of its own takes its size from: `--under` (`near` of the store's add) → that node; else the page the next
 * free place follows in its row (nextSlot's row). None = the default size.
 */
export function sizeSource(onPage: Placed[], ref?: Placed): Placed | undefined {
  if (ref) return isPageLike(ref) ? ref : undefined;
  if (!onPage.length) return undefined;
  let last = onPage[onPage.length - 1];
  if (isTitle(last)) {
    const taken = onPage.filter((n) => n.y === last.y + last.h + GAP * 2 && !isTitle(n));
    if (!taken.length) return undefined;
    last = taken.reduce((a, b) => (b.x > a.x ? b : a));
  }
  const line = onPage.filter((n) => n.y === last.y && isPageLike(n));
  return line.length ? line.reduce((a, b) => (b.x > a.x ? b : a)) : undefined;
}

export function nextSlot(onPage: Placed[], w: number, h: number, title = false, push = false): Slot {
  if (onPage.length === 0) return { x: 0, y: 0 };
  const left = Math.min(...onPage.map((n) => n.x));
  const bottom = Math.max(...onPage.map(bottomOf));
  if (title) return { x: left, y: bottom + GAP * 2 };
  let last = onPage[onPage.length - 1];
  if (isTitle(last)) {
    // A title whose row is there already (`freym move` put nodes under it): go on from that row,
    // never between the title and its row.
    const taken = onPage.filter((n) => n.y === last.y + last.h + GAP * 2 && !isTitle(n));
    if (taken.length) last = taken.reduce((a, b) => (b.x > a.x ? b : a));
  }
  const row = rowOf(onPage, last);
  const below = push ? under(onPage, row) : [];
  // A slot that is free, or that only the part under the last node's row blocks (it moves down).
  const fit = (slot: Box): Slot | null => {
    const blockers = onPage.filter((n) => overlaps(slot, n));
    if (!blockers.length) return { x: slot.x, y: slot.y };
    if (below.length && blockers.every((n) => below.includes(n))) {
      return { x: slot.x, y: slot.y, push: pushFor(onPage, below, row, slot.y + slot.h) };
    }
    return null;
  };
  let slot: Slot | null = null;
  if (isTitle(last)) slot = fit({ x: last.x, y: last.y + last.h + GAP * 2, w, h });
  else {
    const line = onPage.filter((n) => n.y === last.y && !isTitle(n));
    const right = Math.max(...line.map((n) => n.x + n.w)) + GAP;
    if (right + w - Math.min(...line.map((n) => n.x)) <= MAX_ROW_W) slot = fit({ x: right, y: last.y, w, h });
    // The row is full and the page goes on under it: a new line right under it.
    else if (below.length) slot = fit({ x: Math.min(...line.map((n) => n.x)), y: Math.max(...row.map(bottomOf)) + GAP, w, h });
  }
  return slot ?? { x: left, y: bottom + GAP };
}

/**
 * `--under <id>` (an add) and `freym move … --under <id>`: a new row right under the row of `ref`,
 * from that row's left edge; what lies under the row moves down to make room. h = the height of the new row
 * (a caption included). title: the new row is a title (it needs two gaps under nodes, as nextSlot).
 */
export function slotUnder(onPage: Placed[], ref: Placed, h: number, title = false): Slot {
  const row = rowOf(onPage, ref);
  const gap = title || row.every(isTitle) ? GAP * 2 : GAP;
  const x = Math.min(...row.map((n) => n.x));
  const y = Math.max(...row.map(bottomOf)) + gap;
  return { x, y, push: pushFor(onPage, under(onPage, row), row, y + h) };
}

/** A result made from `parent` (a video from a key image): a row under the parent, at the first
 *  free place from the parent's left edge. Always under, never to the right, so the place does not
 *  depend on which node of a row was picked. null = no free place in 8 tries (use nextSlot). */
export function slotNear(onPage: Placed[], parent: Placed, w: number, h: number): { x: number; y: number } | null {
  const y = parent.y + parent.h + foot(parent) + GAP * 2; // two gaps: the node label floats above the node
  for (let k = 0; k < 8; k++) {
    const slot = { x: parent.x + k * (w + GAP), y, w, h };
    if (!onPage.some((n) => overlaps(slot, n))) return { x: slot.x, y };
  }
  return null;
}

/** A page at another width: beside `parent`, at its top, past the
 *  nodes to its right, so the widths of one page sit in one row. null = no free place in 8 tries. */
export function slotBeside(onPage: Placed[], parent: Placed, w: number, h: number): { x: number; y: number } | null {
  let x = parent.x + parent.w + GAP;
  for (let k = 0; k < 8; k++) {
    const block = onPage.filter((n) => overlaps({ x, y: parent.y, w, h }, n));
    if (!block.length) return { x, y: parent.y };
    x = Math.max(...block.map((n) => n.x + n.w)) + GAP;
  }
  return null;
}

/** True when a box touches no node of the page (their captions and a gap included). */
export const isFree = (onPage: Placed[], box: Box) => !onPage.some((n) => overlaps(box, n));

/** The space a node's label takes above it (the label floats over the node's top edge). */
export const LABEL_ZONE = 64;
type Laid = Box & { id: string; page: string; kind?: string; title?: string; caption?: string; state?: string; src?: string };
const zone = (n: Laid): Box => (n.kind === "text" ? n : { x: n.x, y: n.y - LABEL_ZONE, w: n.w, h: n.h + LABEL_ZONE + foot(n) });
const hit = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/**
 * The nodes on the same page that a node covers or touches, labels included.
 */
export function clashes<T extends Laid>(all: T[], n: T): T[] {
  return all.filter((m) => m.id !== n.id && m.page === n.page && hit(zone(n), zone(m)));
}
