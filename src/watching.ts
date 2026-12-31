// `freym watch`: the comments of a board come out as they are sent, one line each, so that a coding agent can work on
// them. `freym watch --once` prints what waits now and ends. Printing a comment gives it to nobody: the agent takes it
// with `freym hold`.
import path from "node:path";
import { commentPage, drawingSince, hasContext, isAgentNote, isSent, readCommentsShared, type Comment } from "./comments.js";
import { MARKS_WAIT_MS, marksDrawn } from "./context.js";
import { agentSession, ago, holdNotes, type HoldNote } from "./holds.js";
import { readServerInfo } from "./server.js";
import { readBoardShared, type Board } from "./store.js";
import { agentName, recordCheck, startWatchSignal } from "./watches.js";

/** A look at the board each half second. */
const LOOK_MS = 500;
/** A file of the board that cannot be read for this long is an error, not a half-written file. */
const UNREADABLE_MS = Number(process.env.BOARD_WATCH_UNREADABLE_MS) || 5_000;
/** `--once` waits at most this long for the pictures of the comments. */
const ONCE_MS = 45_000;

export type WatchOptions = {
  page?: string;
  /** Print what waits now, and end. */
  once?: boolean;
  /** Leave out the comments that another agent has. */
  skipTaken?: boolean;
  json?: boolean;
  /** One comment as a line of text, and as data for `--json`. */
  line: (c: Comment) => string;
  describe: (c: Comment) => object;
};

/** The page filter of `freym comments` and `freym watch`: one map of the nodes per state of the board. */
export function onPage(root: string, page: string | undefined): (c: Comment) => boolean {
  let at: { board: Board; pages: Map<string, string> } | null = null;
  return (c) => {
    if (page === undefined) return true;
    const board = readBoardShared(root);
    if (at?.board !== board) at = { board, pages: new Map(board.nodes.map((n) => [n.id, n.page])) };
    return commentPage(c, at.pages) === page;
  };
}

/** The user's last word on a comment: it was sent, opened again or answered. */
function userAt(c: Comment): number {
  const times = [c.sentAt ?? c.at, c.reopenedAt, ...c.replies.filter((r) => r.by === "you").map((r) => r.at)];
  return Math.max(...times.map((t) => (t ? Date.parse(t) || 0 : 0)));
}

/** The pen marks of a comment are not drawn yet: its picture would be missing. */
const drawing = (root: string, c: Comment) => hasContext(c) && !marksDrawn(root, c.id) && Date.now() - drawingSince(c) < MARKS_WAIT_MS;

function noteText(n: HoldNote | undefined): string {
  if (!n) return "";
  if (n.kind === "held") return ` · ${n.by} works on it (last word ${ago(n.ms)} ago)`;
  if (n.kind === "asks") return ` · ${n.by} asked the user, and waits for the answer`;
  return ` · was with ${n.by}, no word for ${ago(n.ms)}`;
}

/** One block per batch that the user sent together, the comments of one node next to each other. */
function blocks(cs: Comment[], o: WatchOptions, notes: Map<string, HoldNote>, type: "batch" | "taken", since?: number): string[] {
  const batches = new Map<string, Comment[]>();
  for (const c of cs) {
    const key = c.batch ?? c.id;
    batches.set(key, [...(batches.get(key) ?? []), c]);
  }
  return [...batches.values()].map((list) => {
    const batch = list[0].batch;
    if (o.json) {
      const data = list.map((c) => ({ ...o.describe(c), ...(notes.has(c.id) ? { note: notes.get(c.id) } : {}) }));
      return JSON.stringify({ ok: true, type, ...(batch ? { batch, comments: data } : data[0]) });
    }
    const first = (c: Comment) => list.findIndex((x) => x.nodeId === c.nodeId);
    const lines = [...list]
      .sort((a, b) => first(a) - first(b))
      .map((c) => {
        const before = since === undefined ? 0 : since - userAt(c);
        return `${o.line(c)}${noteText(notes.get(c.id))}${before > 60_000 ? ` · sent ${ago(before)} before this watch started` : ""}`;
      });
    if (batch && type === "batch")
      lines.unshift(`batch ${batch} · ${list.length} comment${list.length === 1 ? "" : "s"}: ${list.map((c) => c.id).join(", ")} (answer each with freym reply)`);
    return lines.join("\n");
  });
}

function takenBlock(cs: Comment[], o: WatchOptions, notes: Map<string, HoldNote>): string[] {
  const b = blocks(cs, o, notes, "taken");
  return o.json || !b.length ? b : [`taken already · ${cs.length} comment${cs.length === 1 ? "" : "s"} (nothing to do now)\n${b.join("\n")}`];
}

