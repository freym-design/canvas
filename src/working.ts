// The lists of the canvas's «working» panel that are not «in work». Pure functions: ui/App.tsx and ui/Working.tsx use them, the
// tests check them. Structural types only (no import of comments.ts or jobs.ts: this file runs in the
// browser too).
//   Done today · N    comments an agent closed with an answer today (the viewer's local day) and
//                     jobs from the terminal that ended today, newest first
//   Waits for you · N a question back, only while it matters: its node is still there (or it is on
//                     the canvas) and the user has not answered it yet: an answer is the user's next
//                     comment on that node (or at that point of the canvas); no age limit any more (a
//                     question 2 days old was dropped with no answer)

type Reply = { text: string; by: string; at: string };
type Step = { kind: string; text?: string; by?: string; at: string };
export type PanelComment = {
  id: string;
  nodeId?: string;
  by: string;
  status: "open" | "done";
  draft?: boolean;
  replies: Reply[];
  agent?: string;
  reopenedAt?: string;
  steps?: Step[];
};
export type PanelJob = { id: string; by: string; title: string; lines: { text: string; at: string }[]; doneAt?: string };

/** «Show all N» shows at most this many of today's. */
export const DONE_MAX = 30;

/** The start of the local day that holds `now` (the viewer's clock and time zone). */
export function dayStart(now: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

const byUser = (by: string) => by === "you";


/** The first line with words. */
export const firstLine = (t: string) => (t.split(/\r?\n/).find((l) => l.trim()) ?? "").replace(/\s+/g, " ").trim();

/**
 * The answer that closed a comment, or none: a comment of the user's (not a note, not a draft), done, whose last word
 * not by the user is an agent's answer. Not an answer: a question back (`--keep-open`) the user closed, a reply from
 * before the user sent it again.
 */
const AGENT_RUNTIMES = new Set(["agent", "claude", "codex", "antigravity", "gemini", "cursor"]);

/** True when `by` is a default agent runtime name rather than a name given with `freym hold --as`. */
export const isAgentRuntime = (by: string): boolean => AGENT_RUNTIMES.has(by);

/** True when a comment is an agent's note (not written by the user). */
export const isAgentNote = (c: { by: string }): boolean => c.by !== "you";

export function closingReply<C extends PanelComment>(c: C): { reply: Reply; who: string } | undefined {
  if (c.status !== "done" || c.draft || isAgentNote(c)) return;
  const last = [...c.replies].reverse().find((r) => !byUser(r.by));
  if (!last) return; // the user closed it: no answer
  const at = Date.parse(last.at);
  if (!Number.isFinite(at)) return;
  if (c.reopenedAt && at < Date.parse(c.reopenedAt)) return; // sent again, then closed by the user
  // The steps say whether the agent's last word was a question (asked) or the answer (replied).
  const step = c.steps?.find((s) => (s.kind === "asked" || s.kind === "replied") && s.at === last.at);
  if (step?.kind === "asked") return;
  return { reply: last, who: step?.by ?? (isAgentRuntime(last.by) ? (c.agent ?? "lead") : last.by) };
}

export type DoneItem<C, J> =
  | { kind: "comment"; id: string; comment: C; at: number; who: string; line: string; reply: Reply }
  | { kind: "job"; id: string; job: J; at: number; who: string; line: string };

const doneItem = <C extends PanelComment>(c: C, r: { reply: Reply; who: string }) => {
  const text = r.reply.text;
  return { kind: "comment" as const, id: `c:${c.id}`, comment: c, at: Date.parse(r.reply.at), who: r.who, line: firstLine(text), reply: { ...r.reply, text } };
};

/**
 * The done row of a task whose answer was pressed in the «replies» list: of any day, and also when the user
 * closed the task under a question back. A task has no pin and no thread, so this row is the one place with its words.
 */
export function answerRow<C extends PanelComment>(c: C) {
  if (c.status !== "done") return;
  const last = [...c.replies].reverse().find((r) => !byUser(r.by));
  const r = closingReply(c) ?? (last && { reply: last, who: isAgentRuntime(last.by) ? (c.agent ?? "lead") : last.by });
  return r && doneItem(c, r);
}

/** What finished today, newest first: answered comments and ended jobs (all of today's; the panel shows DONE_MAX). */
export function doneToday<C extends PanelComment, J extends PanelJob>(comments: C[], jobs: J[], now: number): DoneItem<C, J>[] {
  const from = dayStart(now);
  const today = (at: number) => at >= from && at <= now + 60_000; // a minute of clock skew between the Mac and a phone
  const out: DoneItem<C, J>[] = [];
  for (const c of comments) {
    const r = closingReply(c);
    if (!r) continue;
    if (!today(Date.parse(r.reply.at))) continue;
    out.push(doneItem(c, r));
  }
  for (const j of jobs) {
    const at = j.doneAt ? Date.parse(j.doneAt) : NaN;
    if (!Number.isFinite(at) || !today(at)) continue;
    out.push({ kind: "job", id: `j:${j.id}`, job: j, at, who: j.by, line: j.lines[j.lines.length - 1]?.text ?? "done" });
  }
  return out.sort((a, b) => b.at - a.at);
}

/** Where a comment sits, for answers: the node and the point (none for a task: it has no place). */
type Placed = PanelComment & { at: string; sentAt?: string; page?: string; pin?: { x: number; y: number }; kind?: string };

/** The question's time: the agent's last word, when the comment waits for the user (else none). */
export function questionAt(c: PanelComment): number | undefined {
  if (c.status !== "open" || c.draft) return;
  const q = c.replies[c.replies.length - 1];
  if (!q || byUser(q.by)) return;
  const at = Date.parse(q.at);
  if (!Number.isFinite(at) || (c.reopenedAt && at < Date.parse(c.reopenedAt))) return;
  return at;
}

export function answers(x: Placed, q: Placed): boolean {
  const at = questionAt(q);
  if (at === undefined || x.id === q.id || x.by !== "you" || x.draft) return false;
  const sent = Date.parse(x.sentAt ?? x.at);
  if (!Number.isFinite(sent) || sent <= at) return false;
  if (x.kind === "task") return false;
  if (q.nodeId) return x.nodeId === q.nodeId;
  if (q.kind === "task" || !q.pin || !x.pin || x.nodeId) return false;
  return x.page === q.page && x.pin.x === q.pin.x && x.pin.y === q.pin.y;
}

export function asksNow<C extends Placed>(c: C, nodes: { has(id: string): boolean }, comments: readonly C[]): boolean {
  if (questionAt(c) === undefined) return false;
  if (c.nodeId && !nodes.has(c.nodeId)) return false;
  return !comments.some((x) => answers(x, c));
}

// The «replies» list: a press on «↩ N replies» opens one line per comment with a reply this viewer has
// not read, newest first (`newRows`, ui/NewPanel.tsx). Which comments count is the canvas's rule (the pill's
// N, ui/App.tsx): this only says what each line shows and in which order.

/** A line of the «replies» list. */
export type ReplyRow<C> = { id: string; comment: C; line: string; at: number };


export function replyRow<C extends PanelComment & { text: string; at: string }>(c: C): ReplyRow<C> {
  const last = [...c.replies].reverse().find((r) => !byUser(r.by));
  const text = last ? last.text : c.text;
  const at = Date.parse(last?.at ?? c.at);
  return { id: c.id, comment: c, line: firstLine(text), at: Number.isFinite(at) ? at : 0 };
}

/** The lines of the «replies» list, the newest reply first. */
export function replyRows<C extends PanelComment & { text: string; at: string }>(comments: C[]): ReplyRow<C>[] {
  return comments.map((c) => replyRow(c)).sort((a, b) => b.at - a.at);
}

/** One item of «New»: an answer with the results that it names (`results`), or a result that no answer names. */
export type NewRow = { kind: "answer" | "result"; id: string; results: string[]; at: number };

/**
 * «New» of the corner's pill: what the agent finished and this viewer has not looked at, each thing once.
 * An answer names its results by id (`freym link`, «n_1a2b3c»), or it is on the node that is new. A result belongs to
 * the newest answer that names it; one that no answer names is an item of its own.
 */
export function newRows(answers: { id: string; text: string; nodeId?: string; at: number }[], fresh: { id: string; at: number }[]): NewRow[] {
  const left = new Set(fresh.map((n) => n.id));
  const out: NewRow[] = [];
  for (const a of [...answers].sort((x, y) => y.at - x.at)) {
    const named = [...new Set([...(a.text.match(/\bn_[0-9a-f]{6}\b/g) ?? []), ...(a.nodeId ? [a.nodeId] : [])])].filter((id) => left.delete(id));
    out.push({ kind: "answer", id: a.id, results: named, at: a.at });
  }
  for (const n of fresh) if (left.has(n.id)) out.push({ kind: "result", id: n.id, results: [n.id], at: n.at });
  return out.sort((x, y) => y.at - x.at);
}

// The «waiting» panel. A press on the pill opens it
// (ui/WaitingPanel.tsx). With no agent that takes these comments: how to start one. With one (its watch
// runs, src/watches.ts): one line per waiting comment.

/** Who takes the comments now (src/watches.ts): `all` = a watch of every page; else the pages of `--page` watches. */
export type WatchState = { all: boolean; pages: string[]; agent?: string; model?: string };

/** An agent takes a comment on `page` now. */
export const takesPage = (w: WatchState, page: string | undefined) => w.all || (page !== undefined && w.pages.includes(page));

/** A line of the «waiting» panel: the comment's first words, from when it waits (sent, or sent again). */
export type WaitRow<C> = { id: string; comment: C; line: string; at: number };

/** The lines of the «waiting» panel, the newest first. A bad date counts as 0: the end of the list. */
export function waitRows<C extends PanelComment & { text: string; at: string; sentAt?: string }>(comments: C[]): WaitRow<C>[] {
  return comments
    .map((c) => {
      const at = Math.max(Date.parse(c.sentAt ?? c.at) || 0, Date.parse(c.reopenedAt ?? "") || 0);
      return { id: c.id, comment: c, line: firstLine(c.text), at };
    })
    .sort((a, b) => b.at - a.at);
}


/** A row's state: queued (⌥Enter / the clock), waiting for an agent, in work, a question back, done. */
export type BlockState = "queued" | "waiting" | "working" | "asks" | "done";
type BlockComment = PanelComment & {
  text: string;
  at: string;
  sentAt?: string;
  page?: string;
  kind?: string;
  nodes?: string[];
  work?: { text: string; at: string };
  acceptedAt?: string;
};
type BlockJob = PanelJob & { page?: string; at: string; startedAt: string };
export type BlockRow<C, J> = {
  /** "t:<id>" a task, "c:<id>" a comment, "j:<id>" a job. */
  key: string;
  kind: "task" | "comment" | "job";
  item: C | J;
  /** Its words on one line: the task's text, the comment's text, the job's title. */
  words: string;
  /** A comment: its node's name («canvas» on the empty canvas); a job: «terminal». */
  where?: string;
  state: BlockState;
  /** The newest step, short: «waiting for an agent», «‹agent› · ‹progress›», «Done». */
  step: string;
  /** Who works on it (its holder, else the watch's agent). */
  who: string;
  /** Sent (or started): the order of the rows. */
  at: number;
  /** When it ended (done rows). */
  doneAt?: number;
  /** The nodes it names: a working row rings them on the canvas. */
  nodes: string[];
};
/** A done row stays this long in the block, then it counts in «done today». */
export const DONE_ROW_MS = 10 * 60_000;
/** Who does it, as the canvas names them: a subagent by its name, the lead as its agent («Claude Code»). */
export const leadName = (who: string | undefined, agent: string | undefined) => (!who || who === "lead" ? (agent ?? "Agent") : who);

/**
 * The block's rows for one page, the oldest first (the newest nearest the input), and the number that
 * ended today before DONE_ROW_MS (their rows when `withDone`). `states`: each comment with its state
 * (commentState: the canvas's one rule). `pageOf`: node → page. `nodeName`: a node's name. `agent`: the
 * watch's agent («Claude Code»), for a row no one holds by name yet.
 */
export function blockRows<C extends BlockComment, J extends BlockJob>(input: {
  states: { c: C; s: "draft" | "waiting" | "working" | "asks" | "done" }[];
  jobs: J[];
  page: string;
  pageOf: { get(id: string): string | undefined };
  nodeName: (id: string) => string | undefined;
  agent?: string;
  now: number;
  withDone?: boolean;
  /** The unfolded row's key: it stays a row however old (a reply opened from the «replies» list). */
  keep?: string | null;
}): { rows: BlockRow<C, J>[]; doneToday: number } {
  const { page, pageOf, now } = input;
  const from = dayStart(now);
  const rows: BlockRow<C, J>[] = [];
  let older = 0;
  /** A done item: a row while it is new (or `withDone`, or the unfolded one), else one more in «done today». */
  const ended = (doneAt: number, key: string) => {
    if (key === input.keep) return "row" as const;
    if (!Number.isFinite(doneAt) || doneAt < from) return "gone" as const;
    if (now - doneAt <= DONE_ROW_MS || input.withDone) return "row" as const;
    older++;
    return "gone" as const;
  };
  for (const { c, s } of input.states) {
    if (isAgentNote(c)) continue;
    const task = c.kind === "task";
    const p = task || !c.nodeId ? c.page : pageOf.get(c.nodeId);
    if (p !== page) continue;
    // A comment's draft shows as its pin; a question back as its pin and the replies pill.
    if (!task && (s === "draft" || s === "asks")) continue;
    const who = leadName(c.agent, input.agent);
    const at = Math.max(Date.parse(c.sentAt ?? c.at) || 0, Date.parse(c.reopenedAt ?? "") || 0);
    const nodes = task ? (c.nodes ?? []) : c.nodeId ? [c.nodeId] : [];
    const base = {
      key: `${task ? "t" : "c"}:${c.id}`,
      kind: task ? ("task" as const) : ("comment" as const),
      item: c,
      words: firstLine(c.text),
      ...(task ? {} : { where: c.nodeId ? (input.nodeName(c.nodeId) ?? "removed") : "canvas" }),
      who,
      at,
      nodes,
    };
    if (s === "done") {
      const r = closingReply(c);
      if (!r) continue;
      const doneAt = Date.parse(r.reply.at);
      if (ended(doneAt, base.key) === "row") rows.push({ ...base, state: "done", step: "Done", doneAt });
      continue;
    }
    if (s === "draft") rows.push({ ...base, state: "queued", step: "queued · Send" });
    else if (s === "waiting") rows.push({ ...base, state: "waiting", step: "waiting for an agent" });
    else if (s === "asks") {
      const q = [...c.replies].reverse().find((r) => !byUser(r.by));
      rows.push({ ...base, state: "asks", step: `${who} asks · ${firstLine(q?.text ?? "")}` });
    } else {
      const latest = c.work?.text ?? [...(c.steps ?? [])].reverse().find((x) => x.kind === "progress")?.text;
      rows.push({ ...base, state: "working", step: latest ? `${who} · ${firstLine(latest)}` : `${who} · on it` });
    }
  }
  for (const j of input.jobs) {
    if (j.page && j.page !== page) continue;
    const at = Date.parse(j.startedAt) || Date.parse(j.at) || 0;
    const base = { key: `j:${j.id}`, kind: "job" as const, item: j, words: firstLine(j.title), where: "terminal", who: j.by, at, nodes: [] as string[] };
    if (j.doneAt) {
      const doneAt = Date.parse(j.doneAt);
      if (ended(doneAt, base.key) === "row") rows.push({ ...base, state: "done", step: "Done", doneAt });
      continue;
    }
    // 30 min with no word: not running any more (src/jobs.ts calls it stale).
    if (now - (Date.parse(j.at) || 0) > 30 * 60_000) continue;
    const last = j.lines[j.lines.length - 1]?.text;
    rows.push({ ...base, state: "working", step: last ? `${j.by} · ${firstLine(last)}` : `${j.by} · on it` });
  }
  rows.sort((a, b) => a.at - b.at);
  return { rows, doneToday: older };
}
