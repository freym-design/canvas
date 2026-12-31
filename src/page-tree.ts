
export type TreePage = { id: string; archived?: true; folder?: string };
export type TreeFolder = { id: string };
export type TreeItem = { kind: "page"; id: string } | { kind: "folder"; id: string };

export const pageKey = (id: string): string => `page:${id}`;
export const folderKey = (id: string): string => `folder:${id}`;

/**
 * Default mixed top-level order when `board.pageOrder` is absent:
 * root active pages and first-seen non-empty folders in `pages` order, followed by empty folders in `folders` order.
 */
export function defaultTopOrder(pages: readonly TreePage[], folders: readonly TreeFolder[]): string[] {
  const folderIds = new Set(folders.map((f) => f.id));
  const seenFolders = new Set<string>();
  const out: string[] = [];
  for (const p of pages) {
    if (p.archived) continue;
    if (!p.folder || !folderIds.has(p.folder)) {
      out.push(pageKey(p.id));
    } else if (!seenFolders.has(p.folder)) {
      seenFolders.add(p.folder);
      out.push(folderKey(p.folder));
    }
  }
  for (const f of folders) {
    if (!seenFolders.has(f.id)) out.push(folderKey(f.id));
  }
  return out;
}

/**
 * Clean a stored `pageOrder` against current `pages` and `folders`:
 * strips stale/archived/nested entries, deduplicates, and appends any missing root pages or folders.
 * Returns `undefined` when there are no folders or `rawOrder` is empty/absent.
 */
export function normalizePageOrder(pages: readonly TreePage[], folders: readonly TreeFolder[], rawOrder?: unknown): string[] | undefined {
  if (!folders.length || !Array.isArray(rawOrder) || !rawOrder.length) return undefined;
  const folderIds = new Set(folders.map((f) => f.id));
  const rootPageIds = new Set(pages.filter((p) => !p.archived && (!p.folder || !folderIds.has(p.folder))).map((p) => p.id));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of rawOrder) {
    if (typeof entry !== "string" || seen.has(entry)) continue;
    if (entry.startsWith("folder:")) {
      const fid = entry.slice(7);
      if (folderIds.has(fid)) {
        seen.add(entry);
        out.push(entry);
      }
    } else if (entry.startsWith("page:")) {
      const pid = entry.slice(5);
      if (rootPageIds.has(pid)) {
        seen.add(entry);
        out.push(entry);
      }
    }
  }
  if (!out.length) return undefined;
  for (const k of defaultTopOrder(pages, folders)) {
    if (!seen.has(k)) {
      seen.add(k);
      out.push(k);
    }
  }
  return out;
}

/** Resolved ordered top-level items (root active pages + folders) to render and hit-test against. */
export function resolveTopOrder(pages: readonly TreePage[], folders: readonly TreeFolder[], pageOrder?: readonly string[]): TreeItem[] {
  const keys = normalizePageOrder(pages, folders, pageOrder) ?? defaultTopOrder(pages, folders);
  const out: TreeItem[] = [];
  for (const k of keys) {
    if (k.startsWith("folder:")) out.push({ kind: "folder", id: k.slice(7) });
    else if (k.startsWith("page:")) out.push({ kind: "page", id: k.slice(5) });
  }
  return out;
}

/**
 * Reorder active `pages` (leaving archived pages in their exact slots) and `folders` to match `order`.
 * Keeps every folder's active pages grouped contiguously in their existing relative order.
 */
export function applyTopOrderToLists<P extends TreePage, F extends TreeFolder>(
  pages: readonly P[],
  folders: readonly F[],
  order: readonly string[],
): { pages: P[]; folders: F[] } {
  const folderById = new Map(folders.map((f) => [f.id, f]));
  const pageById = new Map(pages.map((p) => [p.id, p]));
  const kidsByFolder = new Map<string, P[]>();
  for (const f of folders) kidsByFolder.set(f.id, []);
  for (const p of pages) {
    if (!p.archived && p.folder && kidsByFolder.has(p.folder)) {
      kidsByFolder.get(p.folder)!.push(p);
    }
  }
  const orderedFolders: F[] = [];
  const seenFolders = new Set<string>();
  const activeOrdered: P[] = [];
  const seenPages = new Set<string>();
  for (const key of order) {
    if (key.startsWith("folder:")) {
      const fid = key.slice(7);
      const f = folderById.get(fid);
      if (f && !seenFolders.has(fid)) {
        seenFolders.add(fid);
        orderedFolders.push(f);
        for (const p of kidsByFolder.get(fid) ?? []) {
          if (!seenPages.has(p.id)) {
            seenPages.add(p.id);
            activeOrdered.push(p);
          }
        }
      }
    } else if (key.startsWith("page:")) {
      const pid = key.slice(5);
      const p = pageById.get(pid);
      if (p && !p.archived && !p.folder && !seenPages.has(pid)) {
        seenPages.add(pid);
        activeOrdered.push(p);
      }
    }
  }
  for (const f of folders) {
    if (!seenFolders.has(f.id)) orderedFolders.push(f);
  }
  for (const p of pages) {
    if (!p.archived && !seenPages.has(p.id)) activeOrdered.push(p);
  }
  let ai = 0;
  const nextPages = pages.map((p) => (p.archived ? p : activeOrdered[ai++]));
  return { pages: nextPages, folders: orderedFolders };
}
