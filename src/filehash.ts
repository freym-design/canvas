// Content hashes for fingerprints and pictures. One cache: a file whose size, timestamps and inode did not change
// returns its hash in one stat; a file written again with the same bytes gives the same hash, so its picture stays.
import fs from "node:fs";
import crypto from "node:crypto";

type Entry = { size: bigint; mtimeNs: bigint; ctimeNs: bigint; ino: bigint; sha: string };

const MAX_ENTRIES = 10_000;
const CHUNK_THRESHOLD = 4 * 1024 * 1024;
const CHUNK_SIZE = 256 * 1024;
const cache = new Map<string, Entry>();

/** SHA-256 hex digest of an in-memory buffer or UTF-8 string. */
export const bufferSha = (data: Buffer | string): string => crypto.createHash("sha256").update(data).digest("hex");

function hashFile(file: string, size: number): string {
  if (size <= CHUNK_THRESHOLD) {
    return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  }
  const h = crypto.createHash("sha256");
  const buf = Buffer.allocUnsafe(CHUNK_SIZE);
  const fd = fs.openSync(file, "r");
  try {
    let n: number;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return h.digest("hex");
}

/**
 * The SHA-256 hex digest and byte size of a regular file on disk, or null if missing/unreadable.
 * Cached in memory by (size, mtimeNs, ctimeNs, ino) so repeated checks cost one stat syscall.
 */
export function fileInfo(file: string): { sha: string; size: number } | null {
  let st: fs.BigIntStats;
  try {
    st = fs.statSync(file, { bigint: true });
  } catch {
    cache.delete(file);
    return null;
  }
  if (!st.isFile()) return null;
  const size = Number(st.size);
  const hit = cache.get(file);
  if (hit && hit.size === st.size && hit.mtimeNs === st.mtimeNs && hit.ctimeNs === st.ctimeNs && hit.ino === st.ino) {
    return { sha: hit.sha, size };
  }
  let sha: string;
  try {
    sha = hashFile(file, size);
  } catch {
    cache.delete(file);
    return null;
  }
  if (cache.size >= MAX_ENTRIES) cache.clear();
  cache.set(file, { size: st.size, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs, ino: st.ino, sha });
  return { sha, size };
}

/** The SHA-256 hex digest of a regular file on disk, or null if missing/unreadable. */
export const fileSha = (file: string): string | null => fileInfo(file)?.sha ?? null;
