// Where freym keeps what it makes, and what it tells about it.
//
// Three classes: state (board.json, comments.json, sketches: the truth, never deleted), caches (rebuilt
// from state, bounded by freym itself) and content (pages, images, videos: the user's; no automatic
// process deletes it). New content goes into one visible work folder, `freym/`, next to `.board/`:
//
//   freym/README.md            one paragraph: what the folder is (a pointer; the rules stay in agent-help)
//   freym/uploads/             pictures the user adds on the canvas
//   freym/<page>/<task>/       one folder per agent task (`freym new`): its pages and their own assets
//
// Older projects keep their `uploads/` and `gen/` at the root: freym never moves a live board's files.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { hasSrc, boardPaths, ensureIgnores, type Board } from "./store.js";
import { nodeFile } from "./snaps.js";
import { hasDotSegment, isUrl } from "./paths.js";
import { BoardError } from "./errors.js";
import { recordOwned } from "./owned.js";

/**
 * Nodes whose file is not on this Mac (a second Mac in private mode, a file moved or deleted by hand):
 * the canvas shows «not on this Mac» instead of a 404 page, and never runs them live (storage plan §10).
 * A web address and a placeholder with no file yet are never missing.
 */
export function missingNodes(root: string, board: Board): string[] {
  const out: string[] = [];
  for (const n of board.nodes) {
    if (!hasSrc(n) || n.state === "pending") continue;
    const file = nodeFile(root, n);
    if (file && !fs.existsSync(file)) {
      out.push(n.id);
    }
  }
  return out;
}

// ---- the work folder

export const WORK_DIR = "freym";
/** freym made this folder: only then does it write there (a project may have a `freym/` of its own). */
const WORK_MARK = ".freym-work";
const README = [
  "# freym",
  "",
  "Drafts, options and research that freym and its agents made for the board: not the product. The board",
  "(`.board/board.json`) says which option the user picked; the product's own code and design system are",
  "the truth.",
  "",
  "- `uploads/`: pictures added on the canvas",
  "- `<page>/<task>/`: one folder per agent task (`freym new \"<task>\"`)",
  "",
  "Rules for agents: `freym agent-help`. To keep this folder and `.board/` out of git: `freym init --git private`.",
  "",
].join("\n");

export const workDir = (root: string) => path.join(root, WORK_DIR);

/** "ours" = freym made it; "none" = not there yet; "foreign" = the project's own folder named freym (never used). */
export function workState(root: string): "ours" | "none" | "foreign" {
  const dir = workDir(root);
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dir);
  } catch {
    return "none";
  }
  if (!st.isDirectory()) return "foreign"; // a file or a link named freym
  if (fs.existsSync(path.join(dir, WORK_MARK))) return "ours";
  try {
    const inside = fs.readdirSync(dir, { withFileTypes: true });
    return inside.length ? "foreign" : "none";
  } catch {
    return "foreign";
  }
}

/** The work folder, made when needed (with its mark and README); null when the project has a `freym/` of its own. */
export function ensureWorkDir(root: string): string | null {
  const state = workState(root);
  if (state === "foreign") return null;
  const dir = workDir(root);
  if (state === "none" || !fs.existsSync(path.join(dir, WORK_MARK))) {
    fs.mkdirSync(dir, { recursive: true });
    try {
      fs.writeFileSync(path.join(dir, WORK_MARK), "made by freym: its work folder\n", { flag: "wx" });
    } catch {
      /* another process made it first */
    }
    try {
      fs.writeFileSync(path.join(dir, "README.md"), README, { flag: "wx" });
    } catch {
      /* there already */
    }
  }
  return dir;
}

/** Canvas images: freym/uploads/, or the root's uploads/ when the project has a freym/ of its own. */
export function uploadsDir(root: string): string {
  const w = ensureWorkDir(root);
  return w ? path.join(w, "uploads") : path.join(root, "uploads");
}


/** True when a node's src is a file inside the work folder (freym/). */
export function inWorkDir(src: string): boolean {
  return !isUrl(src) && !path.isAbsolute(src) && src.split("/")[0] === WORK_DIR;
}

