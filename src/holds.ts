// Who works on a comment. An agent names itself before it starts (`freym hold <ids> --as hero`): the canvas shows that
// name, and another agent does not take the same comment or the same node. A hold ends with the reply, when the agent's
// process ends, or after 30 minutes without a word from it (`freym progress` is a word).
import path from "node:path";
import { execFileSync } from "node:child_process";
import { BoardError } from "./errors.js";
import { readBoard } from "./store.js";
import { addStep, isSent, readCommentsShared, underCommentsLock, type Comment, type Comments } from "./comments.js";
import { recentWork, workAt, WORK_STALE_MS } from "./comment-work.js";
import { alive } from "./processes.js";

export { alive } from "./processes.js";

/** A hold with no word from its agent ends after this time. */
export const HOLD_MS = WORK_STALE_MS;
const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const time = (s: string | undefined) => (s ? Date.parse(s) || 0 : 0);

/** The coding agent that runs this command: the nearest known one above this process, and its own session id. */
export function agentSession(env: NodeJS.ProcessEnv, pid = process.pid): { kind: string; session?: string; pid?: number } {
  const claude = { kind: "claude", session: env.CLAUDE_CODE_SESSION_ID || undefined };
  const codex = { kind: "codex", session: env.CODEX_THREAD_ID || env.CODEX_SESSION_ID || undefined };
  const antigravity = { kind: "antigravity", session: env.ANTIGRAVITY_CONVERSATION_ID || env.ANTIGRAVITY_TRAJECTORY_ID || undefined };
  const gemini = { kind: "gemini", session: env.GEMINI_SESSION_ID || undefined };
  const cursor = { kind: "cursor", session: env.CURSOR_SESSION_ID || undefined };
  try {
    let p = pid;
    for (let i = 0; i < 12 && p > 1; i++) {
      const [ppid, ...rest] = execFileSync("ps", ["-o", "ppid=,comm=", "-p", String(p)], { encoding: "utf8", timeout: 2000 }).trim().split(/\s+/);
      const name = path.basename(rest.join(" "));
      const at = (a: { kind: string; session?: string }) => ({ ...a, session: a.session ?? `pid-${p}`, pid: p });
      if (i > 0 && name === "claude" && (env.CLAUDECODE || env.CLAUDE_CODE_SESSION_ID)) return at(claude);
      if (i > 0 && name === "codex") return at(codex);
      if (i > 0 && name === "gemini" && (env.GEMINI_CLI || env.GEMINI_SESSION_ID)) return at(gemini);
      if (i > 0 && name === "cursor-agent" && env.CURSOR_AGENT) return at(cursor);
      p = Number(ppid);
    }
  } catch {
    /* no `ps`: only the variables say it */
  }
  if (codex.session) return codex;
  if (env.CLAUDECODE || claude.session) return claude;
  if (env.ANTIGRAVITY_AGENT || antigravity.session) return antigravity;
  if (env.GEMINI_CLI || gemini.session) return gemini;
  if (env.CURSOR_AGENT) return cursor;
  return { kind: "agent" };
}

/** The agent session behind a hold (nothing in a plain terminal). */
export type Lead = { session?: string; pid?: number };

export function leadOf(env: NodeJS.ProcessEnv, pid = process.pid): Lead {
  const a = agentSession(env, pid);
  return { ...(a.session ? { session: a.session } : {}), ...(a.pid ? { pid: a.pid } : {}) };
}

const sameLead = (a: Lead | undefined, b: Lead) => !a?.session || !b.session || a.session === b.session;
/** Its agent ended: the process is gone, or the session that the server ran does not run any more. */
const leadGone = (l: Lead | undefined, running?: ReadonlySet<string>) =>
  Boolean((l?.pid && !alive(l.pid)) || (running && l?.session?.startsWith("managed:") && !running.has(l.session)));

/** The agent answered with a question (`freym reply --keep-open`): the comment waits for the user. */
export function asks(c: Comment): boolean {
  const last = c.replies[c.replies.length - 1];
  return Boolean(last && last.by !== "you" && !(c.reopenedAt && time(last.at) < time(c.reopenedAt)));
}

/** The last word of an agent about one comment: its hold, its progress or its reply. */
function lastWord(c: Comment): number {
  return Math.max(time(workAt(c)), ...c.replies.filter((r) => r.by !== "you").map((r) => time(r.at)));
}

/** The last word of the agent `name` on this board. */
const lastWordOf = (list: readonly Comment[], name: string) => Math.max(0, ...list.filter((c) => c.agent === name).map(lastWord));

/** Somebody has it now. */
function heldNow(list: readonly Comment[], c: Comment, now: number): boolean {
  if (!c.agent || c.status !== "open" || !isSent(c) || leadGone(c.lead)) return false;
  return now - lastWordOf(list, c.agent) < HOLD_MS;
}

