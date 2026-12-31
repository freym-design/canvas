import { useState, type ReactNode } from "react";
import { ChevronRight } from "./icons";
import { Lines, type Line } from "./Lines";

export type Group = { key: string; name: string; count: number; mark?: ReactNode; lines: () => Line[]; act?: { label: string; run: () => void } };

/** Open at the start: the user's own groups; with none of them, the first one. */
const YOURS = new Set(["asks", "new"]);

export function EveryPanel({ groups }: { groups: Group[] }) {
  const [open, setOpen] = useState<Set<string>>(() => (groups.some((g) => YOURS.has(g.key)) ? new Set(YOURS) : new Set(groups.slice(0, 1).map((g) => g.key))));
  const toggle = (key: string) =>
    setOpen((cur) => {
      const next = new Set(cur);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  return (
    <div className="bd-working bd-new bd-every bd-panel" role="region" aria-label="Everything in one window">
      {groups.map((g) => {
        const on = open.has(g.key);
        return (
          <section key={g.key} className={g.key}>
            <div className="bd-fold">
              <button className="bd-fold-head" aria-expanded={on} onClick={() => toggle(g.key)}>
                {g.mark && <span className="bd-nrow-mark">{g.mark}</span>}
                {g.name}
                <b>{g.count}</b>
                <ChevronRight size={12} variant="outline" animate="none" />
              </button>
              {on && g.act && (
                <button className="bd-ncheck" onClick={g.act.run}>
                  {g.act.label}
                </button>
              )}
            </div>
            {on && <Lines items={g.lines()} first={5} />}
          </section>
        );
      })}
    </div>
  );
}
