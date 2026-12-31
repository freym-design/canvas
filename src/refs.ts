// The local files a page refers to (src, href, poster, srcset, url(), @import, quoted media
// paths in inline JS). Used by `freym export` (copy them, recursively) and by `freym serve`
// (watch them, so a change to a page's CSS or image refreshes the node and its picture).
import fs from "node:fs";
import path from "node:path";

const MEDIA = "mp4|webm|mov|m4v|jpe?g|png|webp|gif|svg|avif|css|js|mjs|woff2?|ttf|otf|json|html?";
const DYNAMIC_MEDIA = "png|jpe?g|webp|gif|svg|avif|mp4|webm|mov|m4v|mp3|wav|ogg|glb|gltf|hdr|ktx2";
const MAX_DYNAMIC_FILES = 200;
const REFS = [
  /\b(?:src|href|poster|data-src)\s*=\s*["']([^"']+)["']/gi,
  /url\(\s*["']?([^"')]+?)["']?\s*\)/gi,
  /@import\s+["']([^"']+)["']/gi,
  new RegExp(`["'\`]([^"'\`\\s<>()]+\\.(?:${MEDIA}))(?:[?#][^"'\`\\s]*)?["'\`]`, "gi"),
];
const SRCSET = /\bsrcset\s*=\s*["']([^"']+)["']/gi;
/** Template literal or string concat naming a specific relative subfolder + static media extension (e.g. `'renders/' + id + '.png'` or `` `renders/${id}.png` ``). */
const DYN_TEMPLATE = new RegExp(
  "`((?:\\.\\.?/)*[A-Za-z0-9_-][A-Za-z0-9_./-]*/[A-Za-z0-9_.-]*)\\$\\{[^}`\\r\\n]{1,80}\\}([A-Za-z0-9_.-]*\\.(?:" + DYNAMIC_MEDIA + "))(?:[?#][^`\\r\\n]*)?`",
  "gi",
);
const DYN_CONCAT = new RegExp(
  `(["'])((?:\\.\\.?/)*[A-Za-z0-9_-][A-Za-z0-9_./-]*/[A-Za-z0-9_.-]*)\\1\\s*\\+\\s*[^"'\`;\\r\\n]{1,80}\\s*\\+\\s*(["'])([A-Za-z0-9_.-]*\\.(?:${DYNAMIC_MEDIA}))(?:[?#][^"'\\r\\n]*)?\\3`,
  "gi",
);
/** Files whose text can hold refs. */
export const SCAN = new Set([".html", ".htm", ".css", ".svg", ".js", ".mjs"]);

export type DynamicRefGlob = { dir: string; prefix: string; suffix: string };

