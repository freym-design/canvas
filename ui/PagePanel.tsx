import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { sendOp, type Board, type OpResult, type Page, type PageFolder } from "./api";
import { resolveTopOrder } from "../src/page-tree";
import { copyText } from "./clip";
import { BoardCtx } from "./ctx";
import { composing } from "./keys";
import { Add, ChevronRight, Home, More } from "./icons";
import { Spinner } from "./Activity";
import { ASK_LABEL, AskMark } from "./AskMark";
import { ProjectChip } from "./ProjectChip";
import { ProjectPanel } from "./ProjectPanel";
import { IconButton } from "./parts";
/** A phone-size screen: the page list folds into a pill (see the top of this file). */
const NARROW = "(max-width: 720px)";
export function useNarrow(): boolean {
  const [on, setOn] = useState(() => window.matchMedia(NARROW).matches);
  useEffect(() => {
    const m = window.matchMedia(NARROW);
    const f = () => setOn(m.matches);
    m.addEventListener("change", f);
    return () => m.removeEventListener("change", f);
  }, []);
  return on;
}

/** A press that moves less than this is a click (open, double-click to rename), not a drag. */
const DRAG_PX = 4;

/** A per-viewer switch in localStorage ("1" = on); a private window keeps it for this tab only. */
const readFlag = (key: string) => {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
};
const writeFlag = (key: string, on: boolean) => {
  try {
    if (on) localStorage.setItem(key, "1");
    else localStorage.removeItem(key);
  } catch {
    /* private mode: this tab only */
  }
};
const readFolderOpen = (key: string): Record<string, boolean> => {
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, boolean>) : {};
  } catch {
    return {};
  }
};
const writeFolderOpen = (key: string, map: Record<string, boolean>) => {
  try {
    localStorage.setItem(key, JSON.stringify(map));
  } catch {
    /* private mode */
  }
};

function FolderIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1" strokeLinejoin="round" aria-hidden="true">
      <path d="M2 4.5A1.3 1.3 0 0 1 3.3 3.2h2.7l1.2 1.4h5.5A1.3 1.3 0 0 1 14 5.9v5.5a1.3 1.3 0 0 1-1.3 1.3H3.3A1.3 1.3 0 0 1 2 11.4V4.5Z" />
    </svg>
  );
}
function NewFolderIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1" strokeLinejoin="round" aria-hidden="true">
      <path d="M2 4.5A1.3 1.3 0 0 1 3.3 3.2h2.6l1.2 1.4h5.6A1.3 1.3 0 0 1 14 5.9v5.5a1.3 1.3 0 0 1-1.3 1.3H3.3A1.3 1.3 0 0 1 2 11.4V4.5Z" />
      <path d="M8 7v3.2M6.4 8.6h3.2" strokeLinecap="round" />
    </svg>
  );
}

export type PageNotes = { open: number; working: number; asks: number; fresh: number };

/** The open comments of a page or a folder. A question from the agent comes first («?»), then the work (a spinner). */
export function PageCount({ open, working, asks, where = "here" }: { open: number; working: number; asks: number; where?: string }) {
  const title = asks ? (asks === 1 ? ASK_LABEL : `${asks} questions from the agent`) : working ? `The agent is working ${where}` : `Open comments${where === "here" ? "" : ` ${where}`}`;
  return (
    <span className={`bd-page-count${asks || working ? " working" : ""}`} title={title}>
      {asks ? <AskMark /> : working ? <Spinner /> : null}
      {open}
    </span>
  );
}

