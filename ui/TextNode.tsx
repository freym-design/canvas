// A text node: a title or a note on the canvas, in canvas units, so it scales with the zoom like
// the pages around it. A title is plain text, sizes itself to its text and has five sizes (a bar
// above it when it is the one selected node). A note is Markdown (ui/markdown.tsx): it has a width,
// and its height is its text's; this canvas measures it and writes the real height to the board.
// Double-click to edit. A title: Enter saves, Shift+Enter is a new line, Esc cancels. A note:
// Enter is a new line, ⌘Enter, Esc or a click away saves, ⌘B / ⌘I make the selection bold / italic.
import { memo, useContext, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { NodeResizeControl, NodeToolbar, type Node, type NodeProps } from "@xyflow/react";
import { TEXT_SIZES, type BoardNode } from "./api";
import { copyText } from "./clip";
import { BoardCtx } from "./ctx";
import { useDraft } from "./draft";
import { Markdown } from "./markdown";
import { Checkmark, Link, Star } from "./icons";
import { composing, keyLetter } from "./keys";
import { NOTE_HINT, noteDraft } from "./noteTool";
import { useSharpScale } from "./sharpZoom";
import { useIsFarLod } from "./zoomStore";

export type TextNodeType = Node<BoardNode, "text">;

/**
 * What a point of a note is on, for a comment's pin: the line under it (a paragraph, a list item, a cell) and the
 * heading above it.
 */
export function textAt(nodeId: string, clientX: number, clientY: number): { sel: string; fx: number; fy: number; tag: string; text: string } | undefined {
  const node = [...document.querySelectorAll<HTMLElement>(".react-flow__node")].find((e) => e.dataset.id === nodeId);
  const hit = node && document.elementsFromPoint(clientX, clientY).find((e) => node.contains(e) && e.closest(".bd-text-body"));
  const body = hit?.closest(".bd-text-body");
  if (!hit || !body) return undefined;
  const words = (e: Element) => (e.textContent ?? "").replace(/\s+/g, " ").trim();
  const y = (e: Element) => e.getBoundingClientRect().top;
  // Between two lines (a gap of the note): the last line above the point.
  const lines = [...body.querySelectorAll("li, p, td, th, pre, h1, h2, h3, h4, h5, h6")].filter((e) => words(e));
  const own = hit.closest("li, p, td, th, pre, h1, h2, h3, h4, h5, h6");
  const line = (own && body.contains(own) ? own : lines.filter((e) => y(e) <= clientY).pop()) ?? body;
  const head = lines.filter((e) => /^H\d$/.test(e.tagName) && e !== line && y(e) <= y(line)).pop();
  const r = line.getBoundingClientRect();
  const part = (v: number, size: number) => (size ? Math.max(0, Math.min(1, v / size)) : 0);
  const tag = line === body ? "text" : line.tagName.toLowerCase();
  return { sel: head ? `${tag} under «${words(head).slice(0, 80)}»` : tag, fx: part(clientX - r.left, r.width), fy: part(clientY - r.top, r.height), tag, text: words(line).slice(0, 120) };
}

/** Wrap the textarea's selection in a mark (**, *): ⌘B, ⌘I. */
function wrap(el: HTMLTextAreaElement, mark: string, set: (v: string) => void) {
  const { selectionStart: a, selectionEnd: b, value } = el;
  const inner = value.slice(a, b);
  const on = value.slice(a - mark.length, a) === mark && value.slice(b, b + mark.length) === mark;
  const next = on ? value.slice(0, a - mark.length) + inner + value.slice(b + mark.length) : value.slice(0, a) + mark + inner + mark + value.slice(b);
  set(next);
  const shift = on ? -mark.length : mark.length;
  requestAnimationFrame(() => el.setSelectionRange(a + shift, b + shift));
}

function TextView({ id, data, selected, width, height }: NodeProps<TextNodeType>) {
  const ctx = useContext(BoardCtx);
  const edit = useDraft(`text:${id}`, (s) => s.trim(), (words) => ctx.setText(id, words), ctx.doneEditing);
  const { editing, text: draft } = edit;
  const [copied, setCopied] = useState(false);
  const [linkCopied, setLinkCopied] = useState(false);
  const title = (data.style ?? "title") === "title";
  const size = data.size ?? "m";
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  // A phone (remote) writes too; it does not resize (only the Mac moves and resizes nodes).
  const canEdit = true;
  const noteW = Math.round(width ?? data.w);
  const noteH = Math.round(height ?? data.h);
  const farLod = useIsFarLod();
  const sharpK = useSharpScale(id, noteW, noteH, { enabled: !editing && !farLod });

  // React Flow hides a title until it has measured it, and a hidden input cannot take the
  // focus: try again on the next frames.
  useEffect(() => {
    if (!editing || edit.back) return;
    let raf = 0;
    let tries = 0;
    const focus = () => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      if (document.activeElement !== el && tries++ < 30) raf = requestAnimationFrame(focus);
    };
    focus();
    return () => cancelAnimationFrame(raf);
  }, [editing]); // eslint-disable-line react-hooks/exhaustive-deps

  const openEditor = () => edit.open(title ? (data.text ?? "") : noteDraft(data.text));
  useEffect(() => {
    if (ctx.editId === id && canEdit) openEditor();
  }, [ctx.editId, id, data.text]); // eslint-disable-line react-hooks/exhaustive-deps

  // A note's textarea grows with its text, so the note grows while you type.
  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!editing || title || !el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [editing, title, draft]);

  // The board only guessed a note's height (src/store.ts noteHeight): write the real one, so
  // placement and the overlap warnings see the note as it is. The owner's canvas only.
  useEffect(() => {
    const el = rootRef.current;
    if (title || editing || !canEdit || !el) return;
    let t = 0;
    const ro = new ResizeObserver(() => {
      clearTimeout(t);
      t = window.setTimeout(() => ctx.setHeight(id, Math.round(el.offsetHeight)), 400);
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
      clearTimeout(t);
    };
  }, [title, editing, canEdit, id, data.h, ctx.setHeight]);

  const commit = (save: boolean) => {
    edit.close(save);
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    e.stopPropagation();
    if (composing(e.nativeEvent)) return;
    const mod = e.metaKey || e.ctrlKey;
    if (title) {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        commit(true);
      }
      if (e.key === "Escape") commit(false);
      return;
    }
    if ((e.key === "Enter" && mod) || e.key === "Escape") {
      e.preventDefault();
      commit(true);
    }
    const l = keyLetter(e);
    if (mod && (l === "b" || l === "i")) {
      e.preventDefault();
      wrap(e.currentTarget, l === "b" ? "**" : "*", (next) => {
        edit.type(next);
      });
    }
  };

  const copy = () => {
    void copyText(data.text ?? "").then((ok) => {
      if (!ok) return ctx.say("Could not copy the text");
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    });
  };

  const copyLink = () => {
    ctx.copyLink([id]);
    setLinkCopied(true);
    setTimeout(() => setLinkCopied(false), 1500);
  };
  const linkKind = "";
  const sectionLinkLabel = `Copy ${linkKind}link to this section`;
  const noteLinkLabel = `Copy ${linkKind}link to this note`;

  const input = (
    <textarea
      ref={inputRef}
      className="bd-text-input nodrag nowheel"
      value={draft}
      wrap={title ? "off" : undefined}
      maxLength={title ? 4000 : 20000}
      spellCheck={!title}
      placeholder={title ? undefined : NOTE_HINT}
      onChange={(e) => {
        const v = e.target.value;
        edit.type(v);
      }}
      // Words that came back after a failed save are not selected: the next key would replace them.
      onFocus={(e) => (!edit.back && (title || data.text === "Note") ? e.target.select() : undefined)}
      onBlur={() => commit(true)}
      onKeyDown={onKey}
    />
  );

  return (
    <div
      ref={rootRef}
      className={`bd-text nokey ${title ? `title sz-${size}` : "note"}${selected ? " selected" : ""}${editing ? " editing" : ""}${ctx.flash.has(id) ? " flash" : ""}`}
      onDoubleClick={(e) => {
        e.stopPropagation();
        if (canEdit) openEditor();
      }}
    >
      {title && selected && !editing && (
        <NodeToolbar className="bd-sizes" isVisible>
          {canEdit &&
            TEXT_SIZES.map((s) => (
              <button key={s} className={`bd-size${s === size ? " on" : ""}`} title={`Title size ${s.toUpperCase()}`} onClick={() => s !== size && ctx.setSize(id, s)}>
                {s.toUpperCase()}
              </button>
            ))}
          {canEdit && <span className="bd-size-sep" aria-hidden />}
          <button
            className={`bd-size icon${linkCopied ? " copied" : ""}`}
            title={`${sectionLinkLabel} (⌘L)`}
            aria-label={sectionLinkLabel}
            onClick={copyLink}
          >
            {linkCopied ? <Checkmark size={14} variant="outline" /> : <Link size={14} variant="outline" />}
            {!canEdit && <span>{linkCopied ? "Copied" : "Copy link"}</span>}
          </button>
        </NodeToolbar>
      )}
      {!title && selected && !editing && (
        <NodeToolbar className="bd-sizes" isVisible>
          {canEdit && (
            <button className="bd-size" title="Edit the note (or double-click it)" onClick={openEditor}>
              Edit
            </button>
          )}
          <button className="bd-size" title="Copy the note's text (Markdown)" onClick={copy}>
            {copied ? "Copied" : "Copy"}
          </button>
          <span className="bd-size-sep" aria-hidden />
          <button
            className={`bd-size icon${linkCopied ? " copied" : ""}`}
            title={`${noteLinkLabel} (⌘L)`}
            aria-label={noteLinkLabel}
            onClick={copyLink}
          >
            {linkCopied ? <Checkmark size={14} variant="outline" /> : <Link size={14} variant="outline" />}
          </button>
        </NodeToolbar>
      )}
      {/* A note: only its width resizes (its height is its text's). */}
      {canEdit &&
        !title &&
        selected &&
        !editing &&
        (["left", "right"] as const).map((side) => (
          <NodeResizeControl
            key={side}
            position={side}
            resizeDirection="horizontal"
            className="bd-note-edge"
            autoScale={false}
            minWidth={240}
            onResizeStart={() => ctx.resizeStart(id)}
            onResizeEnd={(_e, r) => ctx.resizeEnd(id, r)}
          />
        ))}
      {/* The agent's ★ over its top right corner, one screen size at every zoom (comments are pins: ui/Pins.tsx). */}
      {!editing && (
        <span className="bd-text-badges">
          {ctx.notes[id]?.star && (
            <button className="bd-badge star nodrag" title="The agent's pick: open the note" onClick={() => ctx.openThread(id)}>
              <Star size={14} variant="outline" />
            </button>
          )}
        </span>
      )}
      {/* A title: the text (hidden while editing or sharp-zoomed) gives the exact 1x layout size. */}
      {title ? (
        <>
          <div className="bd-text-body" style={editing || sharpK > 1 ? { visibility: "hidden", pointerEvents: "none" } : undefined}>
            {editing ? draft + "​" : data.text}
          </div>
          {!editing && sharpK > 1 && (
            <div className="bd-sharp-overlay" style={{ width: "max-content", transform: `scale(${1 / sharpK})` }}>
              <div className="bd-text-body" style={{ zoom: sharpK }}>
                {data.text}
              </div>
            </div>
          )}
          {editing && input}
        </>
      ) : editing ? (
        input
      ) : (
        <>
          <div className="bd-text-body" style={sharpK > 1 ? { visibility: "hidden", pointerEvents: "none" } : undefined}>
            <Markdown text={data.text ?? ""} />
          </div>
          {sharpK > 1 && (
            <div className="bd-sharp-overlay" style={{ width: Math.round(noteW * sharpK), transform: `scale(${1 / sharpK})` }}>
              <div className="bd-text-body" style={{ zoom: sharpK, width: noteW }}>
                <Markdown text={data.text ?? ""} />
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}

export const TextNode = memo(TextView);
