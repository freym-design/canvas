import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "vite";

const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const kept = new Map();
const expose = (name, value) => {
  if (!kept.has(name)) kept.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
};
let dir;
let api;
let hist;
let warn;

before(async () => {
  dir = await fs.promises.mkdtemp(path.join(project, "node_modules/.unsaved-test-"));
  const built = await build({
    configFile: false,
    root: project,
    logLevel: "silent",
    build: {
      ssr: true,
      write: false,
      minify: false,
      rollupOptions: {
        input: { api: path.join(project, "ui/api.ts"), history: path.join(project, "ui/history.ts") },
        output: { entryFileNames: "[name].mjs", chunkFileNames: "[name]-[hash].mjs" },
      },
    },
  });
  for (const out of built.output) if (out.type === "chunk") await fs.promises.writeFile(path.join(dir, out.fileName), out.code);
  expose("window", {});
  expose("location", { search: "", hash: "", pathname: "/" });
  expose("fetch", fetch);
  warn = console.warn;
  console.warn = () => {};
  api = await import(pathToFileURL(path.join(dir, "api.mjs")).href);
  hist = await import(pathToFileURL(path.join(dir, "history.mjs")).href);
});
after(async () => {
  console.warn = warn;
  for (const [name, d] of kept) d ? Object.defineProperty(globalThis, name, d) : delete globalThis[name];
  await fs.promises.rm(dir, { recursive: true, force: true });
});

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

test("sendOp never throws: no answer = lost, with plain words; a refusal keeps the board's words", async () => {
  const op = { op: "set", id: "a", text: "x" };
  globalThis.fetch = async () => {
    throw new TypeError("Failed to fetch");
  };
  assert.deepEqual(await api.sendOp(op), { ok: false, lost: true, error: "the board server did not answer" });
  globalThis.fetch = async () => new Response("the board did not answer", { status: 504 });
  const late = await api.sendOp(op);
  assert.equal(late.lost, true);
  assert.doesNotMatch(late.error, /HTTP|504|fetch/i, "no code words for a person");
  globalThis.fetch = async () => json(400, { ok: false, error: "no node with id a" });
  assert.deepEqual(await api.sendOp(op), { ok: false, error: "no node with id a" });
  globalThis.fetch = async () => json(200, { ok: true });
  assert.deepEqual(await api.sendOp(op), { ok: true });
  // 503: the board could not write now (its lock, a board.json that is away) and says «try again»: ⌘Z keeps its step.
  globalThis.fetch = async () => json(503, { ok: false, error: "another process took the board's lock" });
  assert.deepEqual(await api.sendOp(op), { ok: false, lost: true, error: "another process took the board's lock" });
});

test("⌘Z with no answer keeps the step; a refused one goes away", async () => {
  const { History, runStep } = hist;
  const at = { a: { id: "a", page: "main", x: 9, y: 9, title: "A" }, b: { id: "b", page: "main", x: 9, y: 9, title: "B" } };
  const lost = { ok: false, lost: true, error: "the board server did not answer" };
  const no = { ok: false, error: "no node with id b" };
  const move = { kind: "move", page: "main", items: ["a", "b"].map((id) => ({ id, from: { x: 0, y: 0 }, to: { x: 9, y: 9 } })) };

  const r = await runStep(move, "undo", async () => lost, (id) => at[id]);
  assert.equal(r.step, undefined);
  assert.deepEqual(r.keep, move);
  assert.equal(r.error, lost.error);
  // back() puts it on the list it came from, and leaves the other list alone.
  const h = new History(() => {});
  h.push(move);
  h.back("undo", h.take("undo", "main"));
  assert.ok(h.has("undo", "main"));
  assert.ok(!h.has("redo", "main"));

  // One of two refused: the step goes on with the node that moved.
  const half = await runStep(move, "undo", async (op) => (op.id === "b" ? no : { ok: true }), (id) => at[id]);
  assert.deepEqual(half.step.items.map((i) => i.id), ["a"]);
  assert.equal(half.keep, undefined);
  const refused = await runStep(move, "undo", async () => no, (id) => at[id]);
  assert.equal(refused.step, undefined);
  assert.equal(refused.keep, undefined);

  // A delete of three, brought back last first: no answer at the second. What came back can be redone, the
  // rest waits, and nothing after the first silence is sent.
  const sent = [];
  const del = { kind: "remove", page: "main", ids: ["a", "b", "c"] };
  const part = await runStep(del, "undo", async (op) => (sent.push(op.id), op.id === "c" ? { ok: true } : lost), () => undefined);
  assert.deepEqual(sent, ["c", "b"]);
  assert.deepEqual(part.step.ids, ["c"]);
  assert.deepEqual(part.keep.ids, ["a", "b"]);
});
