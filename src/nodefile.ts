import { isUtf8 } from "node:buffer";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { isUrl, hasDotSegment } from "./paths.js";
import { BoardError } from "./errors.js";
import type { BoardNode } from "./store.js";

export const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

export const NOT_UTF8 = "this page is not saved as UTF-8: save it as UTF-8 first, then freym can change it";

/**
 * In place, as an editor saves (see the note at the top). Never into a page of another encoding: its
 * text was read as UTF-8, so a write would put a \uFFFD in place of every accented letter of the page, for good.
 */
export function writeInPlace(file: string, text: string) {
  if (!isUtf8(fs.readFileSync(file))) throw new BoardError(NOT_UTF8, 1);
  fs.writeFileSync(file, text);
}

/**
 * The HTML file of a node, resolved as the files server serves it: a project file, or a file
 * outside the project (absolute src) inside its folder (`node.root` or the file's own folder).
 * Never a hidden path (.board, .git), never through a symlink out of that folder.
 */
export function nodeHtmlFile(root: string, node: BoardNode | undefined): { file: string } | { reason: string; status: 400 | 404 } {
  if (!node) return { reason: "the node is gone", status: 404 };
  if (node.kind) return { reason: `a ${node.kind} node, not an HTML page`, status: 400 };
  if (node.state || !node.src) return { reason: "the node has no file yet", status: 400 };
  if (isUrl(node.src)) return { reason: "a web address, not a file", status: 400 };
  if (!/\.html?$/i.test(node.src)) return { reason: "not an HTML page", status: 400 };
  const base = path.isAbsolute(node.src) ? (node.root ?? path.dirname(node.src)) : root;
  const rel = path.isAbsolute(node.src) ? path.relative(base, node.src) : node.src;
  if (rel.includes("\0") || hasDotSegment(rel)) return { reason: "a hidden or parent path", status: 404 };
  let real: string;
  let realBase: string;
  try {
    realBase = fs.realpathSync(base);
    real = fs.realpathSync(path.resolve(realBase, rel));
  } catch {
    return { reason: "the file is missing", status: 404 };
  }
  const inside = path.relative(realBase, real);
  if (!inside || inside.startsWith("..") || path.isAbsolute(inside) || hasDotSegment(inside)) return { reason: "the file is outside its folder", status: 404 };
  if (!fs.statSync(real).isFile()) return { reason: "not a file", status: 404 };
  return { file: real };
}