/** The open comments for an agent, without the ones whose pictures are not drawn yet (their whole batch waits). */
function work(root: string, list: readonly Comment[], here: (c: Comment) => boolean, also: (c: Comment) => boolean = () => true) {
  const open = list.filter((c) => c.status === "open" && isSent(c) && !isAgentNote(c) && here(c) && also(c));
  const waits = new Set(open.filter((c) => drawing(root, c)).map((c) => c.batch ?? c.id));
  const ready = open.filter((c) => !waits.has(c.batch ?? c.id));
  const notes = holdNotes(list);
  const busy = (c: Comment) => ["held", "asks"].includes(notes.get(c.id)?.kind ?? "");
  return { waits: waits.size > 0, fresh: ready.filter((c) => !busy(c)), taken: ready.filter(busy), notes };
}

function print(list: string[]) {
  if (list.length) process.stdout.write(list.join("\n") + "\n");
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** `freym watch --once`. */
async function once(root: string, o: WatchOptions): Promise<void> {
  const who = agentSession(process.env);
  recordCheck(root, { session: `${who.kind}:${who.session ?? ""}`, sessionId: who.session, page: o.page, agent: agentName(who.kind) });
  const here = onPage(root, o.page);
  const end = Date.now() + ONCE_MS;
  let badSince = 0;
  for (;;) {
    let now: ReturnType<typeof work>;
    try {
      now = work(root, readCommentsShared(root).comments, here);
      badSince = 0;
    } catch (e) {
      badSince ||= Date.now();
      if (Date.now() - badSince >= UNREADABLE_MS) throw e;
      await sleep(200);
      continue;
    }
    if (now.waits && Date.now() < end) {
      await sleep(LOOK_MS);
      continue;
    }
    const out = blocks(now.fresh, o, now.notes, "batch");
    if (!out.length) out.push(o.json ? JSON.stringify({ ok: true, comments: [] }) : "no new comments");
    if (!o.skipTaken) out.push(...takenBlock(now.taken, o, now.notes));
    return print(out);
  }
}

/** `freym watch`: it runs until its process is stopped. With `once` it ends after one look. */
export async function runWatch(root: string, o: WatchOptions): Promise<void> {
  if (o.once) return once(root, o);
  const who = agentSession(process.env);
  const here = onPage(root, o.page);
  const since = Date.now();
  /** Printed comments, each with the user's last word at that time: a new answer prints it again. */
  const seen = new Map<string, number>();
  /** Taken comments whose agent went quiet: printed once more as work. */
  const again = new Set<string>();
  let ready = false;
  let badSince = 0;
  let badTold = false;

  const look = () => {
    const list = readCommentsShared(root).comments;
    readBoardShared(root); // both files can be read before a comment counts as printed
    const byId = new Map(list.map((c) => [c.id, c]));
    for (const [id, at] of seen) {
      const c = byId.get(id);
      if (c?.status === "open" && userAt(c) <= at) continue;
      seen.delete(id);
      again.delete(id);
    }
    // A task that the user gave to one agent of the panel is that agent's own.
    const now = work(root, list, here, (c) => !c.targetProvider && !seen.has(c.id));
    const quiet = list.filter((c) => seen.has(c.id) && !again.has(c.id) && now.notes.get(c.id)?.kind === "was" && here(c));
    const out = blocks([...now.fresh, ...quiet], o, now.notes, "batch", since);
    if (!o.skipTaken) out.push(...takenBlock(now.taken, o, now.notes));
    for (const c of [...now.fresh, ...now.taken]) seen.set(c.id, userAt(c));
    for (const c of quiet) again.add(c.id);
    print(out);
    if (ready) return;
    ready = true;
    const url = readServerInfo(root)?.url;
    const open = now.fresh.length;
    const taken = now.taken.length;
    if (o.json) print([JSON.stringify({ ok: true, type: "ready", project: path.basename(root), url: url ?? null, ...(o.page ? { page: o.page } : {}), open, taken })]);
    else process.stderr.write(`watching ${path.basename(root)} (${url ?? "no server"})${o.page ? ` · page ${o.page}` : ""} · ${open} open, ${taken} taken\n`);
  };

  startWatchSignal(root, { page: o.page, agentPid: who.pid, agent: agentName(who.kind), session: who.session });
  const tick = () => {
    try {
      look();
      badSince = 0;
      badTold = false;
    } catch (e) {
      badSince ||= Date.now();
      if (badTold || Date.now() - badSince < UNREADABLE_MS) return;
      badTold = true;
      const error = `this watch cannot read the board: ${(e as Error).message}. No comment arrives until that is repaired (a git merge can leave its marks in a file)`;
      print([o.json ? JSON.stringify({ ok: false, type: "error", error }) : `freym: ${error}`]);
    }
  };
  setInterval(tick, LOOK_MS);
  tick();
}
