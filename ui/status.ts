// What the agent does with a comment, and which results are new for this viewer.
// Delivery is not work: only explicit acceptance/progress can make a comment "working".
import type { BoardNode } from "./api";
import { workAt, WORK_STALE_MS } from "../src/comment-work";
export { commentState, type CommentState } from "../src/comment-work";

/** "Working" with no word from the agent for this long becomes "waiting" again (a dead session). */
export const STALE_MS = WORK_STALE_MS;

/** The last acknowledgement/progress, ignoring timestamps written by older watchers. */
export const lastWord = workAt;

/** A result the agent made: a file, page or URL that came after the start (not an upload of the user's). */
export const isResult = (n: BoardNode) => Boolean(n.src) && !n.kind && !n.state && typeof n.readyAt === "string";

/**
 * Results this viewer has clicked, per node: the readyAt they saw (a placeholder filled again
 * is new again). `since`: results older than the viewer's first visit are never new.
 */
export type Checked = { since: string; ids: Record<string, string> };

export const isFresh = (n: BoardNode, checked: Checked) =>
  isResult(n) && Date.parse(n.readyAt!) > Date.parse(checked.since) && checked.ids[n.id] !== n.readyAt;
