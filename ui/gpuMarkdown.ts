// Canvas2D Markdown note renderer for the WebGL2 GPU engine (ui/gpuEngine.ts).
// Uses the exact same AST parser (src/markdown.ts) and visual tokens as ui/markdown.tsx + .bd-md
// so unselected notes look identical to DOM notes before clicking — headings, bold/italic/strike,
// inline code chips, {ok/bad/wait/tag} pills, links, nested/task lists, blockquotes, code blocks,
// horizontal rules, and tables — while staying baked on the GPU at 120 Hz.
import { leadPill, parseInline, parseMarkdown, type Align, type Block, type Inline, type Tone } from "../src/markdown";

const FONT_FAMILY = '"Paper Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';
const BASE_FS = 28;
const BASE_LH = 1.45;
const PAD_X = 24;
const PAD_Y = 20;

const COLOR_BG = "#fbf7ec";
const COLOR_TEXT = "#18181b";
const COLOR_DIM = "#6e6e73";
const COLOR_CODE_BG = "rgba(0, 0, 0, 0.05)";
const COLOR_PRE_BG = "rgba(0, 0, 0, 0.04)";
const COLOR_HR = "rgba(0, 0, 0, 0.1)";
const COLOR_BORDER = "rgba(0, 0, 0, 0.08)";
const COLOR_QUOTE_BORDER = "rgba(0, 0, 0, 0.07)";
const COLOR_LINK_LINE = "rgba(0, 0, 0, 0.3)";

const PILL_STYLES: Record<Tone, { bg: string; fg: string }> = {
  ok: { bg: "#e3f3e8", fg: "#1d7a44" },
  bad: { bg: "#f6e4de", fg: "#a64b30" },
  wait: { bg: "#fbf0d6", fg: "#8a6412" },
  tag: { bg: "rgba(0, 0, 0, 0.06)", fg: "#6e6e73" },
  try: { bg: "#ece6f8", fg: "#65479f" },
};
/** A node's status from far (`.bd-status` under [data-status-dot] in ui/styles.css). */
const STATUS_DOTS: Record<Tone, string> = { ok: "#2f9e5c", bad: "#d97757", wait: "#dba617", tag: "#a1a1a6", try: "#8a6bd1" };
/** The status pill's smallest type on the screen. */
export const STATUS_PX = 11;

type TextStyle = {
  fs: number;
  weight: 400 | 600;
  italic: boolean;
  strike: boolean;
  link: boolean;
  color: string;
};

type Atom =
  | { kind: "br" }
  | { kind: "space"; text: string; w: number; style: TextStyle }
  | { kind: "word"; text: string; w: number; style: TextStyle }
  | { kind: "code"; text: string; w: number; padX: number; fs: number; style: TextStyle }
  | { kind: "pill"; text: string; tone: Tone; w: number; padX: number; fs: number };

type LayoutLine = {
  atoms: Atom[];
  width: number;
  height: number;
};

function fontStr(fs: number, weight: 400 | 600, italic = false): string {
  return `${italic ? "italic " : ""}${weight} ${fs}px ${FONT_FAMILY}`;
}

function roundRectPath(c: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  const rad = Math.min(r, w / 2, h / 2);
  c.beginPath();
  c.moveTo(x + rad, y);
  c.lineTo(x + w - rad, y);
  c.quadraticCurveTo(x + w, y, x + w, y + rad);
  c.lineTo(x + w, y + h - rad);
  c.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  c.lineTo(x + rad, y + h);
  c.quadraticCurveTo(x, y + h, x, y + h - rad);
  c.lineTo(x, y + rad);
  c.quadraticCurveTo(x, y, x + rad, y);
  c.closePath();
}

function flattenInline(c: CanvasRenderingContext2D, nodes: Inline[], base: TextStyle, out: Atom[]) {
  for (const n of nodes) {
    switch (n.t) {
      case "br":
        out.push({ kind: "br" });
        break;
      case "text": {
        c.font = fontStr(base.fs, base.weight, base.italic);
        // Split preserving whitespace runs so inter-word spacing stays exact.
        const parts = n.v.split(/(\s+)/);
        for (const p of parts) {
          if (!p) continue;
          if (/^\s+$/.test(p)) {
            const sp = " ";
            out.push({ kind: "space", text: sp, w: c.measureText(sp).width, style: base });
          } else {
            out.push({ kind: "word", text: p, w: c.measureText(p).width, style: base });
          }
        }
        break;
      }
      case "code": {
        const fs = base.fs * 0.86;
        const padX = base.fs * 0.32;
        c.font = fontStr(fs, base.weight, false);
        const tw = c.measureText(n.v).width;
        out.push({ kind: "code", text: n.v, w: tw + padX * 2, padX, fs, style: base });
        break;
      }
      case "pill": {
        const fs = base.fs * 0.82;
        const padX = fs * 0.5;
        c.font = fontStr(fs, 600, false);
        const tw = c.measureText(n.v).width;
        out.push({ kind: "pill", text: n.v, tone: n.tone, w: tw + padX * 2, padX, fs });
        break;
      }
      case "b":
        flattenInline(c, n.c, { ...base, weight: 600 }, out);
        break;
      case "i":
        flattenInline(c, n.c, { ...base, italic: true }, out);
        break;
      case "s":
        flattenInline(c, n.c, { ...base, strike: true }, out);
        break;
      case "a":
        flattenInline(c, n.c, { ...base, link: true }, out);
        break;
    }
  }
}

