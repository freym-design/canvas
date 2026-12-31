// Shared by the server and the canvas. Printing a comment is delivery, not acceptance.
// Old watchers may still write pickedAt, so that field alone must never keep work alive.
export const WORK_STALE_MS = 30 * 60_000;

type WorkComment = {
  acceptedAt?: string;
  agent?: string;
  work?: { at: string };
  reopenedAt?: string;
  steps?: { kind: string; by?: string; at: string }[];
};

/** The last explicit acceptance or progress, within the current opening of this comment. */
export function workAt(c: WorkComment): string | undefined {
  const since = c.reopenedAt ? Date.parse(c.reopenedAt) : -Infinity;
  const words = [c.acceptedAt, c.work?.at];
  // Before acceptedAt existed, a named hold or worker pickup was still an explicit action.
  // A legacy "picked by lead" step came from stdout and proves nothing about an agent reading it.
  if (!c.acceptedAt && c.agent)
    for (const step of c.steps ?? [])
      if (step.by === c.agent && (step.kind === "held" || (step.kind === "picked" && step.by !== "lead"))) words.push(step.at);
  let latest: string | undefined;
  let at = -Infinity;
  for (const word of words) {
    const time = word ? Date.parse(word) : NaN;
    if (Number.isFinite(time) && time >= since && time > at) {
      latest = word;
      at = time;
    }
  }
  return latest;
}

/** A bounded lease refreshed only by an agent action, never by a watch's heartbeat or output. */
export function recentWork(c: WorkComment, now = Date.now()): boolean {
  const word = workAt(c);
  const age = word ? now - Date.parse(word) : Infinity;
  return age >= -60_000 && age < WORK_STALE_MS;
}

export type CommentState = "draft" | "waiting" | "working" | "asks" | "done";

/** One state rule for the canvas and its regression tests, with the server's owner projection. */
export function commentState(c: WorkComment & {
  status: "open" | "done";
  draft?: boolean;
  workActive?: boolean;
  replies: { by: string; at: string }[];
}, now: number): CommentState {
  if (c.draft) return "draft";
  if (c.status === "done") return "done";
  const last = c.replies[c.replies.length - 1];
  if (last && last.by !== "you" && !(c.reopenedAt && Date.parse(last.at) < Date.parse(c.reopenedAt))) return "asks";
  return c.workActive !== false && recentWork(c, now) ? "working" : "waiting";
}
