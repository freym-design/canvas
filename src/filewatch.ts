// The watch of a board's files. chokidar watched each file alone, and on macOS that is one open file
// each. With 10,630 of them the board server could not start a program that answers through a pipe any more (macOS
// refuses it above 10,240 open files, EBADF): no picture was made, on every board. A watch on a folder holds none.
// macOS and Windows: one watch for all of the project's folder (to close one of 800 took 40 ms). Elsewhere: one for
// each folder that holds a used file.
import fs from "node:fs";
import path from "node:path";

export class FileWatch {
  /** Each file by its real path (a folder on the way can be a link): the names the server uses for it. */
  private names = new Map<string, Set<string>>();
  /** The real folders of the files, up to the disk's top: a folder that moves tells of itself only. */
  private folders = new Set<string>();
  private watches = new Map<string, { w: fs.FSWatcher; ino: number }>();
  private readonly real: string;

  constructor(
    root: string,
    private readonly touched: (abs: string) => void,
    private readonly failed: (e: Error) => void,
    private readonly whole = process.platform === "darwin" || process.platform === "win32",
  ) {
    this.real = realOf(root, new Map());
    if (whole) this.watch(this.real);
  }

  /** The files to tell of, there or not. */
  set(files: Iterable<string>) {
    this.names = new Map();
    this.folders = new Set();
    const seen = new Map<string, string>();
    const need = new Set<string>();
    for (const abs of files) {
      const dir = realOf(path.dirname(abs), seen);
      const own = path.join(dir, path.basename(abs));
      this.name(own, abs);
      this.need(dir, need);
      // The file itself can be a link too: a write goes to the file it names.
      let to = own;
      try {
        if (fs.lstatSync(own).isSymbolicLink()) to = fs.realpathSync(own);
      } catch {
        /* not there (yet) */
      }
      if (to === own) continue;
      this.name(to, abs);
      this.need(path.dirname(to), need);
    }
    for (const dir of need) this.watch(dir);
    for (const [dir, { w }] of this.watches)
      if (!need.has(dir) && !(this.whole && dir === this.real)) {
        w.close();
        this.watches.delete(dir);
      }
  }

  close() {
    for (const { w } of this.watches.values()) w.close();
    this.watches.clear();
  }

  private name(real: string, abs: string) {
    (this.names.get(real) ?? this.names.set(real, new Set()).get(real)!).add(abs);
    for (let d = path.dirname(real); !this.folders.has(d); d = path.dirname(d)) this.folders.add(d);
  }

  private need(dir: string, need: Set<string>) {
    if (!(this.whole && (dir === this.real || dir.startsWith(this.real + path.sep)))) need.add(dir);
  }

  private watch(dir: string) {
    const ino = fs.statSync(dir, { throwIfNoEntry: false })?.ino;
    const old = this.watches.get(dir);
    if (old && old.ino === ino) return;
    old?.w.close(); // the folder was made again: elsewhere than on macOS its watch died with the old one
    this.watches.delete(dir);
    if (ino === undefined) return;
    try {
      const w = fs.watch(dir, { recursive: this.whole && dir === this.real, persistent: false }, (_e, name) => this.told(name ? path.join(dir, name) : dir));
      // With no listener an error of a watch ended the server of every project.
      w.on("error", (e) => {
        this.failed(e as Error);
        w.close();
        if (this.watches.get(dir)?.w === w) this.watches.delete(dir);
      });
      this.watches.set(dir, { w, ino });
    } catch (e) {
      this.failed(e as Error);
    }
  }

  private told(real: string) {
    for (const abs of this.names.get(real) ?? []) this.touched(abs);
    if (!this.folders.has(real)) return;
    for (const [file, names] of this.names) if (file.startsWith(real + path.sep)) for (const abs of names) this.touched(abs);
  }
}

/** A folder's real path; of one that is not there, the real path of the part that is. */
function realOf(dir: string, seen: Map<string, string>): string {
  const known = seen.get(dir);
  if (known !== undefined) return known;
  let real: string;
  try {
    real = fs.realpathSync(dir);
  } catch {
    const up = path.dirname(dir);
    real = up === dir ? dir : path.join(realOf(up, seen), path.basename(dir));
  }
  seen.set(dir, real);
  return real;
}
