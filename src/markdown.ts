
// `try` is not written: a {tag: Experiment} gets it (violet), so older canvases still show a grey pill, not raw braces.
export type Tone = "ok" | "bad" | "wait" | "tag" | "try";
export type Inline =
  | { t: "text"; v: string }
  | { t: "br" }
  | { t: "code"; v: string }
  | { t: "b" | "i" | "s"; c: Inline[] }
  | { t: "a"; href: string; rel: boolean; c: Inline[] }
  | { t: "pill"; tone: Tone; v: string };
export type Align = "l" | "c" | "r" | null;
export type Item = { check?: boolean; c: Block[] };
export type Block =
  | { t: "h"; level: 1 | 2 | 3; c: Inline[] }
  | { t: "p"; c: Inline[] }
  | { t: "pre"; v: string }
  | { t: "hr" }
  | { t: "quote"; c: Block[] }
  | { t: "list"; ordered: boolean; start: number; items: Item[] }
  | { t: "table"; align: Align[]; head: Inline[][]; rows: Inline[][][] };

/** A link target that is safe to put in an href, or null. rel = a relative path (a project file). */
export function safeHref(raw: string): { href: string; rel: boolean } | null {
  // The URL parser drops tabs and new lines ("java\tscript:" is "javascript:"): check what it will see.
  const href = raw.replace(/[\u0000- \u007f-\u009f]/g, "");
  if (!href) return null;
  if (/^(https?:\/\/|mailto:)/i.test(href)) return { href, rel: false };
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("//") || href.startsWith("\\")) return null;
  return { href, rel: true };
}