/** Break a single oversized word/code atom if it alone exceeds maxW (overflow-wrap: anywhere). */
function breakLongAtom(c: CanvasRenderingContext2D, atom: Atom, maxW: number): Atom[] {
  if (atom.kind !== "word" || atom.w <= maxW || atom.text.length <= 1) return [atom];
  c.font = fontStr(atom.style.fs, atom.style.weight, atom.style.italic);
  const res: Atom[] = [];
  let cur = "";
  for (const ch of atom.text) {
    const next = cur + ch;
    if (cur && c.measureText(next).width > maxW) {
      res.push({ kind: "word", text: cur, w: c.measureText(cur).width, style: atom.style });
      cur = ch;
    } else {
      cur = next;
    }
  }
  if (cur) res.push({ kind: "word", text: cur, w: c.measureText(cur).width, style: atom.style });
  return res;
}

function layoutInline(c: CanvasRenderingContext2D, nodes: Inline[], base: TextStyle, maxW: number, lhFactor: number, leadPillFs = 0): LayoutLine[] {
  const raw: Atom[] = [];
  flattenInline(c, nodes, base, raw);
  const lineH = base.fs * lhFactor;
  const lead = raw[0];
  if (lead?.kind === "pill" && lead.fs < leadPillFs) {
    lead.fs = leadPillFs;
    lead.padX = leadPillFs * 0.5;
    c.font = fontStr(leadPillFs, 600, false);
    lead.w = c.measureText(lead.text).width + lead.padX * 2;
    if (lead.w > maxW) {
      let words = lead.text;
      while (words.length > 1 && c.measureText(`${words}…`).width > maxW - lead.padX * 2) words = words.slice(0, -1).trimEnd();
      lead.text = `${words}…`;
      lead.w = maxW;
    }
  }
  const lines: LayoutLine[] = [];
  let cur: Atom[] = [];
  let curW = 0;

  const pushLine = () => {
    // Trim trailing spaces on wrap
    while (cur.length && cur[cur.length - 1].kind === "space") {
      const sp = cur.pop()!;
      if (sp.kind === "space") curW -= sp.w;
    }
    const first = cur[0];
    const tall = lines.length === 0 && first?.kind === "pill" ? first.fs * 1.5 : 0;
    lines.push({ atoms: cur, width: Math.max(0, curW), height: Math.max(lineH, tall) });
    cur = [];
    curW = 0;
  };

  for (const atom of raw) {
    if (atom.kind === "br") {
      pushLine();
      continue;
    }
    const pieces = atom.kind === "word" && atom.w > maxW ? breakLongAtom(c, atom, maxW) : [atom];
    for (const piece of pieces) {
      if (piece.kind === "br") continue;
      if (piece.kind === "space") {
        if (cur.length === 0) continue; // skip leading space at line start
        cur.push(piece);
        curW += piece.w;
        continue;
      }
      if (cur.length > 0 && curW + piece.w > maxW) {
        pushLine();
      }
      cur.push(piece);
      curW += piece.w;
    }
  }
  if (cur.length > 0 || lines.length === 0) {
    pushLine();
  }
  return lines;
}