/** A Latin folder name from a task's words (Cyrillic spelled out; anything else dropped). */
const CYR: Record<string, string> = Object.fromEntries(
  "а:a б:b в:v г:g д:d е:e ё:e ж:zh з:z и:i й:i к:k л:l м:m н:n о:o п:p р:r с:s т:t у:u ф:f х:h ц:ts ч:ch ш:sh щ:sch ъ: ы:y ь: э:e ю:yu я:ya і:i ї:i є:e ґ:g"
    .split(" ")
    .map((p) => p.split(":") as [string, string]),
);
export function taskSlug(task: string): string {
  const latin = [...task.toLowerCase()].map((c) => CYR[c] ?? c).join("");
  return (
    latin
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48)
      .replace(/-+$/g, "") || "task"
  );
}

/**
 * `freym new "<task>"`: a new, empty folder for one agent task in the work folder,
 * freym/<page>/<task-slug>[-N]/ (never one that exists: an exclusive mkdir), recorded as freym's.
 */
export function newRun(root: string, task: string, page: string): { dir: string; rel: string } {
  const words = task.trim().replace(/\s+/g, " ");
  if (!words) throw new BoardError("name the task: freym new \"Hero options\" --page P", 1);
  const w = ensureWorkDir(root);
  if (!w) throw new BoardError(`${workDir(root)} is a folder of this project, not freym's: rename it to let freym use it (or keep your files where you like and freym add them)`, 1);
  const pageDir = path.join(w, /^[A-Za-z0-9_-]{1,64}$/.test(page) ? page : "pages");
  fs.mkdirSync(pageDir, { recursive: true });
  const base = taskSlug(words);
  for (let i = 1; i < 1000; i++) {
    const dir = path.join(pageDir, i === 1 ? base : `${base}-${i}`);
    try {
      fs.mkdirSync(dir); // exclusive: two agents never get one folder
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw e;
    }
    recordOwned(root, "run", dir, { task: words.slice(0, 200), page });
    return { dir, rel: path.relative(root, dir).split(path.sep).join("/") };
  }
  throw new BoardError(`no free folder name for "${words}" in ${path.relative(root, pageDir)}`, 3);
}

/** A folder that is there, inside the work folder: `freym add --pending --dir`. The real path counts. */
export function runFolder(root: string, dir: string): { dir: string; rel: string } {
  try {
    const real = fs.realpathSync(dir);
    const rel = path.relative(fs.realpathSync(workDir(root)), real).split(path.sep).join("/");
    if (workState(root) === "ours" && rel && !hasDotSegment(rel) && fs.statSync(real).isDirectory()) return { dir: real, rel: `${WORK_DIR}/${rel}` };
  } catch {
    /* not there */
  }
  throw new BoardError(`${dir} is not a folder in ${WORK_DIR}/: give one that \`freym new "<task>"\` printed, or leave --dir out (freym makes one)`, 1);
}

// ---- git: one question at setup (storage plan §5)
//
// private: nothing of freym goes into git. freym writes its own marked lines into the repo's
//   .git/info/exclude (this clone only; never the project's .gitignore). A rule there, above freym/, keeps
//   freym/ out of searches of the whole project (ripgrep reads it) while a search inside freym/ still
//   works; a "*" inside freym/ would hide its files from that search too. Not a git
//   repo: the same lines go into the root's .ignore (search tools only).
// team: the board and its files are committed; caches stay out (.board/.gitignore, as before). The choice
//   is a line in .board/.gitignore, so it travels with the repo.
// Never offered: state in git and content out (a teammate gets nodes with no file). freym never runs
// `git rm`: it prints the line for files git tracks already.

export type GitMode = "private" | "team";
const TEAM_LINE = "# freym git: team";
const blockStart = (rel: string) => `# freym private: ${rel || "."} (\`freym init --git team\` takes these lines out)`;
const blockEnd = (rel: string) => `# freym end: ${rel || "."}`;

/** The git repo that holds `root` (its top folder and this clone's exclude file), or null: not in a repo, or no git. */
export function gitRepo(root: string): { top: string; exclude: string } | null {
  try {
    const run = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const top = run("rev-parse", "--show-toplevel");
    const exclude = path.resolve(root, run("rev-parse", "--git-path", "info/exclude"));
    return top ? { top: fs.realpathSync(top), exclude } : null;
  } catch {
    return null;
  }
}

