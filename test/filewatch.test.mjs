// The watch of a board's files (src/filewatch.ts): folders, never one open file per file.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FileWatch } from "../dist/filewatch.js";

const tmp = (name) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `freym-watch-${name}-`)));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const put = (f, text = "x") => (fs.mkdirSync(path.dirname(f), { recursive: true }), fs.writeFileSync(f, text));
const openFiles = () => fs.readdirSync("/dev/fd").length;

for (const whole of process.platform === "darwin" ? [true, false] : [false]) {
  const kind = whole ? "one watch for the project" : "one watch for each folder";

  test(`${kind}: every kind of write of a used file is told, another file's is not`, async () => {
    const root = tmp("root");
    const away = tmp("away");
    const at = (f) => path.join(root, f);
    put(at("a/page.html"));
    put(at("a/other.html"));
    put(at("deep/er/pic.png"));
    put(path.join(away, "out.html"));
    put(path.join(away, "real/in.html"));
    fs.symlinkSync(path.join(away, "real"), at("linked"));
    const told = [];
    const w = new FileWatch(root, (f) => told.push(f), (e) => told.push(e.message), whole);
    const used = [at("a/page.html"), at("a/late.css"), at("deep/er/pic.png"), at("linked/in.html"), path.join(away, "out.html")];
    w.set(used);
    try {
      await wait(400);
      const says = async (f, go, name) => {
        told.length = 0;
        go();
        for (let i = 0; i < 300 && !told.includes(f); i++) await wait(10);
        assert.ok(told.includes(f), `${name}: not told`);
        await wait(150);
      };
      const page = at("a/page.html");
      await says(page, () => fs.writeFileSync(page, "in place"), "a write in place");
      await says(page, () => (fs.writeFileSync(`${page}.tmp`, "2"), fs.renameSync(`${page}.tmp`, page)), "a write and a rename");
      await says(page, () => fs.unlinkSync(page), "removed");
      await says(page, () => fs.writeFileSync(page, "back"), "made again");
      await says(at("a/late.css"), () => fs.writeFileSync(at("a/late.css"), "late"), "a file that was not there");
      await says(at("linked/in.html"), () => fs.writeFileSync(path.join(away, "real/in.html"), "2"), "through a linked folder");
      await says(path.join(away, "out.html"), () => fs.writeFileSync(path.join(away, "out.html"), "2"), "outside the project");
      if (whole) {
        const pic = at("deep/er/pic.png");
        await says(pic, () => fs.renameSync(at("deep"), at("gone")), "a folder above it moved away");
        await says(pic, () => fs.renameSync(at("gone"), at("deep")), "and came back");
      }
      told.length = 0;
      fs.writeFileSync(at("a/other.html"), "not on the board");
      await wait(400);
      assert.deepEqual(told, []);
      w.set(used.filter((f) => f !== page));
      fs.writeFileSync(page, "left the board");
      await wait(400);
      assert.deepEqual(told, []);
    } finally {
      w.close();
    }
  });

  test(`${kind}: 600 files in 60 folders hold no open files`, { skip: process.platform !== "darwin" }, async () => {
    // One open file per file: above 10,240 macOS starts no program with a pipe, so no picture was made.
    const root = tmp("many");
    const files = [];
    for (let i = 0; i < 600; i++) put((files[i] = path.join(root, `d${i % 60}`, `${i}.html`)));
    const before = openFiles();
    const w = new FileWatch(root, () => {}, () => {}, whole);
    w.set(files);
    await wait(300);
    const now = openFiles();
    w.close();
    assert.ok(now - before < 10, `${now - before} more open files`);
  });
}
