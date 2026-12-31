// The «…» on the «Pages» line: the project's folder and the archived pages.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { copyText } from "./clip";
import { Switch } from "./parts";

export type ProjectPanelProps = {
  project: string;
  /** The project's folder, home as "~". */
  folder?: string;
  /** The archived pages (n = 0: no row). */
  archived: { n: number; on: boolean; toggle: () => void };
};

export function ProjectPanel({ at, onClose, project, folder, archived }: ProjectPanelProps & { at: { top: number; left: number }; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const [top, setTop] = useState(at.top);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    const down = (e: Event) => {
      if (ref.current && !ref.current.contains(e.target as Node) && !(e.target as HTMLElement).closest?.(".bd-pages-more")) close.current();
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && close.current();
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("keydown", key);
    };
  }, []);
  useLayoutEffect(() => {
    const h = ref.current?.offsetHeight ?? 0;
    const t = Math.max(8, Math.min(at.top, window.innerHeight - h - 8));
    if (t !== top) setTop(t);
  });
  return createPortal(
    <div ref={ref} className="bd-menu bd-board-set bd-panel" role="dialog" aria-label="Project settings" style={{ top, left: at.left }}>
      <div className="bd-set-head">
        <div className="bd-set-title" title={project}>
          {project}
        </div>
      </div>
      {folder && (
        <div className="bd-set">
          <div className="bd-set-row">
            <span>Project folder</span>
            <button
              type="button"
              className="bd-folder-copy"
              onClick={() =>
                void copyText(folder).then((ok) => {
                  if (!ok) return;
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                })
              }
            >
              {copied ? "Copied" : "Copy path"}
            </button>
          </div>
          <span className="bd-set-path" title={folder}>
            {folder}
          </span>
        </div>
      )}
      {archived.n > 0 && (
        <div className="bd-set">
          <div className="bd-set-row clickable" onClick={(e) => !(e.target as HTMLElement).closest("button") && archived.toggle()}>
            <span>Show archived pages · {archived.n}</span>
            <Switch on={archived.on} label="Show archived pages" onClick={archived.toggle} />
          </div>
        </div>
      )}
    </div>,
    document.body,
  );
}
