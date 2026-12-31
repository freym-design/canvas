import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { apply, initBoard, readBoard } from "../dist/store.js";
import { resolveTopOrder } from "../dist/page-tree.js";

test("page folders: add, rename, move pages in/out, delete folder keeps pages, normalize strips orphans", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "freym-folders-"));
  try {
    initBoard(dir);

    // Flat board has no folders key by default.
    const b0 = readBoard(dir);
    assert.equal(b0.folders, undefined);

    // Create a folder.
    const f1 = await apply(dir, { op: "folder-add", name: "Hair Studio" });
    assert.ok(f1.folder);
    assert.equal(f1.folder.name, "Hair Studio");
    assert.equal(f1.board.folders?.length, 1);

    // Create a page directly inside the folder.
    const p1 = await apply(dir, { op: "page-add", title: "Flow & Entry", folder: f1.folder.id });
    assert.equal(p1.page?.folder, f1.folder.id);

    // Move main page into the folder, then back to root.
    const movedIn = await apply(dir, { op: "page-set", id: "main", folder: f1.folder.id });
    assert.equal(movedIn.page?.folder, f1.folder.id);
    const movedOut = await apply(dir, { op: "page-set", id: "main", folder: null });
    assert.equal(movedOut.page?.folder, undefined);

    // Rename folder and reorder folders + pages block atomically.
    const f2 = await apply(dir, { op: "folder-add", name: "Marketing" });
    const p2 = await apply(dir, { op: "page-add", title: "Ads", folder: f2.folder.id });
    const renamed = await apply(dir, { op: "folder-set", id: f1.folder.id, name: "Studio Flows" });
    assert.equal(renamed.folder?.name, "Studio Flows");
    const reordered = await apply(dir, { op: "folder-set", id: f2.folder.id, index: 0, pageIndex: 0 });
    assert.equal(reordered.board.folders?.[0].id, f2.folder.id, "folder moved to top of board.folders");
    assert.equal(reordered.board.pages[0].id, p2.page?.id, "folder pages block moved to top of board.pages");
    await apply(dir, { op: "folder-rm", id: f2.folder.id });

    // Delete folder: pages stay intact and return to project root.
    const removed = await apply(dir, { op: "folder-rm", id: f1.folder.id });
    assert.equal(removed.board.folders, undefined);
    assert.equal(removed.board.pages.find((p) => p.id === p1.page?.id)?.folder, undefined);
    assert.ok(removed.board.pages.some((p) => p.id === p1.page?.id), "pages inside deleted folder are preserved");

    // Backwards compatibility / orphan cleanup: manually write a page referencing a deleted folder.
    const file = path.join(dir, ".board", "board.json");
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    raw.pages[0].folder = "f-missing";
    fs.writeFileSync(file, JSON.stringify(raw, null, 2));
    const cleaned = readBoard(dir);
    assert.equal(cleaned.pages[0].folder, undefined, "orphaned folder ref is stripped on read");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("page folders: topIndex reorders empty & populated folders, keeps empty folder position across moves/archives", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "freym-folders-order-"));
  const topIds = (b) => resolveTopOrder(b.pages, b.folders ?? [], b.pageOrder).map((x) => `${x.kind}:${x.id}`);
  try {
    initBoard(dir);
    const p2 = await apply(dir, { op: "page-add", title: "Second" });
    const p3 = await apply(dir, { op: "page-add", title: "Third" });
    const fEmpty = await apply(dir, { op: "folder-add", name: "Empty" });
    const fFull = await apply(dir, { op: "folder-add", name: "Full" });
    const pf = await apply(dir, { op: "page-add", title: "Inside", folder: fFull.folder.id });

    // Default order: root pages, non-empty folder at its first page, then empty folder at end.
    assert.deepEqual(topIds(readBoard(dir)), [
      "page:main",
      `page:${p2.page.id}`,
      `page:${p3.page.id}`,
      `folder:${fFull.folder.id}`,
      `folder:${fEmpty.folder.id}`,
    ]);

    // Drag empty folder to the very top (topIndex: 0).
    await apply(dir, { op: "folder-set", id: fEmpty.folder.id, topIndex: 0 });
    assert.deepEqual(topIds(readBoard(dir)), [
      `folder:${fEmpty.folder.id}`,
      "page:main",
      `page:${p2.page.id}`,
      `page:${p3.page.id}`,
      `folder:${fFull.folder.id}`,
    ]);
    assert.equal(readBoard(dir).folders?.[0].id, fEmpty.folder.id, "board.folders matches visual order");

    // Drag empty folder between main and Second (topIndex: 1).
    await apply(dir, { op: "folder-set", id: fEmpty.folder.id, topIndex: 1 });
    assert.deepEqual(topIds(readBoard(dir)), [
      "page:main",
      `folder:${fEmpty.folder.id}`,
      `page:${p2.page.id}`,
      `page:${p3.page.id}`,
      `folder:${fFull.folder.id}`,
    ]);

    // Drag populated folder right before empty folder (topIndex: 1).
    await apply(dir, { op: "folder-set", id: fFull.folder.id, topIndex: 1 });
    assert.deepEqual(topIds(readBoard(dir)), [
      "page:main",
      `folder:${fFull.folder.id}`,
      `folder:${fEmpty.folder.id}`,
      `page:${p2.page.id}`,
      `page:${p3.page.id}`,
    ]);
    assert.deepEqual(
      readBoard(dir).folders?.map((f) => f.id),
      [fFull.folder.id, fEmpty.folder.id],
    );

    // Drag populated folder right after empty folder (topIndex: 2).
    await apply(dir, { op: "folder-set", id: fFull.folder.id, topIndex: 2 });
    assert.deepEqual(topIds(readBoard(dir)), [
      "page:main",
      `folder:${fEmpty.folder.id}`,
      `folder:${fFull.folder.id}`,
      `page:${p2.page.id}`,
      `page:${p3.page.id}`,
    ]);

    // Drag root page Third into Empty folder: Empty folder stays at index 1 instead of jumping to Third's old slot.
    await apply(dir, { op: "page-set", id: p3.page.id, folder: fEmpty.folder.id });
    assert.deepEqual(topIds(readBoard(dir)), [
      "page:main",
      `folder:${fEmpty.folder.id}`,
      `folder:${fFull.folder.id}`,
      `page:${p2.page.id}`,
    ]);

    // Move Third back out of Empty folder before main (topIndex: 0): Empty folder stays in place.
    await apply(dir, { op: "page-set", id: p3.page.id, folder: null, topIndex: 0 });
    assert.deepEqual(topIds(readBoard(dir)), [
      `page:${p3.page.id}`,
      "page:main",
      `folder:${fEmpty.folder.id}`,
      `folder:${fFull.folder.id}`,
      `page:${p2.page.id}`,
    ]);

    // Archive last page inside Full folder: Full folder stays in place.
    await apply(dir, { op: "page-set", id: pf.page.id, archived: true });
    assert.deepEqual(topIds(readBoard(dir)), [
      `page:${p3.page.id}`,
      "page:main",
      `folder:${fEmpty.folder.id}`,
      `folder:${fFull.folder.id}`,
      `page:${p2.page.id}`,
    ]);

    // Unarchive and delete Full folder: its page stays where Full was; deleting last folder clears pageOrder.
    await apply(dir, { op: "page-set", id: pf.page.id, archived: false });
    await apply(dir, { op: "folder-rm", id: fFull.folder.id });
    assert.deepEqual(topIds(readBoard(dir)), [
      `page:${p3.page.id}`,
      "page:main",
      `folder:${fEmpty.folder.id}`,
      `page:${pf.page.id}`,
      `page:${p2.page.id}`,
    ]);
    await apply(dir, { op: "folder-rm", id: fEmpty.folder.id });
    assert.equal(readBoard(dir).folders, undefined);
    assert.equal(readBoard(dir).pageOrder, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
