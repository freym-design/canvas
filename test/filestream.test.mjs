// A file that goes into an HTTP answer (src/filestream.ts). a tab that closed with many pictures on their
// way stopped the board server of all projects: the file opened after its client had left.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { pipeFile, pipeTo } from "../dist/filestream.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "freym-stream-"));
const file = path.join(dir, "a.bin");
fs.writeFileSync(file, Buffer.alloc(300_000, 7));

/** A server whose answer starts only after the client has left. */
async function afterTheClientLeft(answer) {
  let left;
  const gone = new Promise((r) => (left = r));
  let result;
  const server = http.createServer((_req, res) => {
    res.on("close", () => {
      result = answer(res);
      setTimeout(left, 100); // the file has opened by then
    });
    client.destroy();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const client = http.get({ port: server.address().port }, () => {});
  client.on("error", () => {});
  await gone;
  server.closeAllConnections();
  server.close();
  return result;
}

test("a client that left before the file is open ends its own answer only, plain and with gzip", async () => {
  const thrown = [];
  const on = (e) => thrown.push(e);
  process.on("uncaughtException", on);
  const opened = [];
  const real = fs.createReadStream;
  fs.createReadStream = (...a) => (opened.push(real(...a)), opened.at(-1));
  try {
    await afterTheClientLeft((res) => pipeFile(res, file, { headers: {} }));
    await afterTheClientLeft((res) => pipeFile(res, file, { headers: {} }, { through: zlib.createGzip() }));
    const gz = zlib.createGzip();
    await afterTheClientLeft((res) => pipeTo(res, gz));
    assert.deepEqual(thrown, []);
    assert.equal(opened.length, 2);
    assert.ok(opened.every((s) => s.destroyed), "no file stays open");
    assert.ok(gz.destroyed);
  } finally {
    fs.createReadStream = real;
    process.off("uncaughtException", on);
  }
});

test("the whole file, a part of it, and a file that is not there", async () => {
  const server = http.createServer((req, res) => {
    if (req.url === "/part") return pipeFile(res, file, { status: 206, headers: { "Content-Length": 10 } }, { range: { start: 5, end: 14 } });
    pipeFile(res, req.url === "/none" ? path.join(dir, "none") : file, { headers: {} });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const get = async (p) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`);
    return [r.status, (await r.arrayBuffer()).byteLength];
  };
  assert.deepEqual(await get("/"), [200, 300_000]);
  assert.deepEqual(await get("/part"), [206, 10]);
  assert.equal((await get("/none"))[0], 404);
  server.closeAllConnections();
  server.close();
});
