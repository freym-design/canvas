import { canvasW } from "./side";
import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as RPointerEvent } from "react";
import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import { useZoomGate } from "./zoomStore";
import type { BoardNode } from "./api";
import { BoardCtx } from "./ctx";
import { nodeOfWindow, onFrameMessage, postFrame } from "./frameScroll";
import { defaultsNote, joinDecls, valuesFor, withOwn, type Decl, type Value } from "../src/settings";
import { PIN, RESET, SettingsRows, changedOfAll, svg } from "./SettingsRows";
import { useSharpScale } from "./sharpZoom";
import { Link } from "./icons";
import { NodeTitle } from "./NodeTitle";
import { IconButton } from "./parts";
// The rows live in ui/SettingsRows.tsx (the server draws them too); the tests import them from here.
export { SettingsRows, changedOf, choiceInline, rowWidth } from "./SettingsRows";

export type SettingsNodeType = Node<BoardNode, "settings">;
export type SettingsInfo = { decl: Decl | null; sha: string };

/**
 * What a point of a settings node is on, for a comment's pin: the row's name, its group, its param and the part under the point, read
 * from the node's rows on the canvas, as a page's frame names its element. Undefined: not on the node's rows.
 */
export function settingAt(nodeId: string, clientX: number, clientY: number): { group?: string; row?: string; key?: string; part?: string } | undefined {
  const node = [...document.querySelectorAll<HTMLElement>(".react-flow__node")].find((e) => e.dataset.id === nodeId);
  const el = node && document.elementsFromPoint(clientX, clientY).find((e) => node.contains(e) && e.closest(".bd-s-card"));
  if (!el) return undefined;
  const words = (e: Element | null | undefined) => (e?.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 80) || undefined;
  const group = words(el.closest(".bd-s-group")?.querySelector(".bd-s-gname"));
  const row = el.closest<HTMLElement>(".bd-s-row");
  if (!row) return group ? { group, ...(el.closest(".bd-s-gname") ? { part: "the group's title" } : {}) } : undefined;
  const name = words(row.querySelector(".bd-s-label, .bd-s-name"));
  const opt = el.closest<HTMLButtonElement>(".bd-s-seg button");
  const sw = row.querySelector('[role="switch"]');
  let part: string | undefined;
  if (el.closest(".bd-s-reset")) part = "its ↺ (back to the page's value)";
  else if (opt) part = `option «${opt.title}»${opt.classList.contains("on") ? " (the one picked now)" : ""}`;
  else if (el.closest(".bd-s-track")) part = `the slider (now ${words(row.querySelector(".bd-s-val")) ?? "?"})`;
  else if (el.closest(".bd-s-colour")) part = `the colour (now ${words(row.querySelector(".bd-s-colour span")) ?? "?"})`;
  else if (el.closest(".bd-s-label")) part = "its name";
  else if (sw && sw.contains(el)) part = `the switch (now ${sw.getAttribute("aria-checked") === "true" ? "on" : "off"})`;
  else if (el.closest(".bd-s-seg")) part = "its choices";
  return { ...(group ? { group } : {}), ...(name ? { row: name } : {}), ...(row.dataset.k ? { key: row.dataset.k } : {}), ...(part ? { part } : {}) };
}

/** How long after the last move a value goes to the board (a drag writes once, at its end). */
const WRITE_MS = 400;
/** The values that still wait for that, by settings node: a delete sends them first (ui/App.tsx). */
export const valuesWaiting = new Map<string, () => void>();