function drawLines(
  c: CanvasRenderingContext2D,
  lines: LayoutLine[],
  x: number,
  y: number,
  maxW: number,
  maxY: number,
  align: Align = null,
): number {
  let curY = y;
  c.textBaseline = "middle";
  for (const line of lines) {
    if (curY > maxY) return curY;
    let curX = x;
    if (align === "c") curX = x + Math.max(0, (maxW - line.width) / 2);
    else if (align === "r") curX = x + Math.max(0, maxW - line.width);
    const midY = curY + line.height * 0.5;

    for (const atom of line.atoms) {
      if (atom.kind === "space") {
        curX += atom.w;
      } else if (atom.kind === "word") {
        c.font = fontStr(atom.style.fs, atom.style.weight, atom.style.italic);
        c.fillStyle = atom.style.color;
        c.fillText(atom.text, curX, midY);
        if (atom.style.link) {
          c.strokeStyle = COLOR_LINK_LINE;
          c.lineWidth = Math.max(1, atom.style.fs * 0.05);
          c.beginPath();
          const uy = midY + atom.style.fs * 0.52;
          c.moveTo(curX, uy);
          c.lineTo(curX + atom.w, uy);
          c.stroke();
        }
        if (atom.style.strike) {
          c.strokeStyle = atom.style.color;
          c.lineWidth = Math.max(1.2, atom.style.fs * 0.06);
          c.beginPath();
          c.moveTo(curX, midY);
          c.lineTo(curX + atom.w, midY);
          c.stroke();
        }
        curX += atom.w;
      } else if (atom.kind === "code") {
        const boxH = atom.fs * 1.32;
        const boxY = midY - boxH / 2;
        c.fillStyle = COLOR_CODE_BG;
        roundRectPath(c, curX, boxY, atom.w, boxH, atom.fs * 0.3);
        c.fill();
        c.font = fontStr(atom.fs, atom.style.weight, false);
        c.fillStyle = atom.style.color;
        c.fillText(atom.text, curX + atom.padX, midY);
        curX += atom.w;
      } else if (atom.kind === "pill") {
        const ps = PILL_STYLES[atom.tone] ?? PILL_STYLES.tag;
        const boxH = atom.fs * 1.5;
        const boxY = midY - boxH / 2;
        c.fillStyle = ps.bg;
        roundRectPath(c, curX, boxY, atom.w, boxH, boxH / 2);
        c.fill();
        c.font = fontStr(atom.fs, 600, false);
        c.fillStyle = ps.fg;
        c.fillText(atom.text, curX + atom.padX, midY);
        curX += atom.w;
      }
    }
    curY += line.height;
  }
  return curY;
}

function wrapPreLines(c: CanvasRenderingContext2D, text: string, fs: number, maxW: number): string[] {
  c.font = fontStr(fs, 400, false);
  const out: string[] = [];
  for (const rawLine of text.split("\n")) {
    if (!rawLine) {
      out.push("");
      continue;
    }
    let cur = "";
    for (const ch of rawLine) {
      const next = cur + ch;
      if (cur && c.measureText(next).width > maxW) {
        out.push(cur);
        cur = ch;
      } else {
        cur = next;
      }
    }
    out.push(cur);
  }
  return out;
}

function plainInlineWidth(c: CanvasRenderingContext2D, nodes: Inline[], fs: number): number {
  const atoms: Atom[] = [];
  flattenInline(c, nodes, { fs, weight: 400, italic: false, strike: false, link: false, color: COLOR_TEXT }, atoms);
  let w = 0;
  for (const a of atoms) {
    if (a.kind !== "br") w += a.w;
  }
  return w;
}