/** A path for a gitignore line: its glob and escape characters escaped. */
const gitPattern = (p: string) => p.replace(/[\\*?[\]]/g, (c) => `\\${c}`);

/** The file that holds the private lines, and the project's place in its repo ("" = the repo's top). */
function privateTarget(root: string): { file: string; rel: string; git: boolean } {
  const repo = gitRepo(root);
  if (!repo) return { file: path.join(root, ".ignore"), rel: "", git: false };
  return { file: repo.exclude, rel: path.relative(repo.top, fs.realpathSync(root)).split(path.sep).join("/"), git: true };
}

function readText(file: string): string {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

/** The text without this project's private block. */
function withoutBlock(text: string, rel: string): string {
  const lines = text.split("\n");
  const start = lines.indexOf(blockStart(rel));
  if (start < 0) return text;
  const end = lines.indexOf(blockEnd(rel), start);
  lines.splice(start, (end < 0 ? start : end) - start + 1);
  return lines.join("\n");
}

function writeText(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

/** The mode this project's user chose (null: not asked yet; then freym keeps its behaviour from before). */
export function gitMode(root: string): GitMode | null {
  const t = privateTarget(root);
  if (readText(t.file).split("\n").includes(blockStart(t.rel))) return "private";
  return readText(path.join(boardPaths(root).dir, ".gitignore")).split("\n").includes(TEAM_LINE) ? "team" : null;
}

export type GitResult = {
  mode: GitMode;
  /** Where freym wrote its lines (private), relative to the project when inside it. */
  file?: string;
  /** Not a git repo: the private lines only keep search tools out. */
  noGit?: boolean;
  /** Files git tracks already in .board/ or freym/: the user runs this line (freym never does). */
  untrack?: string;
  /** Folders of older freym versions at the root that the choice does not cover. */
  older: string[];
};

function olderFolders(root: string): string[] {
  return ["uploads", "gen"].filter((d) => {
    try {
      return fs.statSync(path.join(root, d)).isDirectory();
    } catch {
      return false;
    }
  });
}

/** `freym git private|team`: writes only freym's own lines; never the project's .gitignore, never `git rm`. */
export function setGitMode(root: string, mode: GitMode): GitResult {
  const t = privateTarget(root);
  const boardIgnore = path.join(boardPaths(root).dir, ".gitignore");
  ensureIgnores(root);
  const board = readText(boardIgnore);
  const older = olderFolders(root);
  if (mode === "private") {
    const p = t.rel ? `/${gitPattern(t.rel)}/` : "/";
    const block = [blockStart(t.rel), `${p}.board/`, `${p}${WORK_DIR}/`, blockEnd(t.rel)].join("\n");
    const rest = withoutBlock(readText(t.file), t.rel).replace(/\n*$/, "");
    writeText(t.file, (rest ? `${rest}\n` : "") + block + "\n");
    if (board.split("\n").includes(TEAM_LINE)) writeText(boardIgnore, board.split("\n").filter((l) => l !== TEAM_LINE).join("\n"));
    let untrack: string | undefined;
    if (t.git) {
      try {
        const tracked = execFileSync("git", ["-C", root, "ls-files", "--", ".board", WORK_DIR], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
        const dirs = [".board", WORK_DIR].filter((d) => tracked.split("\n").some((f) => f === d || f.startsWith(`${d}/`)));
        if (dirs.length) untrack = `git rm -r --cached -- ${dirs.join(" ")}`;
      } catch {
        /* git went away: nothing to say */
      }
    }
    const rel = path.relative(root, t.file);
    return { mode, file: rel.startsWith("..") ? t.file : rel, ...(t.git ? {} : { noGit: true }), ...(untrack ? { untrack } : {}), older };
  }
  // team
  const before = readText(t.file);
  const after = withoutBlock(before, t.rel);
  if (after !== before) writeText(t.file, after);
  if (!board.split("\n").includes(TEAM_LINE)) writeText(boardIgnore, `${TEAM_LINE}\n${board}`);
  return { mode, older };
}

// ---- freym status: where the bytes are (storage plan §6). Read only: it makes, moves and writes nothing.

export type Usage = { bytes: number; files: number };

/** Bytes and files under a path; links are counted as links, never followed. */
export function usage(p: string): Usage {
  const u: Usage = { bytes: 0, files: 0 };
  const walk = (f: string) => {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(f);
    } catch {
      return;
    }
    if (st.isDirectory()) {
      let names: string[] = [];
      try {
        names = fs.readdirSync(f);
      } catch {
        return;
      }
      for (const n of names) walk(path.join(f, n));
    } else {
      u.bytes += st.size;
      u.files++;
    }
  };
  walk(p);
  return u;
}

/** The parts of .board/ that are state (meant for git in team mode): the rest is caches. */
const STATE = new Set(["board.json", "comments.json", "sketches", ".gitignore"]);

export type StorageStatus = {
  root: string;
  /** board.json, comments.json and the sketches' drawings. */
  state: Usage;
  /** Everything else in .board/: pictures, comment crops, undo steps, logs; by folder or file, largest first. */
  caches: Usage & { parts: { name: string; bytes: number }[] };
  work: Usage & { state: "ours" | "none" | "foreign" };
  /** Folders an older freym wrote at the root. */
  older: { name: string; bytes: number; files: number }[];
  /** Nodes whose local file is outside freym/ (and outside the older freym folders), and their files' size. */
  outside: { nodes: number; bytes: number };
  /** Nodes whose file is not on this Mac. */
  missing: string[];
  git: GitMode | null;
};

export function storageStatus(root: string, board: Board): StorageStatus {
  const dir = boardPaths(root).dir;
  const state: Usage = { bytes: 0, files: 0 };
  const caches: StorageStatus["caches"] = { bytes: 0, files: 0, parts: [] };
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    /* no .board */
  }
  for (const name of names) {
    const u = usage(path.join(dir, name));
    if (name === "sketches") {
      // Its .svg files are the drawings (state); the .png next to each is made for agents (a cache).
      const png = usage(path.join(dir, name));
      let pngBytes = 0;
      let pngFiles = 0;
      try {
        for (const f of fs.readdirSync(path.join(dir, name)))
          if (f.endsWith(".png")) {
            pngBytes += fs.lstatSync(path.join(dir, name, f)).size;
            pngFiles++;
          }
      } catch {
        /* none */
      }
      state.bytes += png.bytes - pngBytes;
      state.files += png.files - pngFiles;
      caches.bytes += pngBytes;
      caches.files += pngFiles;
      if (pngBytes) caches.parts.push({ name: "sketches/*.png", bytes: pngBytes });
    } else if (STATE.has(name)) {
      state.bytes += u.bytes;
      state.files += u.files;
    } else {
      caches.bytes += u.bytes;
      caches.files += u.files;
      caches.parts.push({ name, bytes: u.bytes });
    }
  }
  caches.parts.sort((a, b) => b.bytes - a.bytes);
  const ws = workState(root);
  const work = { ...(ws === "ours" ? usage(workDir(root)) : { bytes: 0, files: 0 }), state: ws };
  const older = olderFolders(root).map((name) => ({ name, ...usage(path.join(root, name)) }));
  const olderSet = new Set(older.map((o) => o.name));
  const seen = new Set<string>();
  const outside = { nodes: 0, bytes: 0 };
  for (const n of board.nodes) {
    if (!hasSrc(n) || n.state === "pending" || isUrl(n.src)) continue;
    const first = path.isAbsolute(n.src) ? "" : n.src.split("/")[0];
    if ((first === WORK_DIR && ws === "ours") || olderSet.has(first)) continue;
    outside.nodes++;
    const file = nodeFile(root, n)!;
    if (seen.has(file)) continue;
    seen.add(file);
    try {
      outside.bytes += fs.statSync(file).size;
    } catch {
      /* missing: counted there */
    }
  }
  return { root, state, caches, work, older, outside, missing: missingNodes(root, board), git: gitMode(root) };
}
