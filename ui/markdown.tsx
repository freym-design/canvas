// Draws the Markdown of a note or a caption (src/markdown.ts parses it) as React elements:
// never HTML from the text, links only http(s), mailto or a project file.
import { Fragment, memo, useContext, useMemo, type ReactNode } from "react";
import { leadPill, parseInline, parseMarkdown, type Block, type Inline } from "../src/markdown";
import { BoardCtx } from "./ctx";
import { boardTarget, LinkContext, type LinkWorld } from "./LinkedText";

type Resolve = (href: string, rel: boolean) => string;

function fileName(src?: string): string | undefined {
  return src ? decodeURIComponent(src.split(/[?#]/)[0].split("/").pop() || "") || undefined : undefined;
}

function boardLinkOf(world: LinkWorld | null, raw: string) {
  if (!world) return null;
  const trimmed = raw.trim();
  const to = /^https?:\/\//i.test(trimmed) || trimmed.startsWith("#") ? boardTarget(trimmed) : null;
  if (to) {
    if (world.own && !world.own(trimmed, Boolean(to.node))) return null;
    const node = to.node ? world.nodes.find((n) => n.id === to.node) : undefined;
    const page = world.pages.find((p) => p.id === (node?.page ?? to.page));
    if (node) {
      const label = node.title?.split("\n")[0].trim() || fileName(node.src) || node.id;
      return { to: { node: node.id }, label, title: page ? `${label} · ${page.title}` : label, href: trimmed, isId: false };
    }
    if (!to.node && page) {
      return { to: { page: page.id }, label: page.title, title: page.title, href: trimmed, isId: false };
    }
    return null;
  }
  if (/^n_[a-z0-9_-]+$/i.test(trimmed)) {
    const node = world.nodes.find((n) => n.id === trimmed);
    if (node) {
      const page = world.pages.find((p) => p.id === node.page);
      const label = node.title?.split("\n")[0].trim() || fileName(node.src) || node.id;
      return { to: { node: node.id }, label, title: page ? `${label} · ${page.title}` : label, href: `#node=${node.id}`, isId: true };
    }
  }
  return null;
}

function inline(nodes: Inline[], resolve: Resolve, world: LinkWorld | null): ReactNode[] {
  return nodes.map((n, k) => {
    switch (n.t) {
      case "text":
        return <Fragment key={k}>{n.v}</Fragment>;
      case "br":
        return <br key={k} />;
      case "code": {
        const hit = boardLinkOf(world, n.v);
        if (hit && world) {
          return (
            <a
              key={k}
              className="nodrag bd-c-link"
              href={hit.href}
              title={hit.title}
              onClick={(e) => {
                if (e.metaKey || e.ctrlKey || e.shiftKey) return;
                e.preventDefault();
                e.stopPropagation();
                world.go(hit.to);
              }}
            >
              {hit.isId ? <code>{n.v}</code> : hit.label}
            </a>
          );
        }
        return <code key={k}>{n.v}</code>;
      }
      case "b":
        return <strong key={k}>{inline(n.c, resolve, world)}</strong>;
      case "i":
        return <em key={k}>{inline(n.c, resolve, world)}</em>;
      case "s":
        return <s key={k}>{inline(n.c, resolve, world)}</s>;
      case "pill":
        return (
          <span key={k} className={`bd-pill ${n.tone}`}>
            {n.v}
          </span>
        );
      case "a": {
        const href = resolve(n.href, n.rel);
        const hit = !n.rel ? boardLinkOf(world, href) : null;
        if (hit && world) {
          const isBareUrl = n.c.length === 1 && n.c[0].t === "text" && n.c[0].v === n.href;
          return (
            <a
              key={k}
              className="nodrag bd-c-link"
              href={href}
              title={hit.title}
              onClick={(e) => {
                if (e.metaKey || e.ctrlKey || e.shiftKey) return;
                e.preventDefault();
                e.stopPropagation();
                world.go(hit.to);
              }}
            >
              {isBareUrl ? hit.label : inline(n.c, resolve, world)}
            </a>
          );
        }
        return (
          <a key={k} className="nodrag" href={href} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>
            {inline(n.c, resolve, world)}
          </a>
        );
      }
    }
  });
}

function block(b: Block, k: number, resolve: Resolve, world: LinkWorld | null): ReactNode {
  switch (b.t) {
    case "h": {
      const H = (`h${b.level}` as "h1" | "h2" | "h3");
      return <H key={k}>{inline(b.c, resolve, world)}</H>;
    }
    case "p":
      return <p key={k}>{inline(b.c, resolve, world)}</p>;
    case "pre":
      return (
        <pre key={k}>
          <code>{b.v}</code>
        </pre>
      );
    case "hr":
      return <hr key={k} />;
    case "quote":
      return <blockquote key={k}>{b.c.map((x, j) => block(x, j, resolve, world))}</blockquote>;
    case "list": {
      const items = b.items.map((it, j) => (
        <li key={j} className={it.check !== undefined ? `task${it.check ? " done" : ""}` : undefined}>
          {it.check !== undefined && <span className="bd-check">{it.check ? "☑" : "☐"}</span>}
          {it.c.map((x, m) => block(x, m, resolve, world))}
        </li>
      ));
      return b.ordered ? (
        <ol key={k} start={b.start !== 1 ? b.start : undefined}>
          {items}
        </ol>
      ) : (
        <ul key={k}>{items}</ul>
      );
    }
    case "table":
      return (
        <table key={k}>
          <thead>
            <tr>
              {b.head.map((c, j) => (
                <th key={j} style={b.align[j] ? { textAlign: ({ l: "left", c: "center", r: "right" } as const)[b.align[j]!] } : undefined}>
                  {inline(c, resolve, world)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {b.rows.map((r, i) => (
              <tr key={i}>
                {r.map((c, j) => (
                  <td key={j} style={b.align[j] ? { textAlign: ({ l: "left", c: "center", r: "right" } as const)[b.align[j]!] } : undefined}>
                    {inline(c, resolve, world)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      );
  }
}

/** A relative link is a project file: it opens from the files origin, as a page node does. */
function useResolve(): Resolve {
  const { artifactBase } = useContext(BoardCtx);
  return useMemo(
    () => (href: string, rel: boolean) => (rel ? `${artifactBase}/${href.replace(/^\.?\/+/, "").split("/").map(encodeURIComponent).join("/")}` : href),
    [artifactBase],
  );
}

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  const resolve = useResolve();
  const world = useContext(LinkContext);
  const tree = useMemo(() => parseMarkdown(text), [text]);
  return <div className="bd-md">{tree.map((b, k) => block(b, k, resolve, world))}</div>;
});

/** One run of inline marks (a caption): bold, code, pills, links. */
export const MdInline = memo(function MdInline({ text }: { text: string }) {
  const resolve = useResolve();
  const world = useContext(LinkContext);
  const tree = useMemo(() => parseInline(text), [text]);
  // The first pill is the node's status (.bd-status keeps its size on the screen when the board is small).
  const status = leadPill(tree);
  if (!status) return <>{inline(tree, resolve, world)}</>;
  return (
    <>
      <span className={`bd-pill bd-status ${status.tone}`}>{status.v}</span>
      {inline(tree.slice(1), resolve, world)}
    </>
  );
});
