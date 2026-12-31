
export type LinkNode = {
  id: string;
  page: string;
  kind?: string;
  style?: string;
  size?: string;
  x: number;
  y: number;
  w: number;
  h: number;
};

export type ParsedHash = {
  page?: string;
  node?: string;
  nodes?: string[];
  v?: { x: number; y: number; zoom: number };
};

const SIZE_RANK: Record<string, number> = { s: 0, m: 1, l: 2, xl: 3, xxl: 4 };
const MAX_SECTION_NODES = 40;
const MAX_XXL_WHOLE_PAGE = 24;

export const isTitleNode = (n: Pick<LinkNode, "kind" | "style">): boolean => n.kind === "text" && n.style !== "note";

const rankOf = (n: Pick<LinkNode, "size">): number => SIZE_RANK[n.size ?? "m"] ?? 1;

/**
 * Returns the node IDs to fit in view when following a link to `nodeId`.
 * For a regular node (page, image, note, sketch, settings): returns `[nodeId]`.
 * For a Title node: returns `[titleId, ...nodesInThatSection]`, bounded below by the next
 * same-or-larger heading in the same column, and bounded horizontally when multi-column layouts exist.
 */
export function sectionNodes(allNodes: readonly LinkNode[], nodeId: string): string[] {
  const target = allNodes.find((n) => n.id === nodeId);
  if (!target || !isTitleNode(target)) return [nodeId];

  const onPage = allNodes.filter((n) => n.page === target.page);
  const rank = rankOf(target);
  const titles = onPage.filter(isTitleNode);

  // Detect a column boundary to the right (multi-column layouts put peer/larger headings at a much larger x
  // with a clear vertical gutter between columns).
  let colRight = Infinity;
  for (const h of titles) {
    if (h.id === target.id) continue;
    if (h.x <= target.x + Math.max(target.w, 400)) continue;
    if (h.y > target.y + target.h + 400 || h.y < target.y - 2400) continue;
    // Only treat as a separate column if no non-title node spans across the gutter into h.x.
    const bridged = onPage.some(
      (n) => !isTitleNode(n) && n.y >= target.y - 40 && n.y <= target.y + 2400 && n.x < h.x - 40 && n.x + n.w > h.x - 40,
    );
    if (!bridged) colRight = Math.min(colRight, h.x - 40);
  }

  // If the title itself sits in a non-leftmost column, don't pull nodes from columns to its left.
  const hasLeftColumn = titles.some(
    (h) => h.id !== target.id && h.x + 400 < target.x && h.y <= target.y + 400 && h.y >= target.y - 2400,
  );
  const colLeft = hasLeftColumn ? target.x - 160 : -Infinity;

  const sameColumn = (n: LinkNode) => n.x >= colLeft && n.x + Math.min(n.w * 0.25, 200) < colRight;

  // Next heading below `target` with size >= target's size ends this section.
  const nextStop = (minRank: number): number => {
    let yMax = Infinity;
    for (const h of titles) {
      if (h.id === target.id) continue;
      if (rankOf(h) < minRank) continue;
      if (h.y <= target.y + Math.max(20, target.h * 0.4)) continue;
      if (!sameColumn(h)) continue;
      if (h.y < yMax) yMax = h.y;
    }
    return yMax;
  };

  const collect = (yMax: number): LinkNode[] =>
    onPage
      .filter((n) => n.id !== target.id && n.y >= target.y - 40 && n.y < yMax - 30 && sameColumn(n))
      .sort((a, b) => a.y - b.y || a.x - b.x);

  let members = collect(nextStop(rank));

  // For a top-of-page XXL title on a huge board (> 24 items), frame the intro up to the first L/XL topic
  // instead of zooming out to microscopic scale over hundreds of nodes.
  if (rank === 4 && members.length + 1 > MAX_XXL_WHOLE_PAGE) {
    const firstTopic = collect(nextStop(2));
    if (firstTopic.length > 0 && firstTopic.length + 1 <= MAX_XXL_WHOLE_PAGE) {
      members = firstTopic;
    } else {
      members = members.slice(0, MAX_XXL_WHOLE_PAGE - 1);
    }
  } else if (members.length + 1 > MAX_SECTION_NODES) {
    members = members.slice(0, MAX_SECTION_NODES - 1);
  }

  return [target.id, ...members.map((n) => n.id)];
}