const PUNCT = /[!-/:-@[-`{-~]/;
const isSpace = (c: string | undefined) => c === undefined || /\s/.test(c);
const isWord = (c: string | undefined) => c !== undefined && /[\p{L}\p{N}]/u.test(c);
/** How far a closing mark is looked for (keeps a long paragraph of stray marks linear enough). */
const REACH = 2000;

export function parseInline(s: string): Inline[] {
  const out: Inline[] = [];
  let buf = "";
  const flush = () => {
    if (buf) out.push({ t: "text", v: buf });
    buf = "";
  };
  const push = (n: Inline) => {
    flush();
    out.push(n);
  };
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "\\" && i + 1 < s.length && PUNCT.test(s[i + 1])) {
      buf += s[i + 1];
      i += 2;
      continue;
    }
    if (c === "\n") {
      push({ t: "br" });
      i++;
      continue;
    }
    if (c === "`") {
      let n = 1;
      while (s[i + n] === "`") n++;
      const fence = "`".repeat(n);
      const end = s.indexOf(fence, i + n);
      if (end > i && end - i < REACH) {
        push({ t: "code", v: s.slice(i + n, end).replace(/\n/g, " ") });
        i = end + n;
        continue;
      }
      buf += fence;
      i += n;
      continue;
    }
    // emphasis: ** __ ~~ then * _
    const two = s.slice(i, i + 2);
    const mark = two === "**" || two === "__" || two === "~~" ? two : c === "*" || c === "_" ? c : null;
    if (mark && !isSpace(s[i + mark.length]) && !(mark[0] === "_" && isWord(s[i - 1]))) {
      const end = closing(s, i + mark.length, mark);
      if (end > 0) {
        push({ t: mark === "~~" ? "s" : mark.length === 2 ? "b" : "i", c: parseInline(s.slice(i + mark.length, end)) });
        i = end + mark.length;
        continue;
      }
    }
    if (c === "[") {
      const link = linkAt(s, i);
      if (link) {
        push(link.node);
        i = link.end;
        continue;
      }
    }
    if (c === "{") {
      const m = /^\{(ok|bad|wait|tag):\s*([^{}\n]{1,120}?)\s*\}/.exec(s.slice(i, i + 140));
      if (m) {
        push({ t: "pill", tone: m[1] === "tag" && /^experiment$/i.test(m[2]) ? "try" : (m[1] as Tone), v: m[2] });
        i += m[0].length;
        continue;
      }
    }
    if ((c === "h" || c === "H") && !isWord(s[i - 1])) {
      const m = /^https?:\/\/[^\s<>]+/i.exec(s.slice(i, i + REACH));
      if (m) {
        // A sentence's last mark is not part of the address: "see https://x.com/a." → "…/a".
        let url = m[0].replace(/[.,;:!?'"»)\]]+$/, "");
        if (m[0][url.length] === ")" && url.includes("(")) url += ")";
        const ok = safeHref(url);
        if (ok) {
          push({ t: "a", href: ok.href, rel: false, c: [{ t: "text", v: url }] });
          i += url.length;
          continue;
        }
      }
    }
    buf += c;
    i++;
  }
  flush();
  return out;
}

/** The closing mark of an emphasis that opened before `from`, or -1. */
function closing(s: string, from: number, mark: string): number {
  const limit = Math.min(s.length, from + REACH);
  let j = from;
  while (j < limit) {
    if (s[j] === "\\") {
      j += 2;
      continue;
    }
    if (s[j] === "`") {
      // a code span inside is skipped whole
      const end = s.indexOf("`", j + 1);
      if (end < 0) return -1;
      j = end + 1;
      continue;
    }
    if (s.startsWith(mark, j) && j > from && !isSpace(s[j - 1])) {
      // a single * is not the first half of **; an _ closes only at the end of a word
      const single = mark.length === 1;
      if (single && s[j + 1] === mark) {
        j += 2;
        continue;
      }
      if (mark[0] === "_" && isWord(s[j + mark.length])) {
        j++;
        continue;
      }
      return j;
    }
    j++;
  }
  return -1;
}

function linkAt(s: string, i: number): { node: Inline; end: number } | null {
  let depth = 0;
  let j = i;
  const limit = Math.min(s.length, i + REACH);
  for (; j < limit; j++) {
    if (s[j] === "\\") {
      j++;
      continue;
    }
    if (s[j] === "[") depth++;
    else if (s[j] === "]" && --depth === 0) break;
  }
  if (j >= limit || s[j + 1] !== "(") return null;
  const close = s.indexOf(")", j + 2);
  if (close < 0 || close - j > REACH) return null;
  const target = s.slice(j + 2, close).trim().replace(/\s+"[^"]*"$/, "");
  const label = parseInline(s.slice(i + 1, j));
  const ok = safeHref(target.replace(/^<|>$/g, ""));
  // A link that is not safe keeps its words, without the address.
  if (!ok) return { node: { t: "b", c: label }, end: close + 1 };
  return { node: { t: "a", href: ok.href, rel: ok.rel, c: label }, end: close + 1 };
}

// ---- blocks

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w-]*)\s*$/;
const HEADING = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE = /^ {0,3}>[ ]?/;
const LIST = /^([ \t]*)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/;
const TABLE_SEP = /^ *\|? *:?-+:? *(\| *:?-+:? *)*\|? *$/;
const MAX_DEPTH = 6;

const indentOf = (l: string) => l.replace(/\t/g, "    ").length - l.replace(/\t/g, "    ").trimStart().length;
const blank = (l: string | undefined) => l !== undefined && !l.trim();
const ordered = (marker: string) => /\d/.test(marker);

function cells(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
}
const tableAt = (lines: string[], i: number) => lines[i].includes("|") && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1]) && lines[i + 1].includes("-");

function startsBlock(lines: string[], i: number): boolean {
  const l = lines[i];
  return FENCE.test(l) || HEADING.test(l) || RULE.test(l) || QUOTE.test(l) || LIST.test(l) || tableAt(lines, i);
}

export function parseMarkdown(text: string): Block[] {
  return blocks(text.replace(/\r\n?/g, "\n").split("\n"), 0);
}

