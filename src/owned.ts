import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export type OwnedKind = "run" | "upload" | "gen" | "copy" | "add";
export type Owned = { at: string; kind: OwnedKind; path: string; size?: number; sha?: string; task?: string; page?: string };

/** Files larger than this get a size and no sha (a long video would hold the command up). */
const SHA_MAX = 64 * 1024 * 1024;

export const ownedFile = (root: string) => path.join(root, ".board", "owned.jsonl");

/** One line for a file or folder freym made (a path inside the project is relative). Never throws: a record never stops the work it describes. */
export function recordOwned(root: string, kind: OwnedKind, file: string, more: { task?: string; page?: string } = {}): void {
  try {
    const rel = path.relative(root, file);
    const inside = rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
    const rec: Owned = { at: new Date().toISOString(), kind, path: inside ? rel.split(path.sep).join("/") : file, ...more };
    const st = fs.lstatSync(file);
    if (st.isFile()) {
      rec.size = st.size;
      if (st.size <= SHA_MAX) rec.sha = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    }
    fs.appendFileSync(ownedFile(root), JSON.stringify(rec) + "\n");
  } catch {
    /* no .board here, or the file went in between */
  }
}

/** The records (a line that does not parse is skipped). */
export function readOwned(root: string): Owned[] {
  let text = "";
  try {
    text = fs.readFileSync(ownedFile(root), "utf8");
  } catch {
    return [];
  }
  const out: Owned[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as Owned;
      if (r && typeof r.path === "string" && typeof r.kind === "string") out.push(r);
    } catch {
      /* a half-written last line */
    }
  }
  return out;
}
