// «New project» and «Open folder» of the project list. Two POST routes on the server's own host (src/server.ts `hub()`):
//   /api/hub/open  the system's folder picker, then a board in that folder
//   /api/hub/new   {name}: a new folder in ~/freym-projects/ with a board
// Each one answers {ok, url} (the project's canvas) and the page goes there.
//
// A page on a project's files origin, another site or a tunnel must never open a picker or make
// folders: `startGuard` takes only a same-origin JSON POST from the hub's origin, with no proxy headers.
import { execFile } from "node:child_process";
import type http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { boardPaths, initBoard, linkedWorktree } from "./store.js";
import { BoardError } from "./errors.js";


/** Where «New project» makes its folders: ~/freym-projects/<name>, outside ~/Documents (iCloud may move its files away). */
export const projectsBase = () => path.join(os.homedir(), "freym-projects");

/** A folder name from a project name: lower case letters and digits of any script, "-" between them. */
export function folderName(name: string): string | null {
  const s = name
    .normalize("NFC")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
  return s || null;
}

/** The name the hub shows: the words the person typed, one line, at most 80 characters. */
export const displayName = (name: string) => name.replace(/\s+/g, " ").trim().slice(0, 80);

/** Make ~/freym-projects/<name>/ (a new, empty folder: an existing one is refused, never reused). */
export function makeProjectFolder(name: unknown): { dir: string; name: string } {
  if (typeof name !== "string" || !displayName(name)) throw new BoardError("type a name for the project", 1);
  const folder = folderName(name);
  if (!folder) throw new BoardError("the name needs a letter or a digit", 1);
  const base = projectsBase();
  const dir = path.join(base, folder);
  // folderName keeps no "/", "." or "..": the folder is always one level under the base.
  if (path.dirname(path.resolve(dir)) !== path.resolve(base)) throw new BoardError("that name cannot be a folder", 1);
  fs.mkdirSync(base, { recursive: true });
  try {
    fs.mkdirSync(dir); // not recursive: a folder that exists already throws
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new BoardError(`${tildeOf(dir)} exists already: pick another name, or open it with «Open folder»`, 1);
    throw e;
  }
  return { dir, name: displayName(name) };
}

const tildeOf = (p: string) => {
  const home = os.homedir();
  return p === home || p.startsWith(home + path.sep) ? "~" + p.slice(home.length) : p;
};

/**
 * A folder the hub may open, with a board in it (made when it has none, as `freym init` does). Refused:
 * not a folder, the disk's root, the home folder or a folder above it (a board there would be found from
 * every folder under it), a linked git worktree (its board is the main checkout's, as `freym init` says).
 */
export function prepareFolder(dir: string): string {
  const root = path.resolve(dir);
  let st: fs.Stats;
  try {
    st = fs.statSync(root);
  } catch {
    throw new BoardError(`${tildeOf(root)} is not there`, 2);
  }
  if (!st.isDirectory()) throw new BoardError(`${tildeOf(root)} is not a folder`, 1);
  const home = path.resolve(os.homedir());
  if (root === path.parse(root).root || root === home || home.startsWith(root + path.sep))
    throw new BoardError("pick a project folder: freym makes no board in your home folder or above it", 1);
  const wt = linkedWorktree(root);
  if (wt) throw new BoardError(`${tildeOf(root)} is a git worktree of ${tildeOf(wt.main)}: open that folder instead`, 1);
  if (!fs.existsSync(boardPaths(root).file)) initBoard(root);
  return root;
}

export type Pick = { path: string } | { canceled: true };

/**
 * The Mac's own folder picker, shown by the server (it runs on this Mac). FREYM_PICK_FOLDER stands in for
 * it (tests, captures): an absolute path is the folder picked, any other value is a cancel.
 * Async: the one server keeps serving every project while the dialog is open.
 */
export function pickFolder(): Promise<Pick> {
  const stub = process.env.FREYM_PICK_FOLDER;
  if (stub !== undefined) return Promise.resolve(path.isAbsolute(stub) ? { path: stub } : { canceled: true });
  if (process.platform !== "darwin") return Promise.reject(new BoardError("the folder picker is on a Mac only: run freym init && freym serve in the folder", 1));
  const from = "(path to home folder)";
  const script = ["activate", `POSIX path of (choose folder with prompt "Open a project folder in freym" default location ${from})`];
  return new Promise((resolve, reject) => {
    execFile("osascript", script.flatMap((l) => ["-e", l]), { timeout: 10 * 60_000 }, (err, stdout, stderr) => {
      if (err) {
        // -128: the person pressed Cancel.
        if (/-128\b|User canceled/i.test(String(stderr))) return resolve({ canceled: true });
        return reject(new BoardError(`the folder picker did not open (${String(stderr).trim() || err.message})`, 3));
      }
      const p = String(stdout).replace(/\n+$/, "").replace(/(.)\/+$/, "$1");
      resolve(p ? { path: p } : { canceled: true });
    });
  });
}

const PROXY_HEADERS = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip", "cf-connecting-ip", "true-client-ip", "via"];
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/**
 * Who may call the start routes: the hub page itself, on this Mac. null = yes, else the answer to send.
 * - POST with Content-Type application/json (a form or a text/plain POST from another page is refused,
 *   and a JSON one from another origin needs a preflight that this server never allows);
 * - Sec-Fetch-Site same-origin (a browser sets it and a page cannot): a page on `<slug>.files.localhost`,
 *   on the canvas origin or on another site is refused; a client that sends none is refused too;
 * - Origin, when sent, is the hub's own; with `own` (a route that a canvas has too) it must be there and be that one;
 * - no proxy headers and a loopback peer: never through a tunnel.
 */
export function startGuard(req: http.IncomingMessage, port: number, own?: string): { status: number; error: string } | null {
  if (req.method !== "POST") return { status: 405, error: "POST only" };
  const type = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
  if (type !== "application/json") return { status: 415, error: "JSON only" };
  if (req.headers["sec-fetch-site"] !== "same-origin") return { status: 403, error: "forbidden" };
  const origin = req.headers.origin;
  if (own ? origin !== own : origin !== undefined && origin !== `http://localhost:${port}` && origin !== `http://127.0.0.1:${port}`) return { status: 403, error: "forbidden" };
  if (PROXY_HEADERS.some((h) => req.headers[h] !== undefined)) return { status: 403, error: "forbidden" };
  const peer = req.socket.remoteAddress;
  if (peer && !LOOPBACK.has(peer)) return { status: 403, error: "forbidden" };
  return null;
}