/** Shared controller for both the canvas SettingsNode and the sticky viewport PinnedSettingsPanel. */
function useSettingsController(id: string, data: BoardNode, activeOwner: boolean) {
  const ctx = useContext(BoardCtx);
  // Its pages: one, or several that share it. The panel has
  // each control once; a page takes the values that it declares, and «Make default» and «Clone» do all of them.
  const targets = ctx.settingsTargets(id);
  const target = targets.at(0);
  const targetsKey = JSON.stringify(targets.map((t) => [t.id, t.src, t.title, t.preset ?? null]));
  const rev = targets.map((t) => (t.src ? (ctx.revs[t.src] ?? 0) : 0)).join();
  const [infos, setInfos] = useState<Record<string, SettingsInfo>>({});
  const info = targets.some((t) => infos[t.id]); // read
  const [error, setError] = useState<string | null>(null);
  const [values, setValues] = useState<Record<string, Value>>(() => ({ ...data.values }));
  const [active, setActive] = useState<string | null>(null);
  const [saved, setSaved] = useState<false | "saved" | "sent">(false);
  const [busy, setBusy] = useState(false);
  // The write that waits for the hand to stop: its timer and what it does.
  const pending = useRef<{ timer: ReturnType<typeof setTimeout>; go: () => void } | null>(null);
  const valuesRef = useRef(values);
  valuesRef.current = values;
  // A settings clone: its own values are this node's defaults. The rows start there, ↺ goes
  // back there, the page gets the controls' values over them, and «Make default» writes them there (the file is shared
  // with the page it was cloned from, so it stays as it is).
  const pages = useMemo(
    () =>
      targets.flatMap((t) => {
        const d = infos[t.id]?.decl;
        return d ? [{ t, sha: infos[t.id].sha, decl: withOwn(d, t.preset) }] : [];
      }),
    [infos, targetsKey], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const decl = useMemo(() => joinDecls(pages.map((p) => p.decl)), [pages]);
  const own = targets.length > 0 && targets.every((t) => t.preset);
  const changedIn = useCallback((v: Record<string, Value>) => changedOfAll(pages.map((p) => p.decl), v), [pages]);
  /** What each page gets: its own values, and over them what the controls say. */
  const forPages = (v: Record<string, Value>) =>
    targets.map((t) => {
      const d = pages.find((p) => p.t.id === t.id)?.decl;
      return { t, values: { ...(t.preset ?? {}), ...(d ? valuesFor(d, v) : v) } };
    });
  const forPagesRef = useRef(forPages);
  forPagesRef.current = forPages;


  // A waiting write goes out now on unmount or ownership handoff.
  useEffect(() => {
    return () => {
      const p = pending.current;
      if (!p) return;
      clearTimeout(p.timer);
      p.go();
    };
  }, [activeOwner, id]);

  // The page's declaration: again after each change of its file (Make default, an agent's edit),
  // or automatically once SSE reconnects if an earlier fetch failed during a brief daemon restart.
  const retryEpoch = error || !info ? ctx.reconnectEpoch : 0;
  const targetIds = targets.map((t) => t.id).join();
  useEffect(() => {
    if (!targets.length) return;
    let live = true;
    const one = (t: BoardNode) =>
      ctx.settingsInfo(t.id).then(
        (r) => ({ id: t.id, r, e: r.decl ? null : "The page declares no settings" }),
        (e: Error) => ({ id: t.id, r: null, e: e.message }),
      );
    void Promise.all(targets.map(one)).then((all) => {
      if (!live) return;
      setInfos((cur) => ({ ...cur, ...Object.fromEntries(all.flatMap((a) => (a.r ? [[a.id, a.r]] : []))) }));
      // A page that could not be read is asked again (retryEpoch); one with no block is no error next to one that has it.
      setError(all.find((a) => !a.r)?.e ?? (all.some((a) => a.r?.decl) ? null : all[0].e));
    });
    return () => {
      live = false;
    };
  }, [targetIds, rev, retryEpoch]); // eslint-disable-line react-hooks/exhaustive-deps

  // The board's values (another tab, the CLI, an undo) when this tab has nothing waiting to write.
  const boardValues = JSON.stringify(data.values ?? {});
  const boardNow = useRef({ id, values: boardValues });
  boardNow.current = { id, values: boardValues };
  const sent = useRef<string | null>(null);
  const lastBoard = useRef(boardValues);
  useEffect(() => {
    const prev = JSON.parse(lastBoard.current) as Record<string, Value>;
    lastBoard.current = boardValues;
    const next = JSON.parse(boardValues) as Record<string, Value>;
    if (pending.current || active) return;
    setValues(next);
  }, [boardValues]); // eslint-disable-line react-hooks/exhaustive-deps

  const changed = changedIn(values);
  const nChanged = Object.keys(changed).length;
  const changedKey = JSON.stringify(changed);

  // The live pages follow the controls; a page that (re)loads asks, and gets them again.
  const postKey = JSON.stringify(forPages(values).map((p) => [p.t.id, p.values]));
  useEffect(() => {
    if (!activeOwner) return;
    for (const p of forPages(values)) postFrame(p.t.id, { freym: "settings-set", values: p.values });
  }, [activeOwner, postKey, changedKey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!activeOwner || !targetIds) return;
    return onFrameMessage((d, w) => {
      if ((d as { freym?: unknown })?.freym !== "settings") return;
      const p = forPagesRef.current(valuesRef.current).find((x) => x.t.id === nodeOfWindow(w));
      if (p) postFrame(p.t.id, { freym: "settings-set", values: p.values });
    });
  }, [activeOwner, targetIds]);
  // The pages stay live while this node is selected, pinned, or holds values: App's `kept` (it holds off screen too).

  const write = useCallback(
    (next: Record<string, Value>) => {
      if (pending.current) clearTimeout(pending.current.timer);
      const go = () => {
        pending.current = null;
        valuesWaiting.delete(id);
        const vals = changedIn(next);
        // The board's values now, not at the press: the write before this one may have just come back. (Another id: the
        // pinned panel has gone to another settings node.)
        const now = JSON.stringify(vals);
        if (sent.current === boardNow.current.values) sent.current = null;
        if (boardNow.current.id !== id || sent.current !== null || now !== boardNow.current.values) {
          sent.current = now;
          ctx.setValues(id, vals);
        }
      };
      pending.current = { timer: setTimeout(go, WRITE_MS), go };
      valuesWaiting.set(id, () => (clearTimeout(pending.current?.timer), go()));
    },
    [changedIn, id, ctx],
  );
  const onSet = useCallback(
    (k: string, v: Value) => {
      ctx.wakeSettings(id);
      setSaved(false);
      setValues((cur) => {
        if (cur[k] === v) return cur;
        const next = { ...cur, [k]: v };
        write(next);
        return next;
      });
    },
    [write, id, ctx],
  );
  const onReset = useCallback(
    (k: string) => {
      ctx.wakeSettings(id);
      setValues((cur) => {
        const { [k]: _gone, ...rest } = cur;
        const next = rest;
        write(next);
        return next;
      });
    },
    [write, id, ctx],
  );
  const resetAll = () => {
    ctx.wakeSettings(id);
    const next = {};
    setValues(next);
    write(next);
  };
  const onActive = useCallback(
    (k: string | null) => {
      if (k) ctx.wakeSettings(id);
      setActive(k);
    },
    [id, ctx],
  );
  const canWrite = Boolean(decl);
  /** One page's file takes its values. False: it did not (the note says why); then the values stay on the node. */
  const saveOne = async (p: (typeof pages)[number], now: Record<string, Value>) => {
    const res = await ctx.settingsSave(p.t.id, p.sha, now);
    if (!res || !("stale" in res)) return res && { sha: res.sha, decl: p.decl, applied: now };
    // The page file changed since its settings were shown (e.g. a bundler rebuild): refresh declaration & sha.
    // If only unrelated HTML/asset hashes changed (same type/default/options for edited params), retry once.
    const fresh = await ctx.settingsInfo(p.t.id).catch(() => null);
    if (fresh) setInfos((cur) => ({ ...cur, [p.t.id]: fresh }));
    if (!fresh?.decl || fresh.sha === p.sha) return false;
    const same = Object.keys(now).every((k) => {
      const a = p.decl.params[k];
      const b = fresh.decl!.params[k];
      return Boolean(a && b && a.type === b.type && a.default === b.default && JSON.stringify(a.options ?? null) === JSON.stringify(b.options ?? null));
    });
    if (!same) return false;
    const applied = valuesFor(fresh.decl, values);
    if (!Object.keys(applied).length) return { sha: fresh.sha, decl: fresh.decl, applied };
    const again = await ctx.settingsSave(p.t.id, fresh.sha, applied);
    return again && !("stale" in again) ? { sha: again.sha, decl: fresh.decl, applied } : false;
  };
  const makeDefault = async () => {
    if (!pages.length || !nChanged || busy) return;
    setBusy(true);
    try {
      const todo = pages.map((p) => ({ p, now: valuesFor(p.decl, values) })).filter((x) => Object.keys(x.now).length);
      const saved: BoardNode[] = [];
      const files = new Set<string>();
      // Each control as a page that had another value declares it.
      const params = Object.fromEntries(Object.keys(changed).flatMap((k) => (todo.find((x) => k in x.now) ? [[k, todo.find((x) => k in x.now)!.p.decl.params[k]]] : [])));
      const noteFor = (on: BoardNode[]) => defaultsNote({ params }, changed, on.map((t) => t.title || t.id));
      for (const { p, now } of todo) {
        // Nodes that show the same file: one write. A clone: its own values take the change, below (its file is shared).
        if (p.t.preset || files.has(p.t.src!)) continue;
        files.add(p.t.src!);
        const r = await saveOne(p, now);
        if (!r) {
          // The values stay on the node, for the pages that did not get them. The files before this one have their undo
          // step and their comment now: the next press finds nothing to change in them.
          if (saved.length) await ctx.settingsSaved(id, saved.map((t) => t.id), noteFor(saved), true);
          return;
        }
        if (Object.keys(r.applied).length) saved.push(p.t);
        // Advance local sha & defaults right away so a quick second press never sends a stale sha before SSE arrives.
        const decl = withOwn(r.decl, r.applied);
        setInfos((cur) => ({ ...cur, ...Object.fromEntries(pages.filter((x) => x.t.src === p.t.src).map((x) => [x.t.id, { sha: r.sha, decl }])) }));
      }
      for (const { p, now } of todo) if (p.t.preset) ctx.setPreset(p.t.id, { ...p.t.preset, ...now });
      if (pending.current) clearTimeout(pending.current.timer);
      pending.current = null;
      valuesWaiting.delete(id);
      setValues({});
      if (!saved.length) {
        ctx.setValues(id, {});
        setSaved("saved");
        return;
      }
      const done = await ctx.settingsSaved(id, saved.map((t) => t.id), noteFor(saved));
      setSaved(done.sent ? "sent" : "saved");
    } finally {
      setBusy(false);
    }
  };
  const clone = async () => {
    if (!pages.length || busy) return;
    setBusy(true);
    await ctx.settingsClone(pages.map((p) => ({ node: p.t.id, sha: p.sha })), changed);
    setBusy(false);
  };

  const many = targets.length > 1;
  const meta = !target ? "no page" : many ? `${targets.length} pages` : target.title;
  const linkLabel = "Copy link";
  return {
    ctx,
    target,
    info,
    error,
    decl,
    values,
    active,
    saved,
    busy,
    own,
    nChanged,
    canWrite,
    many,
    meta,
    defaultWords: own
      ? "Keep these values as this clone's own (the page's file and the nodes that share it stay as they are)"
      : `Write these values into ${many ? "the pages as their" : "the page as its"} defaults and send them to the agent, for the project's code and later designs`,
    linkLabel,
    onSet,
    onReset,
    resetAll,
    onActive,
    makeDefault,
    clone,
  };
}