function renderBlocks(
  c: CanvasRenderingContext2D,
  blocks: Block[],
  x: number,
  y: number,
  maxW: number,
  maxY: number,
  baseFs: number,
  dryRun: boolean,
  defaultColor = COLOR_TEXT,
): number {
  let curY = y;

  for (let i = 0; i < blocks.length; i++) {
    if (!dryRun && curY > maxY) break;
    const b = blocks[i];
    const isFirst = i === 0;
    const isLast = i === blocks.length - 1;

    if (b.t === "h") {
      const mult = b.level === 1 ? 1.7 : b.level === 2 ? 1.35 : 1.1;
      const fs = baseFs * mult;
      if (!isFirst) curY += fs * 0.9;
      const lines = layoutInline(c, b.c, { fs, weight: 600, italic: false, strike: false, link: false, color: COLOR_TEXT }, maxW, 1.2);
      if (dryRun) {
        curY += lines.reduce((s, l) => s + l.height, 0);
      } else {
        curY = drawLines(c, lines, x, curY, maxW, maxY);
      }
      if (!isLast) curY += fs * 0.35;
    } else if (b.t === "p") {
      const lines = layoutInline(c, b.c, { fs: baseFs, weight: 400, italic: false, strike: false, link: false, color: defaultColor }, maxW, BASE_LH);
      if (dryRun) {
        curY += lines.reduce((s, l) => s + l.height, 0);
      } else {
        curY = drawLines(c, lines, x, curY, maxW, maxY);
      }
      if (!isLast) curY += baseFs * 0.6;
    } else if (b.t === "hr") {
      if (!isFirst) curY += baseFs * 0.9;
      if (!dryRun && curY <= maxY) {
        c.strokeStyle = COLOR_HR;
        c.lineWidth = 1.5;
        c.beginPath();
        c.moveTo(x, curY);
        c.lineTo(x + maxW, curY);
        c.stroke();
      }
      curY += 1.5 + (isLast ? 0 : baseFs * 0.9);
    } else if (b.t === "pre") {
      const fs = baseFs * 0.82;
      const lh = fs * 1.45;
      const padX = baseFs * 0.9;
      const padY = baseFs * 0.7;
      const innerW = Math.max(20, maxW - padX * 2);
      const preLines = wrapPreLines(c, b.v, fs, innerW);
      const boxH = padY * 2 + Math.max(1, preLines.length) * lh;
      if (!dryRun && curY <= maxY) {
        c.fillStyle = COLOR_PRE_BG;
        roundRectPath(c, x, curY, maxW, boxH, baseFs * 0.45);
        c.fill();
        c.font = fontStr(fs, 400, false);
        c.fillStyle = COLOR_TEXT;
        c.textBaseline = "middle";
        for (let li = 0; li < preLines.length; li++) {
          const ly = curY + padY + li * lh + lh * 0.5;
          if (ly > maxY + lh) break;
          c.fillText(preLines[li], x + padX, ly);
        }
      }
      curY += boxH + (isLast ? 0 : baseFs * 0.7);
    } else if (b.t === "quote") {
      const padX = baseFs * 0.85;
      const padY = baseFs * 0.6;
      const innerW = Math.max(20, maxW - padX * 2);
      const innerEnd = renderBlocks(c, b.c, x + padX, curY + padY, innerW, maxY, baseFs, true, defaultColor);
      const boxH = innerEnd - curY + padY;
      if (!dryRun && curY <= maxY) {
        c.fillStyle = "#ffffff";
        roundRectPath(c, x, curY, maxW, boxH, baseFs * 0.5);
        c.fill();
        c.strokeStyle = COLOR_QUOTE_BORDER;
        c.lineWidth = 1.5;
        c.stroke();
        renderBlocks(c, b.c, x + padX, curY + padY, innerW, maxY, baseFs, false, defaultColor);
      }
      curY += boxH + (isLast ? 0 : baseFs * 0.7);
    } else if (b.t === "list") {
      const indent = baseFs * 1.25;
      const itemGap = baseFs * 0.15;
      for (let idx = 0; idx < b.items.length; idx++) {
        if (!dryRun && curY > maxY) break;
        const it = b.items[idx];
        const isTask = it.check !== undefined;
        const itemColor = isTask && it.check ? COLOR_DIM : defaultColor;
        if (!dryRun) {
          c.font = fontStr(baseFs, 400, false);
          c.fillStyle = isTask ? COLOR_DIM : COLOR_TEXT;
          c.textBaseline = "middle";
          const markerY = curY + baseFs * BASE_LH * 0.5;
          if (isTask) {
            c.fillText(it.check ? "☑" : "☐", x + baseFs * 0.05, markerY);
          } else if (b.ordered) {
            c.fillText(`${b.start + idx}.`, x, markerY);
          } else {
            c.beginPath();
            c.arc(x + indent * 0.45, markerY, Math.max(2.5, baseFs * 0.13), 0, Math.PI * 2);
            c.fill();
          }
        }
        curY = renderBlocks(c, it.c, x + indent, curY, Math.max(20, maxW - indent), maxY, baseFs, dryRun, itemColor);
        if (idx < b.items.length - 1) curY += itemGap;
      }
      if (!isLast) curY += baseFs * 0.6;
    } else if (b.t === "table") {
      const fs = baseFs * 0.9;
      const cols = Math.max(1, b.head.length);
      const cellPadR = fs * 0.8;
      const cellPadY = fs * 0.3;

      // Measure natural column widths and fit cleanly into maxW.
      const natural = new Array<number>(cols).fill(fs * 2.5);
      for (let ci = 0; ci < cols; ci++) {
        natural[ci] = Math.max(natural[ci], plainInlineWidth(c, b.head[ci] ?? [], fs) + cellPadR);
        for (const r of b.rows) {
          natural[ci] = Math.max(natural[ci], plainInlineWidth(c, r[ci] ?? [], fs) + cellPadR);
        }
      }
      const sumNat = natural.reduce((s, v) => s + v, 0);
      const colW =
        sumNat <= maxW
          ? natural
          : natural.map((v) => Math.max(fs * 2.6, (v / sumNat) * maxW));
      // Re-normalize if min clamping exceeded maxW
      const sumCol = colW.reduce((s, v) => s + v, 0);
      const finalColW = sumCol > maxW ? colW.map((v) => (v / sumCol) * maxW) : colW;

      const drawRow = (cells: Inline[][], isHead: boolean) => {
        if (!dryRun && curY > maxY) return;
        const laid: LayoutLine[][] = [];
        let maxCellH = fs * BASE_LH;
        for (let ci = 0; ci < cols; ci++) {
          const w = Math.max(16, finalColW[ci] - cellPadR);
          const ls = layoutInline(
            c,
            cells[ci] ?? [],
            { fs, weight: isHead ? 600 : 400, italic: false, strike: false, link: false, color: isHead ? COLOR_DIM : COLOR_TEXT },
            w,
            1.35,
          );
          laid.push(ls);
          const h = ls.reduce((s, l) => s + l.height, 0);
          if (h > maxCellH) maxCellH = h;
        }
        const rowH = maxCellH + cellPadY * 2;
        if (!dryRun) {
          let cx = x;
          for (let ci = 0; ci < cols; ci++) {
            const w = Math.max(16, finalColW[ci] - cellPadR);
            drawLines(c, laid[ci], cx, curY + cellPadY, w, maxY, b.align[ci] ?? null);
            cx += finalColW[ci];
          }
          c.strokeStyle = COLOR_BORDER;
          c.lineWidth = 1;
          c.beginPath();
          c.moveTo(x, curY + rowH);
          c.lineTo(x + Math.min(maxW, finalColW.reduce((s, v) => s + v, 0)), curY + rowH);
          c.stroke();
        }
        curY += rowH;
      };

      drawRow(b.head, true);
      for (const r of b.rows) drawRow(r, false);
      if (!isLast) curY += baseFs * 0.7;
    }
  }

  return curY;
}