/** The comments, each with `workActive`: an agent works on it now, as far as the board knows. */
export function readCommentActivity(root: string, now = Date.now(), running?: ReadonlySet<string>): Comments {
  const data = readCommentsShared(root);
  return {
    ...data,
    comments: data.comments.map((c) => ({
      ...c,
      workActive: c.status === "open" && isSent(c) && !asks(c) && recentWork(c, now) && !leadGone(c.lead, running),
    })),
  };
}

/** Comments whose agent ended go back to «waiting». A question to the user stays. Returns their ids. */
export async function releaseDeadHolds(root: string, running?: ReadonlySet<string>): Promise<string[]> {
  return underCommentsLock(root, (data) => {
    const out: string[] = [];
    for (const c of data.comments) {
      if (c.status !== "open" || !isSent(c) || asks(c) || !leadGone(c.lead, running)) continue;
      delete c.agent;
      delete c.lead;
      delete c.acceptedAt;
      delete c.pickedAt;
      delete c.work;
      out.push(c.id);
    }
    return { value: out, dirty: out.length > 0 };
  });
}

/** A span in words: 40 s, 12 min, 3 h, 2 days. */
export function ago(ms: number): string {
  if (ms < 90_000) return `${Math.max(1, Math.round(ms / 1000))} s`;
  if (ms < 90 * 60_000) return `${Math.round(ms / 60_000)} min`;
  if (ms < 36 * 3_600_000) return `${Math.round(ms / 3_600_000)} h`;
  return `${Math.round(ms / 86_400_000)} days`;
}

/**
 * `freym hold <ids> --as NAME`: all of them or none, under the board's lock. A comment that another agent has, or one on
 * a node where another agent works, is refused with exit 7. The same agent may hold its comment again: that is a word.
 */
export async function holdComments(root: string, ids: string[], name: string, me: Lead = leadOf(process.env)): Promise<Comment[]> {
  if (!NAME.test(name)) throw new BoardError("--as takes a short name: letters, digits, - and _ (e.g. hero)", 1);
  if (!ids.length) throw new BoardError("usage: freym hold <comment-id> [<comment-id> …] --as NAME", 1);
  readBoard(root); // no board here: its own error
  return underCommentsLock(root, (data) => {
    const now = Date.now();
    const list = data.comments;
    const want = ids.map((id) => {
      const c = list.find((x) => x.id === id);
      if (!c) throw new BoardError(`no comment with id ${id}`, 2);
      if (c.status !== "open" || !isSent(c)) throw new BoardError(`comment ${id} is not open and sent: nothing to hold`, 1);
      return c;
    });
    const mine = (c: Comment) => c.agent === name && sameLead(c.lead, me);
    const taken = (c: Comment) => !mine(c) && heldNow(list, c, now);
    for (const c of want) {
      // A question that waits for the user does not keep the node: a new comment there can be the answer.
      const other = taken(c) ? c : c.nodeId ? list.find((x) => x.nodeId === c.nodeId && !ids.includes(x.id) && taken(x) && !asks(x)) : undefined;
      if (!other) continue;
      const where = other === c ? `${c.id} is held by ${other.agent}` : `node ${c.nodeId} is held by ${other.agent} (${other.id})`;
      throw new BoardError(`${where}, last word ${ago(now - lastWordOf(list, other.agent!))} ago: leave it, or wait until ${other.agent} ends`, 7);
    }
    const at = new Date(now).toISOString();
    for (const c of want) {
      if (!mine(c) || !recentWork(c, now) || leadGone(c.lead)) delete c.work;
      c.agent = name;
      if (me.session || me.pid) c.lead = me;
      else delete c.lead;
      c.pickedAt = at;
      c.acceptedAt = at;
      addStep(c, "held", { by: name, at });
    }
    return { value: want.map((c) => structuredClone(c)), dirty: true };
  });
}

/** What an agent must know before it takes a comment. */
export type HoldNote = { kind: "held" | "asks" | "was"; by: string; ms: number; question?: string };

/** Per comment: «held» (another agent works on it), «asks» (it waits for the user), «was» (its agent went quiet). */
export function holdNotes(list: readonly Comment[], now = Date.now()): Map<string, HoldNote> {
  const out = new Map<string, HoldNote>();
  for (const c of list) {
    if (c.status !== "open" || !isSent(c)) continue;
    const ms = now - lastWord(c);
    if (asks(c)) out.set(c.id, { kind: "asks", by: c.agent ?? c.replies[c.replies.length - 1].by, ms, question: c.replies[c.replies.length - 1].text });
    else if (c.agent) out.set(c.id, { kind: heldNow(list, c, now) ? "held" : "was", by: c.agent, ms });
  }
  return out;
}