/** Parses `#page=…&node=…`, `#page=…&nodes=a,b`, or `#page=…&v=x,y,z` from a URL hash. */
export function parseBoardHash(hash: string): ParsedHash {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  if (!raw) return {};
  const params = new URLSearchParams(raw);
  const page = params.get("page") || undefined;
  const nodeRaw = params.get("node") || undefined;
  const node = nodeRaw && /^[\w-]+$/.test(nodeRaw) ? nodeRaw : undefined;
  const nodesRaw = params.get("nodes") || undefined;
  const nodes = nodesRaw
    ? nodesRaw
        .split(",")
        .map((s) => s.trim())
        .filter((s) => /^[\w-]+$/.test(s))
        .slice(0, 40)
    : undefined;
  let v: ParsedHash["v"];
  const vRaw = params.get("v");
  if (vRaw) {
    const parts = vRaw.split(",").map(Number);
    if (parts.length === 3 && parts.every(Number.isFinite) && parts[2] > 0 && parts[2] <= 20) {
      v = { x: parts[0], y: parts[1], zoom: parts[2] };
    }
  }
  return {
    ...(page ? { page } : {}),
    ...(node ? { node } : {}),
    ...(nodes?.length ? { nodes } : {}),
    ...(v ? { v } : {}),
  };
}

export function buildBoardLink(opts: {
  base: string;
  page?: string;
  includePage: boolean;
  node?: string;
  nodes?: readonly string[];
  viewport?: { x: number; y: number; zoom: number };
}): string {
  const parts: string[] = [];
  if (opts.includePage && opts.page) parts.push(`page=${encodeURIComponent(opts.page)}`);
  if (opts.node) {
    parts.push(`node=${encodeURIComponent(opts.node)}`);
  } else if (opts.nodes && opts.nodes.length === 1) {
    parts.push(`node=${encodeURIComponent(opts.nodes[0])}`);
  } else if (opts.nodes && opts.nodes.length > 1) {
    parts.push(`nodes=${opts.nodes.slice(0, 40).map(encodeURIComponent).join(",")}`);
  } else if (opts.viewport) {
    const x = Math.round(opts.viewport.x);
    const y = Math.round(opts.viewport.y);
    const z = Math.round(opts.viewport.zoom * 1000) / 1000;
    parts.push(`v=${x},${y},${z}`);
  }
  return parts.length ? `${opts.base}#${parts.join("&")}` : opts.base;
}

export type CopyLinkMode = "auto" | "local";

export type BoardLinkTarget =
  | { type: "node"; id: string; isSection?: boolean }
  | { type: "nodes"; ids: readonly string[] }
  | { type: "viewport"; viewport: { x: number; y: number; zoom: number } };

export type ResolvedBoardLink = { url: string; label: string };

/** The link to copy for a node, a section, several nodes or the view, and the words that say so. */
export function resolveBoardLink(opts: { localBase: string; page: string; includePageLocal: boolean; isLocalHost: boolean; target: BoardLinkTarget; mode?: CopyLinkMode }): ResolvedBoardLink {
  const { target } = opts;
  const url = buildBoardLink({
    base: opts.localBase.split("#")[0],
    page: opts.page,
    includePage: opts.includePageLocal,
    ...(target.type === "node" ? { node: target.id } : target.type === "nodes" ? { nodes: target.ids } : { viewport: target.viewport }),
  });
  const what = target.type === "nodes" ? `link to ${target.ids.length} items` : target.type === "viewport" ? "link to this view" : target.isSection ? "link to section" : "link";
  return { url, label: `${what[0].toUpperCase()}${what.slice(1)} copied` };
}
