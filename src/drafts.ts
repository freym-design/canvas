import { WORK_STALE_MS } from "./comment-work.js";

export type DraftNode = { id: string; src?: string; state?: string; createdAt: string; readyAt?: string; meta?: Record<string, unknown> };
type DraftComment = { id: string; agent?: string; replies: { by: string; at: string }[] };
type DraftJob = { id: string; by: string; at: string; doneAt?: string };
/** Work that goes on now: who does it, and when that agent last answered (0 = not yet). */
export type WorkNow = Map<string, { who: string; answered: number }>;

export const WORK_ID = /^[ctj]_[a-z0-9]{3,32}$/i;
/** The comment, task or job a node is made for. */
export const madeFor = (n: Pick<DraftNode, "meta">): string | undefined => (typeof n.meta?.for === "string" && WORK_ID.test(n.meta.for) ? n.meta.for : undefined);

const fromAgent = (by: string) => by !== "you" && !by.startsWith("you ");

/** `working`: the comments and tasks in work now (commentState says «working»). */
export function workNow(working: readonly DraftComment[], jobs: readonly DraftJob[], now: number, agent = "agent"): WorkNow {
  const out: WorkNow = new Map();
  for (const c of working) out.set(c.id, { who: c.agent ?? agent, answered: Math.max(0, ...c.replies.filter((r) => fromAgent(r.by)).map((r) => Date.parse(r.at) || 0)) });
  for (const j of jobs) if (!j.doneAt && now - (Date.parse(j.at) || 0) < WORK_STALE_MS) out.set(j.id, { who: j.by, answered: 0 });
  return out;
}

/** Node → who makes it. A result that was handed over once is no draft again when the user writes back to that comment. */
export function draftNodes(nodes: readonly DraftNode[], work: WorkNow): Map<string, string> {
  const out = new Map<string, string>();
  for (const n of nodes) {
    const w = n.src && !n.state ? work.get(madeFor(n) ?? "") : undefined;
    if (w && w.answered <= (Date.parse(n.readyAt ?? n.createdAt) || 0)) out.set(n.id, w.who);
  }
  return out;
}
