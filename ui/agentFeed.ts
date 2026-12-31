import type { SessionInfo, Stopped, StreamItem } from "../src/agent-stream";
import type { Comment } from "./api";

export const stopWords = (s: Stopped) => (s.why === "limit" ? "Stopped by a limit" : "Stopped by an error");

export function agentMark(a: { state: SessionInfo["state"] | "new"; stopped?: Stopped; ready?: boolean }): { mark: "spin" | "busy" | "waiting" | "idle"; words: string } {
  if (a.state === "busy") return { mark: "spin", words: "Working" };
  if (a.state === "waiting") return { mark: "waiting", words: "Waits for you" };
  if (a.stopped) return { mark: "idle", words: [stopWords(a.stopped), a.stopped.text].filter(Boolean).join(": ") };
  return a.state === "ended" || a.ready === false ? { mark: "idle", words: "Off" } : { mark: "busy", words: "Ready" };
}

/** The same rule for an agent in the field, in a comment and in their lists: there the work is a green dot that pulses. */
export function agentDot(a: { ready: boolean; working?: boolean; stopped?: Stopped }): { cls: string; words: string } {
  const { mark, words } = agentMark({ state: a.ready && a.working ? "busy" : "idle", stopped: a.ready ? a.stopped : undefined, ready: a.ready });
  return { cls: mark === "spin" ? "busy working" : mark, words };
}

/** The session on show. `over`: it was chosen by hand from these; `live`: it had not ended then. */
export type Shown = { id: string; over?: string[]; live?: boolean };

/** A session that said nothing for this long gives its place to a better one: its last words can be read first. */
export const REST_MS = 60_000;

/** The one that takes the board's messages, one that works, one that waits, one at rest, one that ended. */
const place = (s: SessionInfo) => (s.state === "ended" ? 4 : s.watch ? 0 : s.state === "busy" ? 1 : s.state === "waiting" ? 2 : 3);
const best = (list: SessionInfo[]) => list.reduce<SessionInfo | undefined>((a, b) => (a && place(a) <= place(b) ? a : b), undefined);

/**
 * The session to show now. One that works keeps its place. One that ended, or rests for a minute, gives it to a better
 * one; one chosen by hand only to a session that came after the choice (or to any, when it was live then and ended since).
 */
export function nextShown(shown: Shown | null, list: SessionInfo[], now = Date.now()): Shown | null {
  const cur = shown && list.find((s) => s.id === shown.id);
  if (!cur) return list.length ? { id: best(list)!.id } : shown;
  if (cur.state === "busy" || (cur.state !== "ended" && now - Date.parse(cur.at) < REST_MS)) return shown;
  const held = shown.over && !(shown.live && cur.state === "ended") ? shown.over : [];
  const other = best(list.filter((s) => !held.includes(s.id)));
  return other && place(other) < place(cur) ? { id: other.id } : shown;
}

/** A task the person sent (or keeps for «Send N»), as the feed shows it. */
export type Sent = {
  key: string;
  id?: string;
  text: string;
  nodes: string[];
  pictures?: string[];
  files?: string[];
  at: string;
  state: "draft" | "sending" | "sent";
  /** When an agent took it, and which session, when it said so. */
  takenAt?: string;
  session?: string;
  /** Target managed provider when explicitly dispatched to Claude / Codex / Antigravity. */
  targetProvider?: "claude" | "codex" | "antigravity";
};

type Pending = { key: string; id?: string; text: string; nodes: string[]; at: number; queued: boolean; targetProvider?: "claude" | "codex" | "antigravity" };

/** The person's tasks: the ones of the board, and those this tab sent that the board has not told us about yet. */
export function sentTasks(comments: Comment[], pending: Pending[], _page?: string): Sent[] {
  const out: Sent[] = [];
  for (const c of comments) {
    if (c.kind !== "task" || c.by !== "you") continue;
    const takenAt = c.draft ? undefined : (c.acceptedAt ?? c.steps?.find((s) => s.kind !== "sent" && s.kind !== "picked")?.at ?? c.replies.find((r) => r.by !== "you")?.at);
    if (!c.draft && c.status === "done" && !takenAt) continue; // closed with no agent: nothing waits
    out.push({
      key: c.id, id: c.id, text: c.text, nodes: c.nodes ?? [], at: c.sentAt ?? c.at, state: c.draft ? "draft" : "sent",
      ...(c.pictures?.length ? { pictures: c.pictures } : {}),
      ...(c.files?.length ? { files: c.files } : {}),
      ...(takenAt ? { takenAt } : {}),
      ...(c.lead?.session ? { session: c.lead.session } : {}),
      ...(c.targetProvider ? { targetProvider: c.targetProvider } : {}),
    });
  }
  const here = new Set(out.map((s) => s.id));
  for (const p of pending) {
    // The board can tell us of a task before the answer to its own send: the same words since then are the same task.
    if (p.id ? here.has(p.id) : out.some((s) => s.text === p.text && Date.parse(s.at) >= p.at - 2000)) continue;
    out.push({
      key: p.key,
      ...(p.id ? { id: p.id } : {}),
      text: p.text,
      nodes: p.nodes,
      at: new Date(p.at).toISOString(),
      state: p.queued ? "draft" : p.id ? "sent" : "sending",
      ...(p.targetProvider ? { targetProvider: p.targetProvider } : {}),
    });
  }
  return out;
}

