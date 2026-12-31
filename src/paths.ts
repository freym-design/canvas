// Path rules shared by the CLI (turn an argument into a board src) and the
// artifact server (turn a URL path into a file it may serve).
//
// A node's src is one of:
//   - an http(s) URL
//   - a project-relative path ("artifacts/hero.html")
//   - an absolute path to a file outside the project; the server then serves
//     only that file's folder (or the node's `root`, a folder above it)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BoardError } from "./errors.js";

export const isUrl = (s: string) => /^https?:\/\//i.test(s);
/** True for local/LAN http(s) URLs (Expo Web, Vite, Next dev servers). */
export function isLocalAppUrl(s: string): boolean {
  if (!isUrl(s)) return false;
  try {
    const h = new URL(s).hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return (
      h === "localhost" ||
      h.endsWith(".localhost") ||
      h.endsWith(".local") ||
      h === "::1" ||
      /^127\./.test(h) ||
      /^10\./.test(h) ||
      /^192\.168\./.test(h) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(h)
    );
  } catch {
    return false;
  }
}

/** True when any path segment is hidden (".env", ".git") or a parent ref (".."). */
export const hasDotSegment = (p: string) => p.split(/[\\/]/).some((seg) => seg.startsWith("."));

/** True for "/", the home folder and every folder above it: far too broad to serve. */
function tooBroad(dir: string): boolean {
  const home = os.homedir();
  return dir === path.parse(dir).root || home === dir || home.startsWith(dir + path.sep);
}

/** A src the board accepts (no file system access). Throws BoardError(1). */
export function checkSrc(src: unknown, root?: unknown): void {
  const bad = (why: string): never => {
    throw new BoardError(`invalid src ${JSON.stringify(src)}: ${why}`, 1);
  };
  if (typeof src !== "string" || !src || src.includes("\0")) bad("empty or not a string");
  const s = src as string;
  if (isUrl(s) || !path.isAbsolute(s)) {
    if (root !== undefined) bad("root is only for files outside the project");
    if (!isUrl(s) && (s.includes("\\") || hasDotSegment(s))) bad("hidden or parent path segment");
    return;
  }
  if (hasDotSegment(s)) bad("a hidden folder or dotfile is never served");
  const dir = root === undefined ? path.dirname(s) : root;
  if (typeof dir !== "string" || !path.isAbsolute(dir) || hasDotSegment(dir)) bad("root must be an absolute, visible folder");
  if (!s.startsWith((dir as string) + path.sep)) bad("root must contain the file");
  if (tooBroad(dir as string)) bad(`root ${dir} is too broad to serve`);
}

/**
 * CLI argument → board src. Files inside the project become relative paths;
 * files outside become absolute paths (+ an optional wider `root` folder).
 */
export function toSrc(projectRoot: string, cwd: string, input: string, rootOpt?: string): { src: string; root?: string } {
  if (isUrl(input)) return { src: input };
  const abs = path.resolve(cwd, input);
  if (!fs.existsSync(abs)) throw new BoardError(`file not found: ${input}`, 2);
  const real = fs.realpathSync(abs);
  const rel = path.relative(fs.realpathSync(projectRoot), real);
  const inside = rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  if (inside) {
    if (hasDotSegment(rel)) {
      // Also a file of a worktree in .claude/worktrees/ (the board is the main checkout's there).
      throw new BoardError(`${input} is inside a hidden folder or is a dotfile; these are not served. Write new files in the folder that \`freym new "<task>"\` prints`, 1);
    }
    return { src: rel.split(path.sep).join("/") };
  }
  if (fs.statSync(real).isDirectory()) throw new BoardError(`${input} is a folder; pass an HTML file`, 1);
  let root: string | undefined;
  if (rootOpt) {
    const r = path.resolve(cwd, rootOpt);
    if (!fs.existsSync(r)) throw new BoardError(`root folder not found: ${rootOpt}`, 2);
    root = fs.realpathSync(r);
  }
  checkSrc(real, root);
  return root ? { src: real, root } : { src: real };
}

/** URL path → absolute file inside `root`, or an HTTP status. Used for the project and for outside nodes. */
export function resolveArtifact(root: string, urlPath: string): { file: string } | { status: 403 | 404 } {
  let rel: string;
  try {
    rel = decodeURIComponent(urlPath).replace(/^\/+/, "");
  } catch {
    return { status: 403 };
  }
  if (rel.includes("\0") || hasDotSegment(rel)) return { status: 403 };
  let realRoot: string;
  let real: string;
  try {
    realRoot = fs.realpathSync(root);
    real = fs.realpathSync(path.resolve(realRoot, rel));
  } catch {
    return { status: 404 };
  }
  const inside = path.relative(realRoot, real);
  // A symlink can point out of the root or into a hidden folder.
  if (inside.startsWith("..") || path.isAbsolute(inside) || hasDotSegment(inside)) return { status: 403 };
  if (fs.statSync(real).isDirectory()) {
    const index = path.join(real, "index.html");
    return fs.existsSync(index) ? { file: index } : { status: 404 };
  }
  return { file: real };
}
