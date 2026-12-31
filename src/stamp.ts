/**
 * Source stamps for the canvas Edit tool.
 *
 * The frame copy of a page (never the file, never a tab) gets `data-freym-at="<offset>"` on every
 * element that has a start tag in the source: the offset of that `<` in the file text (JS string
 * units of a utf8 read, a BOM included). A block picked in the live page then has one exact place
 * in the file, as in Web Visual Editor (urin/vscode-web-visual-editor). Elements the parser makes
 * up (tbody, an omitted html/head/body) and elements a script makes have no stamp.
 */
import { parse } from "parse5";

export const STAMP_ATTR = "data-freym-at";

export type SourceTag = {
  /** Offset of the `<` of the start tag. */
  at: number;
  /** Offset just after the start tag's `>`. */
  end: number;
  /** As the parser names it (lower case for HTML, camelCase for some SVG tags). */
  tag: string;
  /** Each attribute: its decoded value and the span of `name="value"` in the source. */
  attrs: { name: string; value: string; start: number; end: number }[];
};

type Loc = { startOffset: number; endOffset: number };
type P5Node = {
  tagName?: string;
  attrs?: { name: string; value: string }[];
  childNodes?: P5Node[];
  content?: P5Node;
  sourceCodeLocation?: { startTag?: Loc & { attrs?: Record<string, Loc> } } | null;
};

/** Every element with a start tag in the source, in source order. */
export function sourceTags(text: string): SourceTag[] {
  const doc = parse(text, { sourceCodeLocationInfo: true }) as unknown as P5Node;
  const out: SourceTag[] = [];
  const stack: P5Node[] = [doc];
  while (stack.length) {
    const n = stack.pop()!;
    const st = n.sourceCodeLocation?.startTag;
    if (n.tagName && st) {
      out.push({
        at: st.startOffset,
        end: st.endOffset,
        tag: n.tagName,
        attrs: (n.attrs ?? []).flatMap((a) => {
          const l = st.attrs?.[a.name];
          return l ? [{ name: a.name, value: a.value, start: l.startOffset, end: l.endOffset }] : [];
        }),
      });
    }
    const kids = n.childNodes ?? [];
    for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
  }
  return out.sort((a, b) => a.at - b.at);
}

/** The offset just after the tag name of the start tag at `at`, or -1 if the source there is not `<tag`. */
export function afterTagName(text: string, at: number, tag: string): number {
  if (text[at] !== "<") return -1;
  const name = text.slice(at + 1, at + 1 + tag.length);
  if (name.toLowerCase() !== tag.toLowerCase()) return -1;
  const next = text[at + 1 + tag.length];
  if (next !== undefined && !/[\s/>]/.test(next)) return -1;
  return at + 1 + tag.length;
}

/**
 * The frame copy: each source start tag gets the stamp right after its name. If any offset does
 * not point at `<tag` (a parser surprise), the copy goes without stamps: the Edit tool then says
 * the page cannot be edited, and nothing is ever written at a wrong place.
 */
export function stampHtml(text: string): { html: string; stamped: boolean } {
  let tags: SourceTag[];
  try {
    tags = sourceTags(text);
  } catch {
    return { html: text, stamped: false };
  }
  const parts: string[] = [];
  let last = 0;
  for (const t of tags) {
    const i = afterTagName(text, t.at, t.tag);
    if (i < 0) return { html: text, stamped: false };
    parts.push(text.slice(last, i), ` ${STAMP_ATTR}="${t.at}"`);
    last = i;
  }
  parts.push(text.slice(last));
  return { html: parts.join(""), stamped: tags.length > 0 };
}

/** A text node of the source: its decoded words, the span of its source, its parent's tag. */
export type SourceText = { value: string; start: number; end: number; parent: string };

type P5Any = P5Node & { nodeName?: string; value?: string; parentNode?: P5Any; sourceCodeLocation?: (Loc & { startTag?: Loc }) | null };

/**
 * The words of the element whose start tag is at `at`: its text nodes in order, each whose parent
 * has a start tag in the source (the frame script reads the same ones: a parent with a stamp).
 * Null when no element starts there.
 */
export function textsAt(text: string, at: number): { tag: string; texts: SourceText[] } | null {
  const doc = parse(text, { sourceCodeLocationInfo: true }) as unknown as P5Any;
  let el: P5Any | null = null;
  const stack: P5Any[] = [doc];
  while (stack.length && !el) {
    const n = stack.pop()!;
    if (n.tagName && n.sourceCodeLocation?.startTag?.startOffset === at) el = n;
    for (const k of (n.childNodes ?? []) as P5Any[]) stack.push(k);
  }
  if (!el) return null;
  const texts: SourceText[] = [];
  const walk = (n: P5Any) => {
    for (const k of (n.childNodes ?? []) as P5Any[]) {
      if (k.nodeName === "#text") {
        const loc = k.sourceCodeLocation;
        if (loc && n.sourceCodeLocation?.startTag) texts.push({ value: k.value ?? "", start: loc.startOffset, end: loc.endOffset, parent: n.tagName ?? "" });
      } else if (k.tagName) walk(k);
    }
  };
  walk(el);
  return { tag: el.tagName ?? "", texts };
}

/** An element of the source: its whole span, where its end tag starts (null: none in the source), its parent. */
export type SourceEl = {
  at: number;
  /** The end of the element in the source (after its end tag, or where the parser closed it). */
  end: number;
  tag: string;
  /** The offset of `</tag>` (null: no end tag in the source). */
  close: number | null;
  /** The parent's start tag offset (null: a parent the parser made up, as an omitted body). */
  parent: number | null;
  parentTag: string;
  /** An element of SVG or MathML (not HTML). */
  foreign: boolean;
};

type P5El = P5Node & { namespaceURI?: string; sourceCodeLocation?: (Loc & { startTag?: Loc; endTag?: Loc }) | null };

/**
 * Every element with a start tag in the source, in source order, with its span and its parent; and
 * where the body and html elements end (they may have no tags in the source).
 */
export function sourceEls(text: string): { els: SourceEl[]; body: { at: number | null; close: number | null } | null; htmlClose: number | null } {
  const doc = parse(text, { sourceCodeLocationInfo: true }) as unknown as P5El;
  const els: SourceEl[] = [];
  let body: { at: number | null; close: number | null } | null = null;
  let htmlClose: number | null = null;
  const walk = (n: P5El, parent: P5El | null) => {
    const loc = n.sourceCodeLocation;
    if (n.tagName === "body" && !body) body = { at: loc?.startTag?.startOffset ?? null, close: loc?.endTag?.startOffset ?? null };
    if (n.tagName === "html" && htmlClose == null) htmlClose = loc?.endTag?.startOffset ?? null;
    if (n.tagName && loc?.startTag)
      els.push({
        at: loc.startTag.startOffset,
        end: loc.endOffset,
        tag: n.tagName,
        close: loc.endTag?.startOffset ?? null,
        parent: parent?.sourceCodeLocation?.startTag?.startOffset ?? null,
        parentTag: parent?.tagName ?? "",
        foreign: Boolean(n.namespaceURI && n.namespaceURI !== "http://www.w3.org/1999/xhtml"),
      });
    for (const k of (n.childNodes ?? []) as P5El[]) walk(k, n.tagName ? n : parent);
  };
  walk(doc, null);
  return { els: els.sort((a, b) => a.at - b.at), body, htmlClose };
}
