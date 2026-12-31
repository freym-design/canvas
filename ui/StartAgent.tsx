// How to start an agent for this board, in two places: the «waiting» list (ui/WaitingPanel.tsx) and «Start one» in the
// task field (ui/TaskField.tsx). Copy updated per UX audit 02C / 02D.
import { WATCH_COMMAND } from "./clip";
import { CopyMark, useCopyMark } from "./CopyMark";

export function StartAgent({
  folder,
  compact = false,
}: {
  /** The project's folder on the Mac, home as "~". */
  folder?: string;
  /** Quiet single-line footer variant inside WaitingPanel (02C). */
  compact?: boolean;
}) {
  const copyKey = useCopyMark(WATCH_COMMAND);
  if (compact) {
    return (
      <div className="bd-wait-foot">
        <span>
          Or run <code>{WATCH_COMMAND}</code> in this folder.
        </span>
        <button
          type="button"
          className="bd-wait-foot-copy"
          title={`Copy «${WATCH_COMMAND}»: paste it in your agent chat`}
          aria-label={`Copy ${WATCH_COMMAND}`}
          onMouseDown={(e) => e.preventDefault()}
          onClick={copyKey.copy}
        >
          <CopyMark state={copyKey} />
        </button>
      </div>
    );
  }
  const where = folder ? <b>{folder}</b> : "this project folder";
  return (
    <>
      <p className="bd-wait-line dim">Open your agent in {where} and paste this command into its chat.</p>
      <div className="bd-wait-cmd">
        <code>{WATCH_COMMAND}</code>
        <button
          className="bd-wait-copy"
          title={`Copy «${WATCH_COMMAND}»: paste it in your agent chat, in this project's folder`}
          aria-label={`Copy ${WATCH_COMMAND}`}
          onMouseDown={(e) => e.preventDefault()}
          onClick={copyKey.copy}
        >
          <CopyMark state={copyKey} />
        </button>
      </div>
    </>
  );
}