const DAY_MS = 24 * 3_600_000;

function providerOfView(sessionId: string): "claude" | "codex" | "antigravity" | "external" {
  if (sessionId.startsWith("managed:claude:")) return "claude";
  if (sessionId.startsWith("managed:codex:")) return "codex";
  if (sessionId.startsWith("managed:antigravity:")) return "antigravity";
  return "external";
}

function sameSession(leadSession: string, viewSessionId: string): boolean {
  return leadSession === viewSessionId || `claude:${leadSession}` === viewSessionId;
}

/**
 * The session's stream with the person's tasks in it. One the stream has itself stays where it is. One that was taken
 * another way stands at the time it was taken. One that nobody took yet waits at the foot, under the work that goes on.
 * Tasks targeted at a specific managed provider (or held by a specific session) stay isolated to that branch.
 */
export function feedOf(items: StreamItem[], sent: Sent[], session: { id: string; ended: boolean; visit: number }, now = Date.now()): { items: StreamItem[]; foot: Sent[] } {
  const said = new Set(items.flatMap((i) => (i.kind === "you" && i.board ? (i.ids ?? []) : [])));
  const viewProvider = providerOfView(session.id);
  const foot: Sent[] = [];
  const taken: Sent[] = [];
  for (const s of sent) {
    if (s.id && said.has(s.id)) continue;
    // Isolate branch tasks: never leak tasks sent to another managed provider or held by another session.
    if (s.session && !sameSession(s.session, session.id)) continue;
    if (s.targetProvider) {
      if (viewProvider !== s.targetProvider) continue;
    } else if (viewProvider !== "external" && !s.session) {
      continue;
    }
    const here = Date.parse(s.at) >= session.visit;
    if (!s.takenAt) {
      if (s.state === "draft" || now - Date.parse(s.at) < DAY_MS) foot.push(s);
    } else if (here || (s.session ? sameSession(s.session, session.id) : !session.ended)) {
      if (here || (items.length > 0 && s.takenAt >= items[0].at)) taken.push(s);
    }
  }
  foot.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  if (!taken.length) return { items, foot };
  const out = [...items];
  for (const s of taken) {
    let i = out.length;
    while (i > 0 && out[i - 1].at > s.takenAt!) i--;
    out.splice(i, 0, { id: `sent-${s.key}`, rev: 0, at: s.at, kind: "you", board: true, text: s.text, ids: [...(s.id ? [s.id] : []), ...s.nodes] });
  }
  return { items: out, foot };
}

const providerSlotKey = (key: string): string | null => {
  if (key.includes(":task_")) return null;
  if (key.startsWith("new:")) return key.slice(4);
  if (key.startsWith("managed:claude:")) return "claude";
  if (key.startsWith("managed:codex:")) return "codex";
  if (key.startsWith("managed:antigravity:")) return "antigravity";
  return null;
};

/**
 * Keep tab order stable across session polls: existing tabs never jump when another agent writes a newer
 * message (`at`), a `new:<provider>` placeholder upgrades in place when its real managed session starts,
 * and genuinely new tabs append cleanly at the end.
 */
export function stabilizeTabOrder<T extends { key: string }>(prevOrder: readonly string[], incoming: readonly T[]): { tabs: T[]; order: string[] } {
  const byKey = new Map(incoming.map((t) => [t.key, t]));
  const used = new Set<string>();
  const ordered: T[] = [];

  for (const prevKey of prevOrder) {
    const exact = byKey.get(prevKey);
    if (exact && !used.has(exact.key)) {
      used.add(exact.key);
      ordered.push(exact);
      continue;
    }
    // Upgrade `new:<provider>` placeholder in place when its real `managed:<provider>:*` session arrives.
    if (prevKey.startsWith("new:")) {
      const prov = providerSlotKey(prevKey);
      const promoted = prov ? incoming.find((t) => !used.has(t.key) && providerSlotKey(t.key) === prov) : undefined;
      if (promoted) {
        used.add(promoted.key);
        ordered.push(promoted);
      }
    }
  }

  for (const t of incoming) {
    if (!used.has(t.key)) {
      used.add(t.key);
      ordered.push(t);
    }
  }
  return { tabs: ordered, order: ordered.map((t) => t.key) };
}
