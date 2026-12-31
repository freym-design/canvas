import { footOf, GAP, LABEL_ZONE, type Box, type Placed } from "./layout.js";

export type LayoutNode = Placed & { id: string; size?: string };
type Point = Pick<Box, "x" | "y">;
export type Placement = Point & { id: string; from: Box };
export type CompactLayout = {
  before: Box;
  after: Box;
  placements: Placement[];
};

type Block = { w: number; h: number; nodes: Placement[] };
type Row = { nodes: LayoutNode[]; top: number; bottom: number; heading?: LayoutNode };

// Leave a wider gutter between groups while preserving the original spacing inside each row.
const COLUMN_GAP = GAP * 16;
const TOPIC_GAP = GAP * 4;
const TARGET_RATIO = 1.4;
const COLUMN_TRIALS = 64;
const title = (node: LayoutNode) => node.kind === "text" && node.style !== "note";
const topic = (node: LayoutNode) => node.size === "l" || node.size === "xl";

function visualBox(node: LayoutNode): Box {
  const head = node.kind === "text" ? 0 : LABEL_ZONE;
  return { x: node.x, y: node.y - head, w: node.w, h: node.h + head + footOf(node) };
}

function bounds(boxes: Box[]): Box {
  const x = Math.min(...boxes.map((box) => box.x));
  const y = Math.min(...boxes.map((box) => box.y));
  return {
    x, y,
    w: Math.max(...boxes.map((box) => box.x + box.w)) - x,
    h: Math.max(...boxes.map((box) => box.y + box.h)) - y,
  };
}

/** Keep each visual row intact, including a note beside several shorter items. */
function rowsOf(nodes: LayoutNode[]): Row[] {
  const rows: Row[] = [];
  const ordered = [...nodes].sort((a, b) => visualBox(a).y - visualBox(b).y || a.x - b.x);
  for (const node of ordered) {
    const box = visualBox(node);
    const last = rows.at(-1);
    if (last && box.y < last.bottom) {
      last.nodes.push(node);
      last.bottom = Math.max(last.bottom, box.y + box.h);
      if (!last.heading && title(node)) last.heading = node;
    } else {
      rows.push({ nodes: [node], top: box.y, bottom: box.y + box.h, heading: title(node) ? node : undefined });
    }
  }
  return rows;
}

function stackRows(rows: Row[]): Block {
  const left = Math.min(...rows.flatMap((row) => row.nodes.map((node) => node.x)));
  let y = 0;
  let w = 0;
  const nodes: Placement[] = [];
  rows.forEach((row, i) => {
    if (i > 0) {
      const previous = rows[i - 1];
      const gap = previous.heading || row.heading ? GAP * 2 : GAP;
      y += Math.min(gap, row.top - previous.bottom);
    }
    for (const node of row.nodes) {
      const x = node.x - left;
      nodes.push({ id: node.id, from: visualBox(node), x, y: y + node.y - row.top });
      w = Math.max(w, x + node.w);
    }
    y += row.bottom - row.top;
  });
  return { w, h: y, nodes };
}

function combine(blocks: Block[], gap: number, horizontal: boolean): Block {
  let w = 0;
  let h = 0;
  const nodes: Placement[] = [];
  blocks.forEach((block, i) => {
    const offset = i === 0 ? 0 : gap;
    const x = horizontal ? w + offset : 0;
    const y = horizontal ? 0 : h + offset;
    for (const node of block.nodes) nodes.push({ ...node, x: x + node.x, y: y + node.y });
    w = Math.max(w, x + block.w);
    h = Math.max(h, y + block.h);
  });
  return { w, h, nodes };
}

/** Fill columns top to bottom, then left to right. Only cut between whole blocks. */
function columnsOf(blocks: Block[], verticalGap: number, header: Block): Block {
  const belowHeader = (body: Block) => header.nodes.length ? combine([header, body], verticalGap, false) : body;
  if (!blocks.length) return header;
  const stack = combine(blocks, verticalGap, false);
  if (blocks.length === 1) return belowHeader(stack);

  const minHeight = Math.max(...blocks.map((block) => block.h));
  const contentArea = blocks.reduce((sum, block) => sum + block.w * block.h, header.w * header.h);
  const score = (w: number, h: number) =>
    Math.abs(Math.log(w / h / TARGET_RATIO)) + 0.6 * Math.log((w * h) / contentArea);
  const headerHeight = header.nodes.length ? header.h + verticalGap : 0;
  let best = [blocks];
  let bestScore = score(Math.max(stack.w, header.w), stack.h + headerHeight);

  // Sample possible column heights so the work grows linearly with the number of blocks.
  const step = Math.max(1, (stack.h - minHeight) / COLUMN_TRIALS);
  for (let limit = minHeight; limit < stack.h; limit += step) {
    const columns: Block[][] = [];
    const sizes: { w: number; h: number }[] = [];
    for (const block of blocks) {
      const current = sizes.at(-1);
      if (current && current.h + verticalGap + block.h <= limit) {
        columns[columns.length - 1].push(block);
        current.h += verticalGap + block.h;
        current.w = Math.max(current.w, block.w);
      } else {
        columns.push([block]);
        sizes.push({ w: block.w, h: block.h });
      }
    }
    const w = sizes.reduce((sum, column) => sum + column.w, 0) + (columns.length - 1) * COLUMN_GAP;
    const h = Math.max(...sizes.map((column) => column.h));
    const candidateScore = score(Math.max(w, header.w), h + headerHeight);
    if (candidateScore < bestScore) {
      best = columns;
      bestScore = candidateScore;
    }
  }
  return belowHeader(combine(best.map((column) => combine(column, verticalGap, false)), COLUMN_GAP, true));
}

function splitRows(rows: Row[], starts: (node: LayoutNode) => boolean): Row[][] {
  const blocks: Row[][] = [[]];
  for (const row of rows) {
    if (row.heading && starts(row.heading)) blocks.push([]);
    blocks[blocks.length - 1].push(row);
  }
  return blocks;
}

function layoutTopic(rows: Row[]): Block {
  const [intro, ...rounds] = splitRows(rows.slice(1), () => true);
  const header = stackRows([rows[0], ...intro]);
  return columnsOf(rounds.map(stackRows), TOPIC_GAP, header);
}

/** Reflow a vertical review page. A shared left edge identifies its original reading order. */
export function compactLayout(nodes: LayoutNode[], roundTitles: ReadonlySet<string> = new Set()): CompactLayout | null {
  const headings = nodes.filter(title);
  if (headings.length < 2 || Math.max(...headings.map((node) => node.x)) - Math.min(...headings.map((node) => node.x)) > GAP) return null;
  const rows = rowsOf(nodes);
  const [intro, ...topics] = splitRows(rows, (node) => topic(node) && !roundTitles.has(node.id));
  const before = bounds(nodes.map(visualBox));
  // Pages with only small headings still get columns. Keep an XXL page title and its intro above them.
  const [lead, ...rounds] = topics.length ? [intro, ...topics] : splitRows(rows, (node) => node.size !== "xxl");
  const header = lead.length ? stackRows(lead) : { w: 0, h: 0, nodes: [] };
  const blocks = rounds.map(topics.length ? layoutTopic : stackRows);
  const packed = columnsOf(blocks, TOPIC_GAP, header);
  const after = { x: before.x, y: before.y, w: packed.w, h: packed.h };
  const placements = packed.nodes.map((node) => ({ ...node, x: node.x + after.x, y: node.y + after.y }));
  return { before, after, placements };
}