function blocks(lines: string[], depth: number): Block[] {
  if (depth > MAX_DEPTH) return [{ t: "p", c: [{ t: "text", v: lines.join("\n").trim() }] }];
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !(lines[i].trim().startsWith(fence[1][0].repeat(fence[1].length)) && FENCE.test(lines[i]))) body.push(lines[i++]);
      i++; // the closing fence (or the end)
      out.push({ t: "pre", v: body.join("\n") });
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      out.push({ t: "h", level: Math.min(3, h[1].length) as 1 | 2 | 3, c: parseInline(h[2]) });
      i++;
      continue;
    }
    if (RULE.test(line)) {
      out.push({ t: "hr" });
      i++;
      continue;
    }
    if (QUOTE.test(line)) {
      const inner: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i])) inner.push(lines[i++].replace(QUOTE, ""));
      out.push({ t: "quote", c: blocks(inner, depth + 1) });
      continue;
    }
    if (tableAt(lines, i)) {
      const head = cells(line);
      const align: Align[] = cells(lines[i + 1]).map((c) => (c.startsWith(":") && c.endsWith(":") ? "c" : c.endsWith(":") ? "r" : c.startsWith(":") ? "l" : null));
      i += 2;
      const rows: Inline[][][] = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
        const r = cells(lines[i++]);
        rows.push(head.map((_, k) => parseInline(r[k] ?? "")));
      }
      out.push({ t: "table", align: head.map((_, k) => align[k] ?? null), head: head.map(parseInline), rows });
      continue;
    }
    const first = LIST.exec(line);
    if (first) {
      const base = indentOf(line);
      const isOrd = ordered(first[2]);
      const items: Item[] = [];
      while (i < lines.length) {
        // A blank line between two items keeps one list.
        let k = i;
        while (blank(lines[k])) k++;
        const m = k < lines.length ? LIST.exec(lines[k]) : null;
        if (!m || indentOf(lines[k]) > base + 1 || indentOf(lines[k]) < base || ordered(m[2]) !== isOrd) break;
        i = k + 1;
        const inner = indentOf(lines[k]) + m[2].length + 1;
        const body = [m[3]];
        while (i < lines.length) {
          const l = lines[i];
          if (!l.trim()) {
            let n = i;
            while (blank(lines[n])) n++;
            if (n < lines.length && indentOf(lines[n]) >= base + 2) {
              body.push(...lines.slice(i, n).map(() => ""));
              i = n;
              continue;
            }
            break;
          }
          const ind = indentOf(l);
          if (ind >= base + 2) {
            body.push(l.replace(/\t/g, "    ").slice(Math.min(ind, inner)));
            i++;
            continue;
          }
          if (startsBlock(lines, i)) break;
          body.push(l.trim()); // the item's text goes on
          i++;
        }
        const task = /^\[([ xX])\][ \t]+/.exec(body[0]);
        if (task) body[0] = body[0].slice(task[0].length);
        items.push({ ...(task ? { check: task[1] !== " " } : {}), c: blocks(body, depth + 1) });
      }
      out.push({ t: "list", ordered: isOrd, start: isOrd ? Math.min(1e6, parseInt(first[2], 10)) : 1, items });
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && (para.length === 0 || !startsBlock(lines, i))) para.push(lines[i++].trim());
    out.push({ t: "p", c: parseInline(para.join("\n")) });
  }
  return out;
}

/** The status of a node: the pill its caption starts with. The canvas keeps it readable from far. */
export function leadPill(caption: Inline[]): Extract<Inline, { t: "pill" }> | null {
  return caption[0]?.t === "pill" ? caption[0] : null;
}

/** The text of a note without its marks: the note's name, an estimate of its height. */
export function plainLine(line: string): string {
  return line
    .replace(/^\s*(#{1,6}|>|[-*+]|\d{1,9}[.)])\s+/, "")
    .replace(/^\[[ xX]\]\s+/, "")
    .replace(/\{(ok|bad|wait|tag):\s*([^{}]*?)\s*\}/g, "$2")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__|~~|`)/g, "")
    .trim();
}
