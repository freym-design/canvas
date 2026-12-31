// «Make default» and «Clone with these settings» of a settings node (src/settings.ts). The canvas
// sends names and values only; the page's own block (read again from the file) says what each may
// be, so nothing the canvas sends reaches the page's CSS unchecked. One write per press, one undo
// step on the page's file (the same .board/edits/ steps as the Edit tool).
import fs from "node:fs";
import { apply, hasSrc, readBoard, settingsOf, type BoardNode } from "./store.js";
import { EditError, oneAtATime, pushStep, target } from "./handedit.js";
import { nodeHtmlFile, sha, writeInPlace } from "./nodefile.js";
import { captionFor, cleanValues, readDecl, saveDefaults, type Decl } from "./settings.js";
import { BoardError } from "./errors.js";
import { isUrl } from "./paths.js";

type Req = { node?: unknown; sha?: unknown; values?: unknown; x?: unknown; y?: unknown };

/** The page's declaration and its text now (sha checked against what the canvas showed). */
function readPage(file: string, shown: unknown): { text: string; decl: Decl } {
  const text = fs.readFileSync(file, "utf8");
  if (typeof shown === "string" && sha(text) !== shown) throw new EditError("the page changed since its settings were shown (they reload)", 409);
  const decl = readDecl(text);
  if (!decl) throw new EditError("the page has no settings block it can read (`freym settings check` says why)", 409);
  return { text, decl };
}


/** «Make default»: the values become the page's defaults. */
export async function saveSettings(root: string, req: Req): Promise<{ ok: true; sha: string; changed: string[] }> {
  if (typeof req.sha !== "string" || !/^[0-9a-f]{64}$/.test(req.sha)) throw new EditError("sha must be the page's sha", 400);
  const file = target(root, req.node);
  return oneAtATime(file, () => {
    const { text, decl } = readPage(file, req.sha);
    const r = saveDefaults(text, cleanValues(decl, req.values));
    if (!r || !r.changed.length) return { ok: true as const, sha: sha(text), changed: [] };
    writeInPlace(file, r.text);
    const afterSha = sha(r.text);
    pushStep(root, file, { kind: "settings", at: 0, before: text, after: r.text, beforeSha: sha(text), afterSha, time: new Date().toISOString() });
    return { ok: true as const, sha: afterSha, changed: r.changed };
  });
}

/**
 * «Clone with these settings»: the SAME file, as «Clone at width», with
 * its own values on the node (`preset`: every param the page declares, the clone's look fixed), and a caption that
 * names the values that differ. One write. An edit of the file reaches every clone. No wire, no settings node.
 */
export async function cloneSettings(root: string, req: Req & { nodes?: unknown }) {
  // Several pages of one settings node: one clone of each, in one write and one undo step.
  const many = Array.isArray(req.nodes) ? (req.nodes as { node?: unknown; sha?: unknown }[]) : [{ node: req.node, sha: req.sha }];
  if (!many.length || many.length > 12) throw new EditError("clone takes 1 to 12 pages", 400);
  const from: BoardNode[] = [];
  const items = many.map((m) => {
    const c = cloneOf(root, m, req.values);
    from.push(c.from);
    return c.item;
  });
  const at = typeof req.x === "number" && typeof req.y === "number" ? { x: req.x, y: req.y } : null;
  if (at) Object.assign(items[0], at);
  else if (from.length > 1) {
    const off = freeBeside(readBoard(root).nodes, from);
    if (off) items.forEach((it, i) => Object.assign(it, { x: from[i].x + off.x, y: from[i].y + off.y }));
  }
  const r = await apply(root, { op: "copy", same: true, items });
  const nodes = r.nodes ?? [];
  if (!nodes.length) throw new BoardError("the page could not be cloned", 3);
  return { ok: true as const, node: nodes[0], nodes, board: r.board, settings: settingsOf(r.board, from[0].id) };
}

/** The clone of one page: the same file, every param's value now (`preset`), a caption that names what differs. */
function cloneOf(root: string, req: Req, asked: unknown) {
  if (typeof req.sha !== "string" || !/^[0-9a-f]{64}$/.test(req.sha)) throw new EditError("sha must be the page's sha", 400);
  const from = readBoard(root).nodes.find((n) => n.id === req.node)!;
  const decl = readPage(target(root, req.node), req.sha).decl;
  const values = cleanValues(decl, asked);
  // Over what this node shows now: a clone of a clone keeps its own values where the canvas sent none.
  const own = from.preset ? cleanValues(decl, from.preset) : {};
  const preset = Object.fromEntries(Object.entries(decl.params).map(([k, p]) => [k, k in values ? values[k] : k in own ? own[k] : p.default]));
  return { from, item: { id: from.id, preset, caption: captionFor(decl, values, from.title), title: `${from.title} · copy` } as { id: string; x?: number; y?: number } };
}

/** Where the clones of a group go, all in the same step from their pages: right of the group, else under it. */
function freeBeside(nodes: BoardNode[], group: BoardNode[]): { x: number; y: number } | null {
  const GAP = 80;
  const page = nodes.filter((n) => n.page === group[0].page);
  const w = Math.max(...group.map((n) => n.x + n.w)) - Math.min(...group.map((n) => n.x)) + GAP;
  const h = Math.max(...group.map((n) => n.y + n.h)) - Math.min(...group.map((n) => n.y)) + GAP * 2; // the names over them, the captions under them
  const free = (dx: number, dy: number) =>
    group.every((g) => !page.some((n) => n.x < g.x + dx + g.w + GAP / 2 && g.x + dx - GAP / 2 < n.x + n.w && n.y < g.y + dy + g.h + GAP && g.y + dy - GAP < n.y + n.h));
  for (let i = 1; i <= 4; i++) if (free(w * i, 0)) return { x: w * i, y: 0 };
  for (let i = 1; i <= 4; i++) if (free(0, h * i)) return { x: 0, y: h * i };
  return null;
}

/** What a page node declares now; null: nothing it can read (no block, no file, a picture). Never a hidden file or a link out of the folder. */
export function declOfNode(root: string, n: BoardNode | undefined): Decl | null {
  if (!n || !hasSrc(n)) return null;
  if (isUrl(n.src)) return null;
  try {
    const r = nodeHtmlFile(root, n);
    return "reason" in r ? null : readDecl(fs.readFileSync(r.file, "utf8"));
  } catch {
    return null;
  }
}

/** GET /api/settings?node=<page id>: the page's declaration (null when it has none) and its sha. */
export function settingsInfo(root: string, node: unknown): { ok: true; decl: Decl | null; sha: string } {
  const file = target(root, node);
  const text = fs.readFileSync(file, "utf8");
  return { ok: true, decl: readDecl(text), sha: sha(text) };
}
