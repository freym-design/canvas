// Inline node title inside .bd-label (HtmlNode and SettingsNode): double-click to rename,
// Enter or blur commits (with ⌘Z undo via BoardCtx.setTitle), Esc cancels.
import { useEffect, useRef } from "react";
import { useNodeId } from "@xyflow/react";
import { useDraft } from "./draft";
import { composing } from "./keys";

const MAX_TITLE = 200; // matches MAX.title in src/store.ts

export function NodeTitle({ title, onRename }: { title: string; onRename: (next: string) => Promise<boolean> | void }) {
  const canRename = true;
  const nodeId = useNodeId();
  const edit = useDraft(nodeId && `title:${nodeId}`, (s) => s.trim().slice(0, MAX_TITLE), onRename);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const el = inputRef.current;
    if (!edit.editing || edit.back || !el) return;
    el.focus();
    el.select();
  }, [edit.editing]); // eslint-disable-line react-hooks/exhaustive-deps

  if (edit.editing) {
    return (
      <input
        ref={inputRef}
        className="bd-title-input nodrag nopan nowheel"
        aria-label="Node name"
        value={edit.text}
        maxLength={MAX_TITLE}
        onChange={(e) => edit.type(e.target.value)}
        onBlur={() => edit.close(true)}
        onPointerDown={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={(e) => e.stopPropagation()}
        onDoubleClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (composing(e.nativeEvent)) return;
          if (e.key === "Enter") {
            e.preventDefault();
            edit.close(true);
          } else if (e.key === "Escape") {
            e.preventDefault();
            edit.close(false);
          }
        }}
      />
    );
  }

  return (
    <span
      className="bd-title"
      title={canRename ? `${title} · double-click to rename` : title}
      onDoubleClick={
        canRename
          ? (e) => {
              e.stopPropagation();
              e.preventDefault();
              edit.open(title);
            }
          : undefined
      }
    >
      {title}
    </span>
  );
}
