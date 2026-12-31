// Streams that go into an HTTP answer. `file.pipe(res)` passes no error on: a file that exists but cannot
// be opened (its rights, another owner), or one that goes between the check and the open, emitted `error` with no
// listener, and Node stopped the board server of all projects. A client that leaves also kept the file open.
import fs from "node:fs";
import type http from "node:http";
import { pipeline, type Readable, type Transform } from "node:stream";

/** Pipe into the answer: an error on either side, or a client that leaves, ends both and nothing else. */
export function pipeTo(res: http.ServerResponse, from: NodeJS.ReadableStream, through?: Transform): void {
  // A client that left before this: pipeline() throws for a closed answer, and a throw in the "open" handler below
  // stopped the server of all projects (a tab that closed with 240 pictures on their way).
  if (res.destroyed || res.writableEnded) {
    (from as Partial<Readable>).destroy?.();
    through?.destroy();
    return;
  }
  const done = () => {}; // pipeline has destroyed the streams: the client sees a cut answer
  if (through) pipeline(from, through, res, done);
  else pipeline(from, res, done);
}

/** Answer with a file. The head goes out when the file is open, so one that cannot be read answers 404 or 500. */
export function pipeFile(
  res: http.ServerResponse,
  file: string,
  head: { status?: number; headers: http.OutgoingHttpHeaders },
  opts: { range?: { start: number; end: number }; through?: Transform } = {},
): void {
  const from = fs.createReadStream(file, opts.range);
  from.on("error", (e: NodeJS.ErrnoException) => {
    if (res.headersSent || res.destroyed) return;
    const gone = e.code === "ENOENT";
    res.writeHead(gone ? 404 : 500, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
    res.end(gone ? "not found" : "the server cannot read this file");
  });
  from.once("open", () => {
    if (res.destroyed) return void from.destroy();
    res.writeHead(head.status ?? 200, head.headers);
    pipeTo(res, from, opts.through);
  });
}
