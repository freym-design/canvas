// The «new» list: what the agent finished and you have not looked at. Before, an answer was in «↩
// replies» and its results in «● new»: one finished task counted two times. Now an answer and the results that it names
// are one row (src/working.ts `newRows`); a result that no answer names has its own row.
//   New · 3                                    Mark all as seen
//   ✓ Three hands, pick one     Hand tool · 3 results    22 min
//   ✓ F3 · narrow                                        40 min
// A press shows THAT item: an answer opens its thread (a task: its row in «done»), a result is shown on its page.
import { Lines, type Line } from "./Lines";
import { PIN, svg } from "./SettingsRows";

export function NewPanel({
  lines,
  seenAll,
  pinned = false,
  onTogglePin,
}: {
  lines: Line[];
  seenAll: () => void;
  pinned?: boolean;
  onTogglePin?: () => void;
}) {
  return (
    <div className={`bd-working bd-new bd-panel${pinned ? " pinned" : ""}`} role="region" aria-label="What the agent finished, newest first">
      <div className="bd-nhead">
        <span>New · {lines.length}</span>
        <span className="bd-nhead-acts">
          <button className="bd-ncheck" onClick={seenAll}>
            Mark all as seen
          </button>
          {onTogglePin && (
            <button
              type="button"
              className={`bd-npin${pinned ? " on" : ""}`}
              aria-pressed={pinned}
              aria-label={pinned ? "Unpin New list" : "Pin New list open"}
              title={pinned ? "Unpin list" : "Pin list open while reviewing New"}
              onClick={onTogglePin}
            >
              {svg(PIN, 12)}
            </button>
          )}
        </span>
      </div>
      <Lines items={lines} />
    </div>
  );
}
