// The «waiting» panel (UX audit 02C):
// Uses shared calm RecoveryCard when no agent is running: waiting clock illustration, saved-comments title,
// 1-click Start button + Switch agent secondary action, and a quiet `freym watch` footer.
// When no agent is connected there is nothing to start: the three agents, and a press opens the setup of one.
// When an agent watches and comments still wait, lists them as before.
import { Lines, type Line } from "./Lines";
import { RecoveryCard, type RecoveryAction } from "./RecoveryCard";
import { StartAgent } from "./StartAgent";

/** A comment that waits for an agent (src/working.ts `waitRows` + where it is). */
export type WaitItem = {
  id: string;
  /** The comment's first line. */
  line: string;
  /** Its node's title; «canvas» for a comment on the empty canvas; «removed» when its node is gone. */
  where: string;
  page: string;
  pageName: string;
  /** When it was sent (or sent again), ms. */
  at: number;
};

/** The agents to choose from when none is connected (02C «No agent»). */
export type AgentChoice = { agents: { id: string; name: string; note: string }[]; pick: (id: string) => void };

export function WaitingPanel({
  lines,
  free,
  folder,
  choice,
  agentLabel,
  onStartAgent,
  onSwitchAgent,
}: {
  lines: Line[];
  /** No agent takes (some of) these now: the panel says how to start one. */
  free: boolean;
  /** The project's folder on the Mac, home as "~". */
  folder?: string;
  choice?: AgentChoice;
  /** Ready local agent label (e.g. "Claude Code"). */
  agentLabel?: string;
  /** Start the managed agent directly on these waiting comments. */
  onStartAgent?: () => void;
  /** Open the agent picker / switch to another agent. */
  onSwitchAgent?: () => void;
}) {
  const n = lines.length;
  const title =
    n === 1
      ? "1 saved comment is waiting for an agent"
      : `${n} saved comments are waiting for an agent`;
  const actions: RecoveryAction[] = [];
  if (onStartAgent) actions.push({ label: `Start ${agentLabel || "agent"}`, onClick: onStartAgent, variant: "primary" });
  if (onSwitchAgent) actions.push({ label: "Switch agent", onClick: onSwitchAgent, variant: "soft" });
  return (
    <div className="bd-working bd-new bd-waiting bd-panel" role="region" aria-label="Comments that wait for an agent">
      {free && choice ? (
        <RecoveryCard
          scenario="no-agent"
          body={n === 1 ? "Your comment is saved." : `Your ${n} comments are saved.`}
          options={choice.agents.map((a) => ({ ...a, go: "Connect", onClick: () => choice.pick(a.id) }))}
          footer={<div className="bd-wait-foot">You can also drop HTML or images onto the canvas.</div>}
          className="bd-wait-card"
        />
      ) : free ? (
        <RecoveryCard
          scenario={onStartAgent ? "waiting" : "no-agent"}
          title={title}
          actions={actions}
          footer={<StartAgent folder={folder} compact />}
          className="bd-wait-card"
        />
      ) : (
        <>
          <div className="bd-nhead">
            <span>Waiting · {n}</span>
          </div>
          <p className="bd-wait-line dim">The watcher is running. These comments still wait for an agent.</p>
          <Lines items={lines} />
        </>
      )}
    </div>
  );
}
