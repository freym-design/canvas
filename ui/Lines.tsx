// One line per item: the rows of the corner's lists. A mark, the words, where it is, the time; a press shows it on the board. The first few, then «Show all N»,
// at most 60 («and N more»). `tools`: small buttons at the end (send, resolve, take back).
//   ● Which of the two hero lines stays?              Hero   18 min
import { useState, type ReactNode } from "react";
import { since } from "./clip";

export type Line = {
  id: string;
  mark?: ReactNode;
  /** A name before the words. */
  text: string;
  /** Its node («Hero»), who works on it («lead · 5/7»), the number of its results. */
  where?: string;
  /** The page's name, when it is another page than the open one. */
  away?: string;
  /** Since when, in ms (none: no time). */
  at?: number;
  /** Its thread is open on the board. */
  active?: boolean;
  /** Dealt with: paler. */
  quiet?: boolean;
  /** A press also shows these words in full, in the row (a task that is not sent has no other place for them). */
  full?: string;
  show: () => void;
  tools?: LineTool[];
};
export type LineTool = { label: string; title: string; icon: ReactNode; run: () => Promise<unknown> | void };

/** Rows before «Show all N». */
const FIRST = 6;
/** At most this many rows (a page can have hundreds): «and N more» after them. */
const MOST = 60;

export function LineRow({ line: l, open, now }: { line: Line; open?: boolean; now: number }) {
  const [busy, setBusy] = useState(false);
  const words = l.text;
  return (
    <div className={`bd-line${l.active ? " active" : ""}${l.quiet ? " quiet" : ""}`}>
      <button className={`bd-nrow${open ? " full" : ""}`} data-row={l.id} onClick={l.show} title={[words, [l.where, l.away].filter(Boolean).join(" · ")].filter(Boolean).join("\n")}>
        {l.mark && <span className="bd-nrow-mark">{l.mark}</span>}
        <span className="bd-nrow-text">
          {open && l.full ? l.full : l.text}
        </span>
        {(l.where || l.away) && (
          <span className={`bd-nrow-where${l.away ? " away" : ""}`}>
            {l.where && <span className="bd-nrow-node">{l.where}</span>}
            {l.away && <span className="bd-nrow-page">{l.where ? "· " : ""}{l.away}</span>}
          </span>
        )}
        {l.at !== undefined && <span className="bd-nrow-time">{since(Math.max(0, now - (l.at || now)))}</span>}
      </button>
      {l.tools?.map((t) => (
        <button
          key={t.title}
          className="bd-line-tool"
          title={t.title}
          aria-label={t.label}
          disabled={busy}
          onClick={() => {
            const r = t.run();
            if (!r) return;
            setBusy(true);
            void r.catch(() => {}).finally(() => setBusy(false));
          }}
        >
          {t.icon}
        </button>
      ))}
    </div>
  );
}

export function Lines({ items, first = FIRST }: { items: Line[]; first?: number }) {
  const [all, setAll] = useState(false);
  const [full, setFull] = useState<string | null>(null);
  const now = Date.now();
  return (
    <>
      {items.slice(0, all ? MOST : first).map((l) => (
        <LineRow
          key={l.id}
          now={now}
          open={full === l.id}
          line={l.full === undefined ? l : { ...l, show: () => (l.show(), setFull((f) => (f === l.id ? null : l.id))) }}
        />
      ))}
      {all && items.length > MOST && <div className="bd-nrest">and {items.length - MOST} more</div>}
      {items.length > first && (
        <button className="bd-wmore" aria-expanded={all} onClick={() => setAll((a) => !a)}>
          {all ? "Show less" : `Show all ${items.length}`}
        </button>
      )}
    </>
  );
}

/** The small list under a mark while the pointer is on it: to read; a press on the mark keeps the list, with its buttons. */
export function Peek({ items, hint, label }: { items: Line[]; hint?: string; label: string }) {
  const now = Date.now();
  return (
    <div className="bd-peek bd-panel" role="region" aria-label={label}>
      {hint && <p className="bd-peek-hint">{hint}</p>}
      {items.slice(0, FIRST).map((l) => (
        <LineRow key={l.id} now={now} line={{ ...l, tools: undefined, at: undefined }} />
      ))}
      {items.length > FIRST && <div className="bd-nrest">and {items.length - FIRST} more</div>}
    </div>
  );
}