export function PagePanel({
  project,
  board,
  page,
  notes,
  onOpen,
  onBoard,
  home,
  folder,
  chip,
  folded: controlledFolded,
  onFold,
  onArchived,
}: {
  project: string;
  board: Board;
  page: string;
  notes: Record<string, PageNotes>;
  onOpen: (id: string, fresh?: Board) => void;
  /** The board an op answered with: shown at once, before the SSE update comes. */
  onBoard: (fresh: Board) => void;
  /** The hub with every project: on a phone, the first row of the dropped list («All projects»). */
  home?: string | null;
  /** Link to this project's Overview page (/p/<slug>) showing folders & page cards. */
  folder?: string;
  /** The project chip's live dot and its hover line. */
  chip: { live: boolean; title: string };
  /** Optional controlled fold state (ui/App.tsx keeps it). */
  folded?: boolean;
  onFold?: (on: boolean) => void;
  /** The archived pages and their switch, for the settings window: this list keeps the state. */
  onArchived?: (a: { n: number; on: boolean; toggle: () => void }) => void;
}) {
  const { notSaved } = useContext(BoardCtx);
  /** The page or folder whose name is open, and the name it opened with. `back`: a name the board did not take. */
  const [renaming, setRenaming] = useState<{ kind: "page" | "folder"; id: string; opened: string; back?: true } | null>(null);
  const renamingNow = useRef(renaming);
  renamingNow.current = renaming;
  const [draft, setDraft] = useState("");
  /** "…" on a page row. */
  const [menu, setMenu] = useState<{ page: string; top: number; left: number } | null>(null);
  /** "…" on a folder row. */
  const [folderMenu, setFolderMenu] = useState<{ folder: string; top: number; left: number } | null>(null);
  /** "…" on the «Pages» line: the project's settings (the Mac: a panel beside the list at this place). */
  const [more, setMore] = useState<{ top: number; left: number } | null>(null);
  const openArchived = Boolean(board.pages.find((p) => p.id === page)?.archived);
  const archivedKey = `board:pages-archived:${project}`;
  const foldedKey = `board:pages-folded:${project}`;
  const foldersOpenKey = `board:folders-open:${project}`;
  const [showArchived, setShowArchived] = useState(() => readFlag(archivedKey) || openArchived);
  /** Not a phone: the list is folded into the name pill. */
  const [innerFolded, setInnerFolded] = useState(() => readFlag(foldedKey));
  const folded = controlledFolded ?? innerFolded;
  const [openFolders, setOpenFolders] = useState<Record<string, boolean>>(() => readFolderOpen(foldersOpenKey));
  const [drag, setDrag] = useState<Drag | null>(null);
  /** The order after a drop, until the board with it comes back (so the row does not jump back). */
  const listRef = useRef<HTMLDivElement>(null);
  const narrow = useNarrow();
  /** On a phone: the list is open (else only the pill shows). */
  const [unfolded, setUnfolded] = useState(false);
  /** On a phone, while a finger slides from the pill: the row under it. */
  const [over, setOver] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  // A tap outside the open list, or Esc, folds it. Not while a menu or the share panel is open:
  // they lie outside the list (portals) and need the list to stay.
  useEffect(() => {
    if (!narrow || !unfolded || menu || folderMenu || more) return;
    const down = (e: PointerEvent) => {
      if (!panelRef.current?.contains(e.target as Node)) setUnfolded(false);
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && setUnfolded(false);
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("keydown", key);
    };
  }, [narrow, unfolded, menu, folderMenu, more]);
  // Default folders to collapsed so old/other folders never auto-expand without the user opening them.
  // Only expand the active page's folder when navigating into it (or on first visit if not explicitly collapsed).
  // The same page that moves into a folder (a drop, the menu, another window) is no navigation: the folder stays as it is.
  const activePage = board.pages.find((p) => p.id === page);
  const activePageId = activePage?.id;
  const activeFolderId = activePage?.folder;
  const prevActiveRef = useRef<{ page: string; folder?: string } | null>(null);
  useEffect(() => {
    if (!activePageId) return; // a new page: the board with it comes next
    const prevActive = prevActiveRef.current;
    prevActiveRef.current = { page: activePageId, folder: activeFolderId };
    if (!activeFolderId || prevActive?.page === activePageId) return;
    const switchedFolder = !!prevActive && prevActive.folder !== activeFolderId;
    setOpenFolders((prev) => {
      if (prev[activeFolderId] === true) return prev;
      if (!switchedFolder && prev[activeFolderId] === false) return prev;
      const next = { ...prev, [activeFolderId]: true };
      writeFolderOpen(foldersOpenKey, next);
      return next;
    });
  }, [activePageId, activeFolderId, foldersOpenKey]);
  const isFolderOpen = (id: string) => openFolders[id] === true;
  const setFolderOpen = (id: string, open: boolean) => {
    setOpenFolders((prev) => {
      const next = { ...prev, [id]: open };
      writeFolderOpen(foldersOpenKey, next);
      return next;
    });
  };
  /** A page moves into the folder: closed stays closed (saved, so a reload with that page open does not open it), open stays open. */
  const keepFolder = (id: string) => setFolderOpen(id, isFolderOpen(id));
  /** Open a page from the list; on a phone the list folds after it. */
  const pick = (id: string) => {
    onOpen(id);
    if (narrow) setUnfolded(false);
  };
  /**
   * A press on the pill: it opens the list at once. Lifted in place = a tap (the list stays open, or
   * folds when it was open). Slid onto a page and lifted there = that page opens: one movement.
   */
  const slide = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    if (e.pointerType === "mouse") e.preventDefault(); // no text selection while the mouse slides
    const wasOpen = unfolded;
    setUnfolded(true);
    const x0 = e.clientX;
    const y0 = e.clientY;
    let moved = false;
    const rowAt = (ev: PointerEvent) => document.elementFromPoint(ev.clientX, ev.clientY)?.closest<HTMLElement>(".bd-page[data-page]")?.dataset.page ?? null;
    const move = (ev: PointerEvent) => {
      if (!moved && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 8) return;
      moved = true;
      setOver(rowAt(ev));
    };
    const up = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", move, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
      setOver(null);
      if (!moved) {
        if (wasOpen) setUnfolded(false);
        return;
      }
      const id = ev.type === "pointerup" ? rowAt(ev) : null;
      if (id) pick(id);
      // Slid onto «All projects» and lifted there: the hub, as a tap on it.
      else if (ev.type === "pointerup" && home && document.elementFromPoint(ev.clientX, ev.clientY)?.closest(".bd-pages-home")) location.href = home;
    };
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
  };
  /** A drag ends with a click on the row: that click must not open the page. */
  const noClick = useRef(false);
  // An archived page that opens (a link, a node's page) shows the archived pages, so the open page
  // shows. Not saved: the viewer's own choice stays as it was.
  useEffect(() => {
    if (openArchived) setShowArchived(openArchived);
  }, [openArchived, page]);

  const active = board.pages.filter((p) => !p.archived);
  const archived = board.pages.filter((p) => p.archived);
  // The window listeners of a drag read the list as it is when the drag ends.
  const latest = useRef({ active, board, page });
  latest.current = { active, board, page };
  const owner = true;
  /** A narrow window: the way to the projects is in the list. */
  const homeInList = narrow && Boolean(home);

  const pageCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const n of board.nodes) m.set(n.page, (m.get(n.page) ?? 0) + 1);
    return m;
  }, [board.nodes]);
  const count = (id: string) => pageCounts.get(id) ?? 0;
  const startRename = (id: string, title: string, kind: "page" | "folder" = "page") => {
    if (!owner) return;
    setDraft(title);
    setRenaming({ kind, id, opened: title });
  };
  const commit = (id: string, save: boolean) => {
    const t = draft.trim();
    const cur = renamingNow.current;
    if (!cur) return; // Enter, then the blur of the field that goes away: one save
    const { opened, kind } = cur;
    renamingNow.current = null;
    setRenaming(null);
    // Only a name that the person changed: a field that is only open must not put the old name back
    // over the agent's new one.
    if (!save || !t || t === opened) return;
    const op = kind === "folder" ? ({ op: "folder-set", id, name: t } as const) : ({ op: "page-set", id, title: t } as const);
    void sendOp(op).then((r) => {
      if (r.ok) {
        if (r.board) onBoard(r.board);
        return;
      }
      notSaved(r);
      // The words come back in the field, without the focus (the person may type elsewhere by now).
      if (renamingNow.current) return;
      setDraft(t);
      setRenaming({ kind, id, opened, back: true });
    });
  };
  /** Fold the list into the name pill, or unfold it (not a phone). */
  const fold = (on: boolean) => {
    setMenu(null);
    setFolderMenu(null);
    setMore(null);
    if (onFold) onFold(on);
    else setInnerFolded(on);
    writeFlag(foldedKey, on);
  };
  const add = async (folderId?: string) => {
    // the lone "+" with a fold saved earlier, or on a narrow window (the list drops only when open):
    // the new page's name field must show
    if (folded) fold(false);
    if (narrow) setUnfolded(true);
    if (folderId) setFolderOpen(folderId, true);
    const r = await sendOp({ op: "page-add", title: `Page ${board.pages.length + 1}`, ...(folderId ? { folder: folderId } : {}) });
    if (!r.ok) notSaved(r, [], "Not added");
    if (r.page) {
      onOpen(r.page.id, r.board); // the answer holds the new board: open the page before the SSE update comes
      startRename(r.page.id, r.page.title, "page");
    }
  };
  const addFolder = async () => {
    if (!owner) return;
    if (folded) fold(false);
    if (narrow) setUnfolded(true);
    const n = (board.folders?.length ?? 0) + 1;
    const r = await sendOp({ op: "folder-add", name: `Folder ${n}` });
    if (!r.ok) return notSaved(r, [], "Folder not added");
    if (r.board) onBoard(r.board);
    if (r.folder) {
      setFolderOpen(r.folder.id, true);
      startRename(r.folder.id, r.folder.name, "folder");
    }
  };
  const movePageToFolder = async (pageId: string, folderId: string | null) => {
    setMenu(null);
    if (folderId) keepFolder(folderId);
    const r = await sendOp({ op: "page-set", id: pageId, folder: folderId });
    if (!r.ok) return notSaved(r, [], "Not moved");
    if (r.board) onBoard(r.board);
  };
  const removeFolder = async (f: PageFolder) => {
    setFolderMenu(null);
    const r = await sendOp({ op: "folder-rm", id: f.id });
    if (!r.ok) return notSaved(r, [], "Folder not deleted");
    if (r.board) onBoard(r.board);
  };
  const openFolderMenu = (id: string, el: HTMLElement) => {
    setMore(null);
    setMenu(null);
    if (folderMenu?.folder === id) return setFolderMenu(null);
    const row = el.getBoundingClientRect();
    const panel = el.closest(".bd-pages")?.getBoundingClientRect() ?? row;
    const left = Math.max(8, Math.min(panel.right + 8, window.innerWidth - 240));
    setFolderMenu({ folder: id, top: Math.max(8, Math.min(row.top - 10, window.innerHeight - 200)), left });
  };
  const openMore = (el: HTMLElement) => {
    setMenu(null);
    setFolderMenu(null);
    if (more) return setMore(null);
    const r = (el.closest(".bd-pages") ?? el).getBoundingClientRect();
    setMore({ top: r.top, left: Math.max(8, Math.min(r.right + 8, window.innerWidth - 308)) });
  };
  const toggleArchived = () => {
    const on = !showArchived;
    setShowArchived(on);
    writeFlag(archivedKey, on);
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => onArchived?.({ n: archived.length, on: showArchived, toggle: toggleArchived }), [archived.length, showArchived, project]);
  const openMenu = (id: string, el: HTMLElement) => {
    setMore(null);
    setFolderMenu(null);
    if (menu?.page === id) return setMenu(null);
    const row = el.getBoundingClientRect();
    const panel = el.closest(".bd-pages")?.getBoundingClientRect() ?? row;
    const left = Math.max(8, Math.min(panel.right + 8, window.innerWidth - 316));
      setMenu({ page: id, top: Math.max(8, Math.min(row.top - 10, window.innerHeight - 340)), left });
    };

  /** Before the open page leaves the list (archive, delete), open its neighbour, so its view is saved under its own name. */
  const leave = (p: Page) => {
    if (p.id !== page) return;
    const i = active.findIndex((x) => x.id === p.id); // -1 (an archived page): the first active one
    const next = active[i + 1] ?? active[i - 1];
    if (next) onOpen(next.id);
  };
  /** The page is still there: say why, and open it again if it was the open one. */
  const stay = (p: Page, was: string, r: OpResult, what: string) => {
    if (was === p.id && latest.current.page !== p.id) onOpen(p.id);
    notSaved(r, [], what);
  };
  const archive = async (p: Page, on: boolean) => {
    setMenu(null);
    const was = page;
    if (on) leave(p);
    const r = await sendOp({ op: "page-set", id: p.id, archived: on });
    if (!r.ok) stay(p, was, r, on ? "Not archived" : "Not restored");
    if (r.board) onBoard(r.board);
  };
  const remove = async (p: Page) => {
    setMenu(null);
    const was = page;
    leave(p);
    const r = await sendOp({ op: "page-rm", id: p.id, nodes: true });
    if (!r.ok) stay(p, was, r, "Not deleted");
    if (r.board) onBoard(r.board);
  };

  /** Compute exact page-list insertion index in `board.pages` (excluding `skipId`) before/after a target page or folder. */
  const computePageIndex = (b: Board, skipId: string, target: DropTarget): number | undefined => {
    const rest = b.pages.filter((p) => p.id !== skipId);
    if (target.kind === "page") {
      const idx = rest.findIndex((p) => p.id === target.targetPageId);
      if (idx < 0) return undefined;
      return target.edge === "after" ? idx + 1 : idx;
    }
    if (target.kind === "into-folder") {
      let last = -1;
      for (let i = 0; i < rest.length; i++) if (rest[i].folder === target.folderId) last = i;
      return last >= 0 ? last + 1 : undefined;
    }
    // folder-edge: before first page of target folder, or after its last page
    let first = -1;
    let last = -1;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i].folder === target.targetFolderId) {
        if (first < 0) first = i;
        last = i;
      }
    }
    if (first < 0) return rest.length;
    return target.edge === "after" ? last + 1 : first;
  };

  /** Commit a page drop onto a folder, another page, or a folder edge in one atomic op. */
  const commitPageDrop = async (id: string, target: DropTarget) => {
    const { board: b } = latest.current;
    const folderId: string | null =
      target.kind === "into-folder" ? target.folderId : target.kind === "page" ? target.folderId : null;
    if (folderId) keepFolder(folderId);
    if (folderId === null && (b.folders?.length ?? 0) > 0) {
      const curOrder = resolveTopOrder(b.pages.filter((p) => !p.archived), b.folders ?? [], b.pageOrder);
      const rest = curOrder.filter((item) => !(item.kind === "page" && item.id === id));
      let topIndex: number | undefined;
      if (target.kind === "folder-edge") {
        const idx = rest.findIndex((item) => item.kind === "folder" && item.id === target.targetFolderId);
        if (idx >= 0) topIndex = target.edge === "after" ? idx + 1 : idx;
      } else if (target.kind === "page") {
        const idx = rest.findIndex((item) => item.kind === "page" && item.id === target.targetPageId);
        if (idx >= 0) topIndex = target.edge === "after" ? idx + 1 : idx;
      }
      if (topIndex !== undefined) {
        const curPage = b.pages.find((p) => p.id === id);
        const oldIdx = !curPage?.folder ? curOrder.findIndex((item) => item.kind === "page" && item.id === id) : -1;
        if (oldIdx === topIndex) return;
        const r = await sendOp({ op: "page-set", id, folder: null, topIndex });
        if (!r.ok) notSaved(r, [], "Not moved");
        if (r.board) onBoard(r.board);
        return;
      }
    }
    const index = computePageIndex(b, id, target);
    const r = await sendOp({ op: "page-set", id, folder: folderId, ...(index !== undefined ? { index } : {}) });
    if (!r.ok) notSaved(r, [], "Not moved");
    if (r.board) onBoard(r.board);
  };

  /** Commit a folder drop before/after a top-level page or folder (works for both empty and populated folders). */
  const commitFolderDrop = async (folderId: string, target: DropTarget) => {
    const { board: b } = latest.current;
    const curOrder = resolveTopOrder(b.pages.filter((p) => !p.archived), b.folders ?? [], b.pageOrder);
    const rest = curOrder.filter((item) => !(item.kind === "folder" && item.id === folderId));
    let topIndex: number | undefined;
    if (target.kind === "folder-edge") {
      const idx = rest.findIndex((item) => item.kind === "folder" && item.id === target.targetFolderId);
      if (idx >= 0) topIndex = target.edge === "after" ? idx + 1 : idx;
    } else if (target.kind === "page") {
      const idx = rest.findIndex((item) => item.kind === "page" && item.id === target.targetPageId);
      if (idx >= 0) topIndex = target.edge === "after" ? idx + 1 : idx;
    }
    if (topIndex === undefined) return;
    const oldIdx = curOrder.findIndex((item) => item.kind === "folder" && item.id === folderId);
    if (oldIdx === topIndex) return;
    const r = await sendOp({ op: "folder-set", id: folderId, topIndex });
    if (!r.ok) notSaved(r, [], "Folder not moved");
    if (r.board) onBoard(r.board);
  };

  /** Visible clip bounds of the scrollable `.bd-pages` panel so scrolled-off rows are never hit-tested invisibly. */
  const scrollBounds = (list: HTMLElement): DOMRect => (list.closest<HTMLElement>(".bd-pages") ?? list).getBoundingClientRect();
  const visibleIn = (r: DOMRect, clip: DOMRect): boolean => r.bottom > clip.top && r.top < clip.bottom;

  /** Geometry-based hit test for dragging a page inside the sidebar tree (never blocked by dragged row z-index). */
  const findPageDropTarget = (draggedId: string, y: number): DropTarget | null => {
    const list = listRef.current;
    if (!list) return null;
    const clip = scrollBounds(list);
    const { board: b } = latest.current;
    const folderMap = new Map((b.folders ?? []).map((f) => [f.id, f.name]));
    const pageMap = new Map(b.pages.map((p) => [p.id, p]));

    // 1. Check visible folder headers & empty-folder rows first (generous magnetic drop zone onto folders!).
    const folderEls = Array.from(list.querySelectorAll<HTMLElement>(".bd-folder[data-folder]"));
    for (const el of folderEls) {
      const fid = el.dataset.folder;
      if (!fid) continue;
      const r = el.getBoundingClientRect();
      if (!visibleIn(r, clip)) continue;
      if (y >= r.top - 2 && y <= r.bottom + 2) {
        // Top 18% edge = insert before folder at root; bottom 18% of a collapsed folder = insert after folder; rest = drop INTO folder!
        if (y < r.top + r.height * 0.18) return { kind: "folder-edge", targetFolderId: fid, edge: "before" };
        if (!el.classList.contains("open") && y > r.bottom - r.height * 0.18) {
          return { kind: "folder-edge", targetFolderId: fid, edge: "after" };
        }
        return { kind: "into-folder", folderId: fid, folderName: folderMap.get(fid) ?? fid };
      }
    }
    const emptyEls = Array.from(list.querySelectorAll<HTMLElement>(".bd-folder-empty[data-folder-empty]"));
    for (const el of emptyEls) {
      const fid = el.dataset.folderEmpty;
      if (!fid) continue;
      const r = el.getBoundingClientRect();
      if (!visibleIn(r, clip)) continue;
      if (y >= r.top - 2 && y <= r.bottom + 2) {
        return { kind: "into-folder", folderId: fid, folderName: folderMap.get(fid) ?? fid };
      }
    }

    // 2. Check all visible page rows (both root pages and nested pages inside open folders).
    const pageEls = Array.from(list.querySelectorAll<HTMLElement>(".bd-page[data-page]")).filter(
      (el) => el.dataset.page !== draggedId && visibleIn(el.getBoundingClientRect(), clip),
    );
    let best: { el: HTMLElement; dist: number; r: DOMRect } | null = null;
    for (const el of pageEls) {
      const r = el.getBoundingClientRect();
      const mid = r.top + r.height / 2;
      const dist = y >= r.top && y <= r.bottom ? 0 : Math.abs(y - mid);
      if (!best || dist < best.dist) best = { el, dist, r };
    }
    if (best && best.dist <= 28) {
      const pid = best.el.dataset.page!;
      const pObj = pageMap.get(pid);
      const edge: "before" | "after" = y < best.r.top + best.r.height / 2 ? "before" : "after";
      return { kind: "page", targetPageId: pid, edge, folderId: pObj?.folder ?? null };
    }
    // 3. Fallback to nearest visible folder wrap edge when dragging above/below a list starting/ending with folders.
    const folderWraps = Array.from(list.children).filter(
      (el): el is HTMLElement => el instanceof HTMLElement && Boolean(el.dataset.folderWrap) && visibleIn(el.getBoundingClientRect(), clip),
    );
    let bestWrap: { fid: string; dist: number; r: DOMRect } | null = null;
    for (const el of folderWraps) {
      const r = el.getBoundingClientRect();
      const mid = r.top + r.height / 2;
      const dist = y >= r.top && y <= r.bottom ? 0 : Math.abs(y - mid);
      if (!bestWrap || dist < bestWrap.dist) bestWrap = { fid: el.dataset.folderWrap!, dist, r };
    }
    if (bestWrap) {
      const edge: "before" | "after" = y < bestWrap.r.top + bestWrap.r.height / 2 ? "before" : "after";
      return { kind: "folder-edge", targetFolderId: bestWrap.fid, edge };
    }
    return null;
  };

  /** Geometry-based hit test for dragging a folder to reorder it among top-level pages and folders. */
  const findFolderDropTarget = (draggedFolderId: string, y: number): DropTarget | null => {
    const list = listRef.current;
    if (!list) return null;
    const clip = scrollBounds(list);
    const allTop = Array.from(list.children).filter(
      (el): el is HTMLElement =>
        el instanceof HTMLElement &&
        Boolean(
          (el.dataset.page && !el.classList.contains("bd-page-sub")) ||
            (el.dataset.folderWrap && el.dataset.folderWrap !== draggedFolderId),
        ),
    );
    const visibleTop = allTop.filter((el) => visibleIn(el.getBoundingClientRect(), clip));
    const candidates = visibleTop.length ? visibleTop : allTop;
    let best: { el: HTMLElement; dist: number; r: DOMRect } | null = null;
    for (const el of candidates) {
      const r = el.getBoundingClientRect();
      const mid = r.top + r.height / 2;
      const dist = y >= r.top && y <= r.bottom ? 0 : Math.abs(y - mid);
      if (!best || dist < best.dist) best = { el, dist, r };
    }
    if (!best) return null;
    const edge: "before" | "after" = y < best.r.top + best.r.height / 2 ? "before" : "after";
    if (best.el.dataset.folderWrap) {
      return { kind: "folder-edge", targetFolderId: best.el.dataset.folderWrap, edge };
    }
    if (best.el.dataset.page) {
      return { kind: "page", targetPageId: best.el.dataset.page, edge, folderId: null };
    }
    return null;
  };

  /** Start smooth edge auto-scroll on `.bd-pages` while dragging near its top or bottom edge. */
  const startAutoScroll = (getY: () => number | null, onScrolled: () => void): (() => void) => {
    let raf = 0;
    const step = () => {
      raf = 0;
      const y = getY();
      const scrollEl = listRef.current?.closest<HTMLElement>(".bd-pages");
      if (y === null || !scrollEl) return;
      const r = scrollEl.getBoundingClientRect();
      const edge = 28;
      let delta = 0;
      if (y < r.top + edge && scrollEl.scrollTop > 0) {
        delta = -Math.ceil(((r.top + edge - Math.max(r.top - 24, y)) / edge) * 9);
      } else if (y > r.bottom - edge && scrollEl.scrollTop + scrollEl.clientHeight < scrollEl.scrollHeight) {
        delta = Math.ceil(((Math.min(r.bottom + 24, y) - (r.bottom - edge)) / edge) * 9);
      }
      if (delta !== 0) {
        const before = scrollEl.scrollTop;
        scrollEl.scrollTop += delta;
        if (scrollEl.scrollTop !== before) onScrolled();
      }
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => {
      if (raf) cancelAnimationFrame(raf);
    };
  };

  /** A press on a page row: drag to reorder, drop into/out of folders, or pull outside onto the canvas to spawn a dropbox. */
  const pressPage = (e: React.PointerEvent, id: string) => {
    if (!owner || e.button !== 0 || renaming || (e.target as HTMLElement).closest(".bd-page-tool")) return;
    const { board: b } = latest.current;
    const totalRows = b.pages.filter((p) => !p.archived).length + (b.folders?.length ?? 0);
    if (totalRows < 2) return;
    const panelRect = (listRef.current?.closest(".bd-pages") ?? listRef.current)?.getBoundingClientRect() ?? null;
    const title = b.pages.find((p) => p.id === id)?.title ?? id;
    const x0 = e.clientX;
    const y0 = e.clientY;
    const el = e.currentTarget as HTMLElement;
    let cur: Drag | null = null;
    let stopScroll: (() => void) | null = null;
    const move = (ev: PointerEvent) => {
      if (ev.buttons === 0) return end(false);
      if (!cur && Math.hypot(ev.clientX - x0, ev.clientY - y0) < DRAG_PX) return;
      if (!cur) {
        setMenu(null);
        setFolderMenu(null);
        document.body.classList.add("bd-grabbing");
        try {
          el.setPointerCapture(ev.pointerId);
        } catch {
          /* pointer already gone */
        }
        stopScroll = startAutoScroll(
          () => (cur && cur.kind === "page" && cur.mode === "tree" ? cur.y : null),
          () => {
            if (!cur || cur.kind !== "page" || cur.mode !== "tree") return;
            cur = { ...cur, target: findPageDropTarget(id, cur.y) };
            setDrag(cur);
          },
        );
      }
      {
        const target = findPageDropTarget(id, ev.clientY);
        cur = { kind: "page", id, title, x: ev.clientX, y: ev.clientY, mode: "tree", target };
      }
      setDrag(cur);
    };
    const end = (keep: boolean) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", key, true);
      stopScroll?.();
      stopScroll = null;
      if (!cur) return;
      document.body.classList.remove("bd-grabbing");
      noClick.current = true;
      setTimeout(() => (noClick.current = false), 0);
      const done = cur;
      setDrag(null);
      if (!keep || done.kind !== "page") return;
      if (done.target) {
        void commitPageDrop(done.id, done.target);
      }
    };
    const up = () => end(true);
    const cancel = () => end(false);
    const key = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape" || !cur) return;
      ev.stopPropagation();
      end(false);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", key, true);
  };

  /** A press on a folder row: drag vertically to reorder the folder (and its pages) among folders and root pages. */
  const pressFolder = (e: React.PointerEvent, folder: PageFolder) => {
    if (!owner || e.button !== 0 || renaming || (e.target as HTMLElement).closest(".bd-page-tool")) return;
    const x0 = e.clientX;
    const y0 = e.clientY;
    const el = e.currentTarget as HTMLElement;
    let cur: Drag | null = null;
    let stopScroll: (() => void) | null = null;
    const move = (ev: PointerEvent) => {
      if (ev.buttons === 0) return end(false);
      if (!cur && Math.hypot(ev.clientX - x0, ev.clientY - y0) < DRAG_PX) return;
      if (!cur) {
        setMenu(null);
        setFolderMenu(null);
        document.body.classList.add("bd-grabbing");
        try {
          el.setPointerCapture(ev.pointerId);
        } catch {
          /* pointer already gone */
        }
        stopScroll = startAutoScroll(
          () => (cur && cur.kind === "folder" ? cur.y : null),
          () => {
            if (!cur || cur.kind !== "folder") return;
            cur = { ...cur, target: findFolderDropTarget(folder.id, cur.y) };
            setDrag(cur);
          },
        );
      }
      const target = findFolderDropTarget(folder.id, ev.clientY);
      cur = { kind: "folder", id: folder.id, title: folder.name, x: ev.clientX, y: ev.clientY, target };
      setDrag(cur);
    };
    const end = (keep: boolean) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", cancel);
      window.removeEventListener("keydown", key, true);
      stopScroll?.();
      stopScroll = null;
      if (!cur) return;
      document.body.classList.remove("bd-grabbing");
      noClick.current = true;
      setTimeout(() => (noClick.current = false), 0);
      const done = cur;
      setDrag(null);
      if (!keep || done.kind !== "folder" || !done.target) return;
      void commitFolderDrop(done.id, done.target);
    };
    const up = () => end(true);
    const cancel = () => end(false);
    const key = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape" || !cur) return;
      ev.stopPropagation();
      end(false);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", cancel);
    window.addEventListener("keydown", key, true);
  };

  /** Drop-line indicator class for a page row during drag. */
  const pageDropClass = (pid: string): string => {
    if (!drag || (drag.kind === "page" && drag.mode !== "tree")) return "";
    const t = drag.kind === "page" ? drag.target : drag.target;
    if (!t || t.kind !== "page" || t.targetPageId !== pid) return "";
    return t.edge === "before" ? " bd-drop-before" : " bd-drop-after";
  };

  /** One row; i = its place among the active pages (null = archived: no drag). */
  const row = (p: Page, i: number | null, nested = false) => {
    if (renaming?.kind === "page" && renaming.id === p.id) return <RenameInput key={p.id} value={draft} back={renaming.back} onChange={setDraft} onDone={(save) => commit(p.id, save)} />;
    const isDragged = drag?.kind === "page" && drag.id === p.id;
    return (
      <div
        key={p.id}
        data-page={p.id}
        className={`bd-page${nested ? " bd-page-sub" : ""}${p.id === page ? " on" : ""}${over === p.id ? " over" : ""}${menu?.page === p.id ? " menu" : ""}${isDragged ? " detached" : ""}${pageDropClass(p.id)}${p.archived ? " archived" : ""}`}
        role="button"
        tabIndex={0}
        onPointerDown={i === null ? undefined : (e) => pressPage(e, p.id)}
        onClick={() => !noClick.current && pick(p.id)}
        onDoubleClick={() => startRename(p.id, p.title)}
        onKeyDown={(e) => e.key === "Enter" && pick(p.id)}
        title={`${p.title} · double-click to rename${i === null ? "" : ", drag to reorder or drop in folder"}`}
      >
        <span className="bd-page-title">{p.title}</span>
        {notes[p.id]?.fresh ? <span className="bd-new-dot" title={`${notes[p.id].fresh} new from the agent`} /> : null}
        {notes[p.id]?.open ? (
          <PageCount {...notes[p.id]} />
        ) : null}
        {(
          <span className="bd-page-tools">
            <button
              className="bd-page-tool"
              title="Rename, archive, delete"
              onClick={(e) => {
                e.stopPropagation();
                openMenu(p.id, e.currentTarget);
              }}
              onDoubleClick={(e) => e.stopPropagation()}
            >
              <More size={14} />
            </button>
          </span>
        )}
      </div>
    );
  };

  const folders = board.folders ?? [];
  const folderById = new Map(folders.map((f) => [f.id, f]));
  const pageById = new Map(active.map((p) => [p.id, p]));
  const pagesInFolder = new Map<string, Page[]>();
  for (const f of folders) pagesInFolder.set(f.id, []);
  for (const p of active) {
    if (p.folder && pagesInFolder.has(p.folder)) pagesInFolder.get(p.folder)!.push(p);
  }
  const activeIdx = new Map(active.map((p, i) => [p.id, i]));

  /** Renders one D2 folder row and its vertical-guide nested children. */
  const folderBlock = (f: PageFolder) => {
    const kids = pagesInFolder.get(f.id) ?? [];
    const open = isFolderOpen(f.id);
    const fOpen = kids.reduce((sum, p) => sum + (notes[p.id]?.open ?? 0), 0);
    const fWorking = kids.reduce((sum, p) => sum + (notes[p.id]?.working ?? 0), 0);
    const fAsks = kids.reduce((sum, p) => sum + (notes[p.id]?.asks ?? 0), 0);
    const fFresh = kids.reduce((sum, p) => sum + (notes[p.id]?.fresh ?? 0), 0);
    const dropTarget = drag && (drag.kind === "folder" || drag.mode === "tree") ? drag.target : null;
    const dropInto = drag?.kind === "page" && dropTarget?.kind === "into-folder" && dropTarget.folderId === f.id;
    const dropEdge = dropTarget?.kind === "folder-edge" && dropTarget.targetFolderId === f.id ? dropTarget.edge : null;
    const isDraggedFolder = drag?.kind === "folder" && drag.id === f.id;
    return (
      <div
        className={`bd-folder-wrap${dropInto ? " bd-drop-wrap" : ""}${dropEdge === "before" ? " bd-drop-before" : ""}${dropEdge === "after" ? " bd-drop-after" : ""}${isDraggedFolder ? " detached" : ""}`}
        data-folder-wrap={f.id}
        key={f.id}
      >
        {renaming?.kind === "folder" && renaming.id === f.id ? (
          <RenameInput value={draft} back={renaming.back} onChange={setDraft} onDone={(save) => commit(f.id, save)} />
        ) : (
          <div
            data-folder={f.id}
            className={`bd-page bd-folder${open ? " open" : ""}${folderMenu?.folder === f.id ? " menu" : ""}${dropInto ? " bd-drop-target" : ""}`}
            role="button"
            tabIndex={0}
            aria-expanded={open}
            onPointerDown={(e) => pressFolder(e, f)}
            onClick={() => !noClick.current && setFolderOpen(f.id, !open)}
            onDoubleClick={(e) => {
              e.stopPropagation();
              startRename(f.id, f.name, "folder");
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                setFolderOpen(f.id, !open);
              }
            }}
            title={owner ? `${f.name} · click to toggle, drag to reorder, double-click to rename` : f.name}
          >
            <span className="bd-folder-ico"><FolderIcon /></span>
            <span className="bd-page-title">{f.name}</span>
            <span className="bd-folder-meta">
              {!open && fOpen > 0 ? (
                <PageCount open={fOpen} working={fWorking} asks={fAsks} where="in this folder" />
              ) : !open && fFresh > 0 ? (
                <span className="bd-new-dot" title={`${fFresh} new from the agent`} />
              ) : null}
              <span className="bd-folder-chev"><ChevronRight size={12} /></span>
            </span>
            {owner && (
              <span className="bd-page-tools">
                <button
                  className="bd-page-tool"
                  title={`New page in ${f.name}`}
                  aria-label={`New page in ${f.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    void add(f.id);
                  }}
                  onDoubleClick={(e) => e.stopPropagation()}
                >
                  <Add size={14} />
                </button>
                <button
                  className="bd-page-tool"
                  title="Rename or delete folder"
                  onClick={(e) => {
                    e.stopPropagation();
                    openFolderMenu(f.id, e.currentTarget);
                  }}
                  onDoubleClick={(e) => e.stopPropagation()}
                >
                  <More size={14} />
                </button>
              </span>
            )}
          </div>
        )}
        {open && (
          <div className="bd-folder-kids">
            {kids.length > 0 ? kids.map((p) => row(p, activeIdx.get(p.id) ?? null, true)) : <div className="bd-folder-empty" data-folder-empty={f.id}>Empty folder</div>}
          </div>
        )}
      </div>
    );
  };

  /** Mixed root pages + folders (D2): follows unified top-level order so both empty and populated folders keep their placed spot. */
  const renderTree = () => {
    if (!folders.length) return active.map((p, i) => row(p, i, false));
    return resolveTopOrder(active, folders, board.pageOrder).map((item) => {
      if (item.kind === "folder") {
        const f = folderById.get(item.id);
        return f ? folderBlock(f) : null;
      }
      const p = pageById.get(item.id);
      return p ? row(p, activeIdx.get(p.id) ?? null, false) : null;
    });
  };

  const menuPage = menu ? board.pages.find((p) => p.id === menu.page) : undefined;
  const activeFolderMenu = folderMenu ? folders.find((f) => f.id === folderMenu.folder) : undefined;
  /** Comments or new results on an archived page that is hidden: a dot on the "…". */
  const hidden = !showArchived && archived.some((p) => notes[p.id]?.fresh || notes[p.id]?.open);
  const current = board.pages.find((p) => p.id === page);
  /** News on another page: the dot on the pill (the phone's, or the folded list's). */
  const news = board.pages.some((p) => p.id !== page && (notes[p.id]?.fresh || notes[p.id]?.open));

  const top = (
    <div className="bd-row">
      <ProjectChip project={project} title={chip.title} live={chip.live} home={home} />
    </div>
  );
  /** The project's settings: the Mac's panel beside the list, a phone's full page; the account page (a phone). */
  const pages = more && (
    <ProjectPanel
      at={more}
      onClose={() => setMore(null)}
      project={project}
      folder={folder}
      archived={{ n: archived.length, on: showArchived, toggle: toggleArchived }}
    />
  );

  // Folded (not a phone): the pill with the open page's name; a click unfolds the list.
  if (folded && !narrow) {
    return (
      <>
        {top}
        <button className="bd-pages-pick bd-panel fold" aria-expanded={false} title="Show the pages" onClick={() => fold(false)}>
          <span className="bd-pick-chev">
            <ChevronRight size={12} />
          </span>
          <span className="bd-page-title">{current?.title ?? "Pages"}</span>
          {news ? <span className="bd-new-dot" title="Comments or new results on another page" /> : null}
        </button>
      </>
    );
  }

  const panel = (
    <div className={`bd-pages bd-panel${drag && (drag.kind === "folder" || drag.mode === "tree") ? " dragging" : ""}`}>
      {homeInList && home && (
        // a phone: the way home and the account first, then the pages (C)
        <div className="bd-pages-project">
          <a className="bd-menu-item bd-menu-icon bd-pages-home" href={home}>
            <span className="bd-menu-ico">
              <Home size={16} variant="outline" />
            </span>
            All projects
          </a>
          <div className="bd-menu-sep" />
        </div>
      )}
      <div className="bd-pages-head">
        {narrow ? (
          <span>Pages</span>
        ) : (
          <button className="bd-pages-name" aria-expanded title="Fold the page list" onClick={() => fold(true)}>
            Pages
            <span className="bd-pages-chev">
              <ChevronRight size={12} />
            </span>
          </button>
        )}
        {owner && (
          <IconButton label="New folder" onClick={() => void addFolder()}>
            <NewFolderIcon />
          </IconButton>
        )}
        {owner && (
          <IconButton
            label={folders.length ? "New page in project root" : "Add a page"}
            onClick={() => void add()}
          >
            <Add size={16} />
          </IconButton>
        )}
        {(
          <IconButton
            className={`bd-pages-more${more ? " open" : ""}`}
            label={hidden ? "Project settings · comments or new results on an archived page" : "Project settings"}
            aria-haspopup="dialog"
            aria-expanded={Boolean(more)}
            onClick={(e) => openMore(e.currentTarget)}
          >
            <More size={16} />
            {hidden ? <span className="bd-new-dot" /> : null}
          </IconButton>
        )}
      </div>
      <div className="bd-pages-list" ref={listRef}>
        {renderTree()}
      </div>
      {/* a list of its own: a drag reads only the rows of the list above (listRef) */}
      {showArchived && archived.length > 0 && <div className="bd-pages-list bd-pages-archived">{archived.map((p) => row(p, null))}</div>}
      {menu && menuPage && (
        <PageMenu
          key={menu.page}
          page={menuPage}
          folders={folders}
          at={menu}
          nodes={count(menu.page)}
          last={!menuPage.archived && active.length < 2}
          onMoveFolder={(fid) => void movePageToFolder(menuPage.id, fid)}
          onRename={() => {
            setMenu(null);
            startRename(menuPage.id, menuPage.title, "page");
          }}
          onArchive={() => void archive(menuPage, !menuPage.archived)}
          onDelete={() => void remove(menuPage)}
          onClose={() => setMenu(null)}
        />
      )}
      {folderMenu && activeFolderMenu && (
        <FolderMenu
          key={folderMenu.folder}
          folder={activeFolderMenu}
          at={folderMenu}
          onAddPage={() => {
            setFolderMenu(null);
            void add(activeFolderMenu.id);
          }}
          onRename={() => {
            setFolderMenu(null);
            startRename(activeFolderMenu.id, activeFolderMenu.name, "folder");
          }}
          onDelete={() => void removeFolder(activeFolderMenu)}
          onClose={() => setFolderMenu(null)}
        />
      )}
    </div>
  );
  const ghost =
    false
      ? null
      : drag && (drag.kind === "folder" || drag.mode === "tree")
        ? createPortal(
            <div className="bd-drag-chip" style={{ left: drag.x + 14, top: drag.y - 12 }} aria-hidden="true">
              {drag.kind === "folder" && <span className="bd-folder-ico"><FolderIcon /></span>}
              <span className="bd-drag-chip-title">{drag.title}</span>
              {drag.kind === "page" && drag.target?.kind === "into-folder" && (
                <span className="bd-drag-chip-hint">→ {drag.target.folderName}</span>
              )}
            </div>,
            document.body,
          )
        : null;
  if (!narrow) {
    return (
      <>
        {top}
        {panel}
        {pages}
        {ghost}
      </>
    );
  }

  const here = notes[page]?.open ?? 0;
  return (
    <>
      {!homeInList && top}
      {pages}
      {ghost}
      <div className="bd-pages-drop" ref={panelRef}>
        <button
          className={`bd-pages-pick bd-panel${unfolded ? " open" : ""}`}
          aria-expanded={unfolded}
          title="Pages: tap for the list, or press and slide to a page"
          onPointerDown={slide}
          onClick={(e) => e.detail === 0 && setUnfolded((v) => !v)} // the keyboard (Enter, Space)
        >
          {homeInList ? (
            <span className="bd-pick-name">
              <span className="bd-pick-project">{project}</span>
              <span className="bd-pick-sep"> / </span>
              <span className="bd-pick-page">{current?.title ?? "Pages"}</span>
            </span>
          ) : (
            <span className="bd-page-title">{current?.title ?? "Pages"}</span>
          )}
          {here ? <PageCount {...notes[page]} /> : null}
          {news ? <span className="bd-new-dot" title="Comments or new results on another page" /> : null}
          <span className="bd-pick-chev">
            <ChevronRight size={12} />
          </span>
        </button>
        {unfolded && panel}
      </div>
    </>
  );
}

type DropTarget =
  | { kind: "into-folder"; folderId: string; folderName: string }
  | { kind: "page"; targetPageId: string; edge: "before" | "after"; folderId: string | null }
  | { kind: "folder-edge"; targetFolderId: string; edge: "before" | "after" };

type Drag =
  | { kind: "page"; id: string; title: string; x: number; y: number; mode: "tree"; target: DropTarget | null }
  | { kind: "folder"; id: string; title: string; x: number; y: number; target: DropTarget | null };

/** Closes on a press outside it (including canvas pan, iframes, and touch; not on its own trigger `spare`) and on Escape. */
export function useDismiss(ref: React.RefObject<HTMLDivElement | null>, onClose: () => void, spare: string) {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const down = (e: Event) => {
      const target = e.target as HTMLElement | null;
      if (ref.current && target && !ref.current.contains(target) && !target.closest?.(spare)) close.current();
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && close.current();
    const blur = () => close.current();
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("keydown", key, true);
    window.addEventListener("blur", blur);
    return () => {
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("keydown", key, true);
      window.removeEventListener("blur", blur);
    };
  }, [ref, spare]);
}

/** "…" on a page row: Move to folder, Rename, Archive or Restore, Delete. */
function PageMenu({
  page,
  folders,
  at,
  nodes,
  last,
  onMoveFolder,
  onRename,
  onArchive,
  onDelete,
  onClose,
}: {
  page: Page;
  folders: PageFolder[];
  at: { top: number; left: number };
  nodes: number;
  /** The only page that is not archived: it stays. */
  last: boolean;
  onMoveFolder: (folderId: string | null) => void;
  onRename: () => void;
  onArchive: () => void;
  onDelete: () => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [sure, setSure] = useState(false);
  useDismiss(ref, onClose, ".bd-page-tool");
  const stop = (e: React.MouseEvent) => e.stopPropagation();
  const moveTargets = folders.filter((f) => f.id !== page.folder);
  return createPortal(
    <div ref={ref} className="bd-menu bd-panel" role="menu" style={{ top: at.top, left: at.left }} onClick={stop} onDoubleClick={stop}>
      {!page.archived && (page.folder || moveTargets.length > 0) && (
        <>
          {page.folder && (
            <button className="bd-menu-item" role="menuitem" onClick={() => onMoveFolder(null)}>
              Move to project root
            </button>
          )}
          {moveTargets.map((f) => (
            <button key={f.id} className="bd-menu-item" role="menuitem" onClick={() => onMoveFolder(f.id)}>
              Move to {f.name}
            </button>
          ))}
        </>
      )}
      {!page.archived && (page.folder || moveTargets.length > 0) && <div className="bd-menu-sep" />}
      <button className="bd-menu-item" role="menuitem" onClick={onRename}>
        Rename
      </button>
      <button className="bd-menu-item" role="menuitem" disabled={last} title={last ? "The last page stays" : undefined} onClick={onArchive}>
        {page.archived ? "Restore" : "Archive"}
      </button>
      <div className="bd-menu-sep" />
      {(
        <button
          className={`bd-menu-item${sure ? " sure" : ""}`}
          role="menuitem"
          disabled={last}
          title={last ? "The last page stays" : undefined}
          onClick={() => (nodes && !sure ? setSure(true) : onDelete())}
        >
          {sure ? `Delete the page and ${nodes} node${nodes === 1 ? "" : "s"}` : "Delete"}
          {sure && <small>Their files stay on disk</small>}
        </button>
      )}
    </div>,
    document.body,
  );
}

function FolderMenu({
  folder,
  at,
  onAddPage,
  onRename,
  onDelete,
  onClose,
}: {
  folder: PageFolder;
  at: { top: number; left: number };
  onAddPage: () => void;
  onRename: () => void;
  onDelete: () => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useDismiss(ref, onClose, ".bd-page-tool");
  const stop = (e: React.MouseEvent) => e.stopPropagation();
  return createPortal(
    <div ref={ref} className="bd-menu bd-panel" role="menu" style={{ top: at.top, left: at.left }} onClick={stop} onDoubleClick={stop}>
      <button className="bd-menu-item" role="menuitem" onClick={onAddPage}>
        New page in {folder.name}
      </button>
      <button className="bd-menu-item" role="menuitem" onClick={onRename}>
        Rename
      </button>
      <div className="bd-menu-sep" />
      <button className="bd-menu-item" role="menuitem" onClick={onDelete}>
        Delete folder
        <small>Pages move to project root</small>
      </button>
    </div>,
    document.body,
  );
}


function RenameInput({ value, back, onChange, onDone }: { value: string; back?: boolean; onChange: (v: string) => void; onDone: (save: boolean) => void }) {
  const [ref, setRef] = useState<HTMLInputElement | null>(null);
  useEffect(() => {
    if (back) return;
    ref?.focus();
    ref?.select();
  }, [ref]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <input
      ref={setRef}
      className="bd-page-input"
      value={value}
      maxLength={80}
      onChange={(e) => onChange(e.target.value)}
      onBlur={() => onDone(true)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (composing(e.nativeEvent)) return;
        if (e.key === "Enter") onDone(true);
        if (e.key === "Escape") onDone(false);
      }}
    />
  );
}