/** Dynamic subfolder+extension asset patterns written in JS/HTML (e.g. `'renders/' + id + '.png'`, `` `renders/${id}.png` ``). */
export function dynamicRefGlobs(text: string): DynamicRefGlob[] {
  const seen = new Set<string>();
  const out: DynamicRefGlob[] = [];
  const push = (left: string, right: string) => {
    const slash = left.lastIndexOf("/");
    if (slash <= 0) return;
    const dir = left.slice(0, slash);
    const prefix = left.slice(slash + 1);
    const suffix = right.toLowerCase();
    const key = `${dir}\0${prefix}\0${suffix}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ dir, prefix, suffix });
  };
  for (const m of text.matchAll(DYN_TEMPLATE)) push(m[1], m[2]);
  for (const m of text.matchAll(DYN_CONCAT)) push(m[2], m[4]);
  return out;
}

/** Every ref written in the text, as written (relative, absolute, URL, data: …). */
export function refsIn(text: string): string[] {
  const found: string[] = [];
  for (const re of REFS) for (const m of text.matchAll(re)) found.push(m[1]);
  for (const m of text.matchAll(SRCSET)) for (const part of m[1].split(",")) found.push(part.trim().split(/\s+/)[0]);
  return found;
}

/** A ref that points at a local file: no URL, data:, anchor or template. Returns the path part. */
export function localRef(raw: string): string | null {
  const ref = raw.trim().replace(/[?#].*$/, "");
  if (!ref || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(raw.trim())) return null;
  if (ref.includes("${") || ref.includes("{{")) return null;
  try {
    return decodeURIComponent(ref);
  } catch {
    return ref;
  }
}

const MAX_CACHE = 5000;
type StatKey = { size: bigint; mtimeNs: bigint; ctimeNs: bigint; ino: bigint };
const sameStat = (a: StatKey, b: fs.BigIntStats) => a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.ino === b.ino;

const rawCache = new Map<string, StatKey & { refs: string[]; globs: DynamicRefGlob[] }>();

function readParsed(file: string): { refs: string[]; globs: DynamicRefGlob[] } {
  let st: fs.BigIntStats;
  try {
    st = fs.statSync(file, { bigint: true });
  } catch {
    rawCache.delete(file);
    return { refs: [], globs: [] };
  }
  if (!st.isFile()) return { refs: [], globs: [] };
  const hit = rawCache.get(file);
  if (hit && sameStat(hit, st)) return hit;
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { refs: [], globs: [] };
  }
  const refs = refsIn(text);
  const globs = dynamicRefGlobs(text);
  if (rawCache.size >= MAX_CACHE) rawCache.clear();
  const entry = { size: st.size, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs, ino: st.ino, refs, globs };
  rawCache.set(file, entry);
  return entry;
}

/**
 * Every ref written in `file` (same output as `refsIn`), cached in memory by file stat so
 * repeated scans of unchanged HTML/CSS/JS files cost one stat instead of reading and regex-parsing.
 */
export function fileRefs(file: string): string[] {
  return readParsed(file).refs;
}

/**
 * Existing local media files inside `root` matching dynamic subfolder+extension patterns in `file`
 * (e.g. `'renders/' + id + '.png'` or `` `renders/${id}.png` ``). Never scans `root` itself, never
 * crosses outside `root`, skips hidden/node_modules paths, and caps each pattern to MAX_DYNAMIC_FILES.
 */
export function dynamicFileRefs(file: string, root: string): string[] {
  if (!SCAN.has(path.extname(file).toLowerCase())) return [];
  const { globs } = readParsed(file);
  if (!globs.length) return [];
  let rootReal: string;
  try {
    rootReal = fs.realpathSync(root);
  } catch {
    return [];
  }
  const here = path.dirname(file);
  const out = new Set<string>();
  for (const g of globs) {
    let dirReal: string;
    try {
      dirReal = fs.realpathSync(path.resolve(here, g.dir));
    } catch {
      continue;
    }
    const dirRel = path.relative(rootReal, dirReal);
    // Must be a subfolder strictly inside root (never root itself, never escaping, never hidden/node_modules).
    if (!dirRel || dirRel.startsWith("..") || path.isAbsolute(dirRel)) continue;
    if (dirRel.split(path.sep).some((s) => s.startsWith(".") || s === "node_modules")) continue;
    let names: fs.Dirent[];
    try {
      names = fs.readdirSync(dirReal, { withFileTypes: true });
    } catch {
      continue;
    }
    let added = 0;
    for (const d of names.sort((a, b) => a.name.localeCompare(b.name))) {
      if (added >= MAX_DYNAMIC_FILES) break;
      if (d.name.startsWith(".")) continue;
      const low = d.name.toLowerCase();
      if (g.prefix && !low.startsWith(g.prefix.toLowerCase())) continue;
      if (!low.endsWith(g.suffix)) continue;
      const full = path.join(dirReal, d.name);
      try {
        const real = fs.realpathSync(full);
        const rel = path.relative(rootReal, real);
        if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
        if (rel.split(path.sep).some((s) => s.startsWith(".") || s === "node_modules")) continue;
        if (!fs.statSync(real).isFile()) continue;
        out.add(real);
        added++;
      } catch {
        continue;
      }
    }
  }
  return [...out];
}

/** `missing`: refs with no file yet. `dirs`: the folders of the refs with a part built at run time, and their times. */
type Near = StatKey & { refs: string[]; missing: string[]; dirs: [string, bigint][] };
const cache = new Map<string, Near>();
/** Words that only look like a file name (in a script) are in `missing` too, so it has an end. */
const MAX_MISSING = 60;

const isFile = (abs: string) => Boolean(fs.statSync(abs, { throwIfNoEntry: false })?.isFile());
const dirTime = (dir: string) => fs.statSync(dir, { bigint: true, throwIfNoEntry: false })?.mtimeNs ?? 0n;

/**
 * The refs of one file, cached by its stat. A file that was not there at the first look counts from the moment it is
 *: an agent writes the page first and its pictures and CSS after it, and the canvas and the node's picture
 * stayed without them until the page itself changed.
 */
function nearRefs(file: string, root: string): Near | null {
  if (!SCAN.has(path.extname(file).toLowerCase())) return null;
  let st: fs.BigIntStats;
  try {
    st = fs.statSync(file, { bigint: true });
  } catch {
    return null;
  }
  const key = `${file}\0${root}`;
  const hit = cache.get(key);
  if (hit && sameStat(hit, st) && !hit.missing.some(isFile) && hit.dirs.every(([d, t]) => dirTime(d) === t)) return hit;
  const out = new Set<string>();
  const missing = new Set<string>();
  const here = path.dirname(file);
  const dirs = readParsed(file).globs.map((g): [string, bigint] => {
    const d = path.resolve(here, g.dir);
    return [d, dirTime(d)]; // before the read of the folder: a file that comes after it counts as new
  });
  for (const raw of fileRefs(file)) {
    const ref = localRef(raw);
    if (!ref) continue;
    const abs = ref.startsWith("/") ? path.join(root, ref) : path.resolve(here, ref);
    const rel = path.relative(root, abs);
    if (rel.startsWith("..") || path.isAbsolute(rel)) continue;
    if (rel.split(path.sep).some((s) => s.startsWith(".") || s === "node_modules")) continue;
    if (abs === file) continue;
    const there = fs.statSync(abs, { throwIfNoEntry: false });
    if (there?.isFile()) out.add(abs);
    // Not a folder that is there and has a dot in its name (`href="/"` in a project folder `demo.site`).
    else if (!there && path.extname(abs) && missing.size < MAX_MISSING) missing.add(abs);
  }
  for (const abs of dynamicFileRefs(file, root)) if (abs !== file) out.add(abs);
  if (cache.size >= MAX_CACHE) cache.clear();
  const near: Near = { size: st.size, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs, ino: st.ino, refs: [...out], missing: [...missing], dirs };
  cache.set(key, near);
  return near;
}

/** The refs of `file`, and those of the CSS files among them. */
function walk(file: string, root: string): { refs: Set<string>; missing: Set<string> } {
  const refs = new Set<string>();
  const missing = new Set<string>();
  const queue = [file];
  for (const f of queue) {
    const near = nearRefs(f, root);
    for (const m of near?.missing ?? []) missing.add(m);
    for (const r of near?.refs ?? []) {
      if (r === file || refs.has(r)) continue;
      refs.add(r);
      if (/\.css$/i.test(r)) queue.push(r);
    }
  }
  return { refs, missing };
}

/**
 * The existing local files that `file` refers to, itself or through its CSS, inside `root` and not hidden. What a script
 * loads or imports is not in it (src/loads.ts has that, from the page's last picture). Cached by the files' stats: a call costs a stat per HTML and CSS file and per missing ref.
 */
export const directRefs = (file: string, root: string): string[] => [...walk(file, root).refs];

/** The refs of `file` that are not there yet: the server waits for them (`syncFileWatch`). */
export const missingRefs = (file: string, root: string): string[] => [...walk(file, root).missing];

/** Whether an HTML page can load files at run time that the static ref scan cannot see. */
export function mayLoadDynamically(htmlReal: string, scan: { real: string }[]): boolean {
  if (scan.some((f) => /\.(?:m?js)$/i.test(f.real))) return true;
  try {
    const html = fs.readFileSync(htmlReal, "utf8");
    return /<(?:script|iframe|object|embed)\b|\b(?:src|href|poster)\s*=\s*[^"'\s]/i.test(html);
  } catch {
    return true;
  }
}
