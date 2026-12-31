import { test } from "node:test";
import assert from "node:assert/strict";

let mod = null;
try {
  mod = await import("../ui/noteTool.ts");
} catch {
  /* no type stripping in this Node */
}
const skip = !mod;

test("a Text click is a title, a Text drag a note of its width", { skip }, () => {
  const { textAddOp } = mod;
  assert.deepEqual(textAddOp("text", { x: 10.4, y: 20.6, w: 0 }, true, "p"), { op: "add", kind: "text", text: "Title", style: "title", page: "p", x: 10, y: 21 });
  assert.deepEqual(textAddOp("text", { x: 0, y: 0, w: 500.4 }, false, "p"), { op: "add", kind: "text", text: "Note", style: "note", page: "p", x: 0, y: 0, w: 500 });
  assert.equal(textAddOp("text", { x: 0, y: 0, w: 30 }, false, "p").w, 240);
});

test("a Note click is a note NOTE_W wide, a Note drag a note of its width", { skip }, () => {
  const { textAddOp, NOTE_W } = mod;
  const click = textAddOp("note", { x: 5, y: 6, w: 0 }, true, "main");
  assert.deepEqual(click, { op: "add", kind: "text", text: "Note", style: "note", page: "main", x: 5, y: 6, w: NOTE_W });
  assert.equal(textAddOp("note", { x: 0, y: 0, w: 900 }, false, "main").w, 900);
  assert.equal(textAddOp("note", { x: 0, y: 0, w: 100 }, false, "main").w, 240);
});

test("a new note opens empty (the hint shows); a written one keeps its words", { skip }, () => {
  const { noteDraft, NOTE_HINT } = mod;
  assert.equal(noteDraft("Note"), "");
  assert.equal(noteDraft(undefined), "");
  assert.equal(noteDraft("# Hero\n- a"), "# Hero\n- a");
  assert.match(NOTE_HINT, /^# /);
  assert.match(NOTE_HINT, /- \[ \]/);
});