export function drawMarkdownNote(c: CanvasRenderingContext2D, text: string, w: number, h: number): void {
  c.fillStyle = COLOR_BG;
  c.fillRect(0, 0, w, h);
  const raw = (text || "").trim();
  if (!raw) return;
  const blocks = parseMarkdown(raw);
  const maxW = Math.max(20, w - PAD_X * 2);
  const maxY = h - PAD_Y * 0.5;
  renderBlocks(c, blocks, PAD_X, PAD_Y, maxW, maxY, BASE_FS, false, COLOR_TEXT);
}

const inlineAstCache = new Map<string, Inline[]>();
function captionAst(raw: string): Inline[] {
  let ast = inlineAstCache.get(raw);
  if (!ast) {
    if (inlineAstCache.size > 500) inlineAstCache.clear();
    ast = parseInline(raw);
    inlineAstCache.set(raw, ast);
  }
  return ast;
}

/** From far (zoom < STATUS_DOT) a node shows only its status: a dot in its bottom left corner (y = the node's bottom), clear of the next row's title. */
export function drawStatusDot(c: CanvasRenderingContext2D, text: string, x: number, y: number): void {
  const status = leadPill(captionAst(text.trim()));
  if (!status) return;
  c.fillStyle = "#fafafa"; // --canvas
  c.beginPath();
  c.arc(x + 11, y - 5, 6.5, 0, Math.PI * 2);
  c.fill();
  c.fillStyle = STATUS_DOTS[status.tone];
  c.beginPath();
  c.arc(x + 11, y - 5, 5, 0, Math.PI * 2);
  c.fill();
}

/**
 * Draw a node's inline Markdown caption (`.bd-caption`) on the 2D HUD overlay with full
 * formatting — bold, italic, code chips, underlined links, and `{ok/bad/wait/tag}` pills —
 * clamped cleanly to `maxLines` (default 3) so unselected cards match DOM captions before click.
 * A status pill at the start stays at STATUS_PX; when the other words are too small to read (< 5.5 px) it stands alone.
 */
export function drawMarkdownCaption(
  c: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  maxW: number,
  fs: number,
  maxLines = 3,
  color = COLOR_DIM,
): void {
  const raw = text.trim();
  if (!raw || maxW < 20) return;
  const full = captionAst(raw);
  const status = leadPill(full);
  const ast = fs >= 5.5 ? full : status ? [status] : null;
  if (!ast) return;
  const lines = layoutInline(c, ast, { fs, weight: 400, italic: false, strike: false, link: false, color }, maxW, 1.4, STATUS_PX);
  const visible = lines.slice(0, maxLines);
  const maxY = y + visible.reduce((s, l) => s + l.height, 0) + fs;
  drawLines(c, visible, x, y, maxW, maxY);
}