function SettingsNodeView({ id, data, selected, width }: NodeProps<SettingsNodeType>) {
  const ctx = useContext(BoardCtx);
  const pinned = ctx.pinnedSettingsId === id;
  const s = useSettingsController(id, data, !pinned);
  const w = Math.round(width ?? data.w);
  // Decoupled zoom gate (0 selector calls during pan; re-renders only when threshold flips).
  const labelled = useZoomGate(w, 56);
  const toolsFit = useZoomGate(w, 250);
  const sharpK = useSharpScale(id, w, Math.round(data.h));
  const sharpRef = useRef(sharpK);
  sharpRef.current = sharpK;
  const [cardH, setCardH] = useState<number | null>(null);

  // Its height is its rows' (measured here; the CLI only guessed it). Not while it reads the page's settings: that
  // one-line box is no height of the node.
  const card = useRef<HTMLDivElement>(null);
  const reading = Boolean(s.target) && !s.info && !s.error;
  const readingRef = useRef(reading);
  readingRef.current = reading;
  const pinnedRef = useRef(pinned);
  pinnedRef.current = pinned;
  useLayoutEffect(() => {
    const el = card.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const h = Math.ceil(el.offsetHeight);
      if (h > 0) setCardH((cur) => (cur === h ? cur : h));
      if (!readingRef.current && !pinnedRef.current && sharpRef.current === 1) ctx.setHeight(id, h);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps

  const onPinClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    const r = card.current?.getBoundingClientRect();
    ctx.togglePinSettings(id, r ? { x: r.left, y: r.top } : undefined);
  };

  return (
    <div
      className={`bd-settings nokey${selected ? " selected" : ""}${s.nChanged || s.saved ? " dirty" : ""}${pinned ? " pinned" : ""}${ctx.flash.has(id) ? " flash" : ""}`}
      style={{ "--w": w } as CSSProperties}
    >
      {labelled && (
        <div className="bd-label">
          <NodeTitle title={data.title} onRename={(next) => ctx.setTitle(id, next)} />
          <span className="bd-meta bd-s-meta">{s.meta}</span>
          <span className="bd-tools bd-s-tools">
            <IconButton
              on={pinned}
              className="bd-s-pin nodrag"
              title={pinned ? "Unpin settings" : "Pin settings to screen (sticky while scrolling)"}
              label={pinned ? "Unpin settings" : "Pin settings to screen"}
              aria-pressed={pinned}
              onClick={onPinClick}
            >
              {svg(PIN)}
            </IconButton>
            {(selected || toolsFit || pinned) && (
              <>
                <IconButton
                  className="bd-s-link nodrag"
                  title={`${s.linkLabel} (⌘L)`}
                  label={s.linkLabel}
                  onClick={(e) => {
                    e.stopPropagation();
                    ctx.copyLink([id]);
                  }}
                >
                  <Link size={14} variant="outline" />
                </IconButton>
                {s.canWrite && (
                  <>
                    <IconButton className="nodrag" label="Reset all" disabled={!s.nChanged} onClick={(e) => { e.stopPropagation(); s.resetAll(); }}>
                      {svg(RESET)}
                    </IconButton>
                    <button className="bd-s-pill nodrag" title={s.many ? "A copy of each page with these settings" : "A copy of the page with these settings"} disabled={s.busy} onClick={(e) => { e.stopPropagation(); void s.clone(); }}>
                      Clone
                    </button>
                    <button className={`bd-s-pill nodrag${s.nChanged ? " main" : s.saved ? " done" : ""}`} title={s.defaultWords} disabled={!s.nChanged || s.busy} onClick={(e) => { e.stopPropagation(); void s.makeDefault(); }}>
                      {s.saved && !s.nChanged ? (s.saved === "sent" ? "Sent to the agent" : "Default saved") : "Make default"}
                    </button>
                  </>
                )}
              </>
            )}
          </span>
        </div>
      )}
      <div className="bd-s-slot" style={sharpK > 1 && cardH ? { width: w, height: cardH } : undefined}>
        <div className="bd-s-sharp" style={sharpK > 1 ? { width: Math.round(w * sharpK), transform: `scale(${1 / sharpK})` } : undefined}>
          <div
            ref={card}
            className="bd-s-card"
            style={{
              ...(labelled && !pinned ? {} : { pointerEvents: "none" }),
              ...(sharpK > 1 ? { width: w, zoom: sharpK } : {}),
            }}
          >
            {s.decl ? (
              <SettingsRows decl={s.decl} values={s.values} onSet={s.onSet} onReset={s.onReset} active={s.active} onActive={s.onActive} width={w} />
            ) : (
              <div className="bd-s-empty">{!s.target ? "No page is wired to these settings." : s.error ?? "Reading the page's settings…"}</div>
            )}
          </div>
        </div>
        {pinned && (
          <div className="bd-s-pinned-veil">
            <button className="bd-s-unpin-pill nodrag" onClick={onPinClick}>
              {svg(PIN, 13)}
              <span>Pinned · Unpin</span>
            </button>
          </div>
        )}
      </div>
      <Handle type="source" position={Position.Right} isConnectable={false} className="bd-port out" />
    </div>
  );
}

export const SettingsNode = memo(SettingsNodeView);

/** Clamp a floating sticky settings panel safely inside the viewport. */
function clampFloatPos(x: number, y: number, w: number): { x: number; y: number } {
  const vw = typeof window !== "undefined" ? canvasW() : 1200;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  const pad = 16;
  const minY = 60;
  const maxX = Math.max(pad, vw - w - pad);
  const maxY = Math.max(minY, vh - 160);
  return {
    x: Math.round(Math.min(maxX, Math.max(pad, x))),
    y: Math.round(Math.min(maxY, Math.max(minY, y))),
  };
}

/**
 * Floating viewport-sticky Settings panel: stays crisp at 1:1 UI scale while scrolling/panning
 * down long pages, draggable to any part of the screen, scrollable when taller than the viewport.
 */
export function PinnedSettingsPanel({ node, anchor }: { node: BoardNode; anchor?: { x: number; y: number } }) {
  const s = useSettingsController(node.id, node, true);
  const [vw, setVw] = useState(() => (typeof window !== "undefined" ? canvasW() : 1200));
  const panelW = Math.min(Math.max(Math.round(node.w || 368), 368), Math.min(420, Math.max(240, vw - 32)));
  const [pos, setPos] = useState<{ x: number; y: number }>(() =>
    anchor ? clampFloatPos(anchor.x, anchor.y - 36, panelW) : clampFloatPos(16, 68, panelW),
  );
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{ dx: number; dy: number } | null>(null);

  // Re-anchor smoothly when switching to a different pinned settings node.
  const prevId = useRef(node.id);
  useEffect(() => {
    if (prevId.current === node.id) return;
    prevId.current = node.id;
    setPos(anchor ? clampFloatPos(anchor.x, anchor.y - 36, panelW) : clampFloatPos(16, 68, panelW));
  }, [node.id, anchor, panelW]);

  // Keep inside viewport on window resize.
  useEffect(() => {
    const onResize = () => {
      setVw(canvasW());
      setPos((cur) => clampFloatPos(cur.x, cur.y, panelW));
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [panelW]);

  const onHeadDown = (e: RPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest("button, input, a")) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = { dx: e.clientX - pos.x, dy: e.clientY - pos.y };
    setDragging(true);
  };
  const onHeadMove = (e: RPointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    setPos(clampFloatPos(e.clientX - dragRef.current.dx, e.clientY - dragRef.current.dy, panelW));
  };
  const onHeadUp = (e: RPointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    setDragging(false);
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      /* released already */
    }
  };

  return (
    <div
      className={`bd-s-float nokey${dragging ? " dragging" : ""}${s.nChanged || s.saved ? " dirty" : ""}`}
      style={{ left: pos.x, top: pos.y, width: panelW }}
      onWheel={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      <div
        className="bd-s-float-head"
        onPointerDown={onHeadDown}
        onPointerMove={onHeadMove}
        onPointerUp={onHeadUp}
        onPointerCancel={onHeadUp}
      >
        <div className="bd-s-float-title">
          <span className="bd-s-float-name" title={node.title}>{node.title || "Settings"}</span>
          <span className="bd-s-float-meta" title={s.meta}>{s.meta}</span>
        </div>
        <span className="bd-s-float-tools">
          <IconButton
            on
            className="bd-s-pin"
            label="Unpin settings"
            aria-pressed={true}
            onClick={(e) => {
              e.stopPropagation();
              s.ctx.togglePinSettings(node.id);
            }}
          >
            {svg(PIN)}
          </IconButton>
          <IconButton
            className="bd-s-link"
            title={`${s.linkLabel} (⌘L)`}
            label={s.linkLabel}
            onClick={(e) => {
              e.stopPropagation();
              s.ctx.copyLink([node.id]);
            }}
          >
            <Link size={14} variant="outline" />
          </IconButton>
          {s.canWrite && (
            <>
              <IconButton label="Reset all" disabled={!s.nChanged} onClick={(e) => { e.stopPropagation(); s.resetAll(); }}>
                {svg(RESET)}
              </IconButton>
              <button className="bd-s-pill" title={s.many ? "A copy of each page with these settings" : "A copy of the page with these settings"} disabled={s.busy} onClick={(e) => { e.stopPropagation(); void s.clone(); }}>
                Clone
              </button>
              <button
                className={`bd-s-pill${s.nChanged ? " main" : s.saved ? " done" : ""}`}
                title={s.defaultWords}
                disabled={!s.nChanged || s.busy}
                onClick={(e) => { e.stopPropagation(); void s.makeDefault(); }}
              >
                {s.saved && !s.nChanged ? (s.saved === "sent" ? "Sent to the agent" : "Default saved") : "Make default"}
              </button>
            </>
          )}
        </span>
      </div>
      <div className="bd-s-float-body">
        {s.decl ? (
          <SettingsRows decl={s.decl} values={s.values} onSet={s.onSet} onReset={s.onReset} active={s.active} onActive={s.onActive} width={panelW} />
        ) : (
          <div className="bd-s-empty">{!s.target ? "No page is wired to these settings." : s.error ?? "Reading the page's settings…"}</div>
        )}
      </div>
    </div>
  );
}
