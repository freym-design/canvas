
/** The word a new note is stored with; it opens as an empty field. */
export const NEW_NOTE = "Note";
/** A click (no drag) with the Note tool: a note this wide, in board px (the CLI's default width). */
export const NOTE_W = 720;
/** Narrower than this a drag is still a note of this width (the note's resize minimum). */
export const NOTE_MIN_W = 240;
/** The grey hint in an empty note: the marks a note reads. */
export const NOTE_HINT = "# A heading\n- a list   - [ ] a task\n**bold**   > a question";

type Rect = { x: number; y: number; w: number };

/** The add op for a press of the Text (`text`) or Note (`note`) tool at r; a click has no width. */
export function textAddOp(tool: "text" | "note", r: Rect, click: boolean, page: string) {
  const at = { page, x: Math.round(r.x), y: Math.round(r.y) };
  if (tool === "text" && click) return { op: "add", kind: "text", text: "Title", style: "title", ...at } as const;
  const w = tool === "note" && click ? NOTE_W : Math.round(Math.max(NOTE_MIN_W, r.w));
  return { op: "add", kind: "text", text: NEW_NOTE, style: "note", ...at, w } as const;
}

/** What a note's editor starts with: a note still «Note» opens empty (the hint shows). */
export function noteDraft(text: string | undefined): string {
  return !text || text === NEW_NOTE ? "" : text;
}
