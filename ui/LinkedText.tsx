// Links in comment words: an agent's reply often holds `freym link` lines
// (http://<project>.localhost:4470/#page=P&node=N). Such a link shows as the node's title (else the page's
// title) and a press shows that node on this canvas, as the link would. Any other web address is a plain
// link that opens in a new tab. Words only: never HTML from the comment.
import { createContext, useContext, type ReactNode } from "react";
import type { BoardNode, Page } from "./api";

export type LinkWorld = {
  nodes: BoardNode[];
  pages: Page[];
  /** Show a node (its page, a fit, a blink), or open a page. */
  go: (to: { node?: string; page?: string }) => void;
  /** Words on the canvas: does this address open this board (`ownBoard`)? With no answer here, each known id is this board's. */
  own?: (url: string, node: boolean) => boolean;
};

export const LinkContext = createContext<LinkWorld | null>(null);

const URL_RE = /https?:\/\/[^\s<>()"«»]+/g;

export function boardTarget(url: string): { node?: string; page?: string } | null {
  const hash = url.split("#")[1];
  if (!hash) return null;
  const node = /(?:^|&)node=([\w-]+)/.exec(hash)?.[1];
  const raw = /(?:^|&)page=([^&]+)/.exec(hash)?.[1];
  let page: string | undefined;
  try {
    page = raw ? decodeURIComponent(raw) : undefined;
  } catch {
    page = raw;
  }
  return node || page ? { node, page } : null;
}

export function ownBoard(url: string, slug: string | undefined, node: boolean, here = location.href): boolean {
  let u: URL, tab: URL;
  try {
    tab = new URL(here);
    u = new URL(url, tab);
  } catch {
    return false;
  }
  if (u.origin === tab.origin && u.pathname === tab.pathname) return true;
  if (u.hostname === "localhost" || u.hostname.endsWith(".localhost")) return node || !slug || u.hostname === `${slug}.localhost`;
  return node && /^\/p\/[\w-]+\/?$/.test(u.pathname); // the remote form of `freym link`
}

function fileName(src?: string): string | undefined {
  return src ? decodeURIComponent(src.split(/[?#]/)[0].split("/").pop() || "") || undefined : undefined;
}

export function LinkedText({ text }: { text: string }) {
  const world = useContext(LinkContext);
  const out: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(URL_RE)) {
    let url = m[0];
    // A dot, comma or colon at the end closes the sentence, not the address.
    const tail = /[.,;:!?…]+$/.exec(url)?.[0] ?? "";
    if (tail) url = url.slice(0, -tail.length);
    const start = m.index!;
    if (start > last) out.push(text.slice(last, start));
    const to = world ? boardTarget(url) : null;
    const node = to?.node ? world!.nodes.find((n) => n.id === to.node) : undefined;
    const page = world?.pages.find((p) => p.id === (node?.page ?? to?.page));
    if (to && world && (node || (!to.node && page))) {
      const label = node ? node.title?.split("\n")[0].trim() || fileName(node.src) || node.id : page!.title;
      out.push(
        <a
          key={start}
          className="bd-c-link"
          href={url}
          title={page && node ? `${label} · ${page.title}` : label}
          onClick={(e) => {
            if (e.metaKey || e.ctrlKey || e.shiftKey) return; // a new tab: as any link
            e.preventDefault();
            world.go(node ? { node: node.id } : { page: page!.id });
          }}
        >
          {label}
        </a>,
      );
    } else if (to?.node && world) {
      // A node that is gone (or on another project's board): its id, not a long address.
      out.push(
        <a key={start} className="bd-c-link gone" href={url} target="_blank" rel="noreferrer" title={url}>
          {to.node}
        </a>,
      );
    } else {
      out.push(
        <a key={start} className="bd-c-link" href={url} target="_blank" rel="noreferrer">
          {url.replace(/^https?:\/\//, "").replace(/\/$/, "")}
        </a>,
      );
    }
    if (tail) out.push(tail);
    last = start + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return <>{out}</>;
}
