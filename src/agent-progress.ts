// Live agent & subagent task completeness across Claude Code (CLI + Desktop Code tab),
// Codex (CLI + Desktop App local/worktree), and Antigravity (CLI + 2.0 App + IDE).
//
// Two complementary inputs feed the same AgentRun shape:
//   1. Real-time hooks (`freym hook claude|codex|antigravity`), stored in .board/runs/agent-<hash>.json
//   2. Zero-setup passive local transcript scanning (tail-reading recent session JSONLs for this project)
// Both are merged per session, fail-open on partial/malformed files, and expire when idle.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findRoot, runsDir, writeJsonAtomic, ensureIgnores } from "./store.js";
import { alive } from "./processes.js";
import {
  cleanSteps,
  normalizeStepStatus,
  shownSteps,
  summarizeSteps,
  type AgentRun,
  AGENT_TOOL_MS,
  type AgentRuntime,
  type PlanStep,
  type SubagentRun,
} from "./progress-model.js";

export type { AgentRun, AgentRuntime, PlanStep, SubagentRun };

/** Files older than this are never scanned or shown. */
export const AGENT_STALE_MS = 15 * 60_000;
/**
 * A main session that waits for its subagents writes nothing: while a
 * subagent still writes, its transcript may be this old.
 */
const WAITING_MAIN_MS = 6 * 60 * 60_000;
/** After this much quiet time without an active tool call, a session is treated as idle rather than running. */
export const AGENT_ACTIVE_MS = 90_000;
/** A turn that ended: its row stays this long, so a next step that follows at once does not blink. */
const TURN_END_MS = 15_000;
const works = (quietMs: number, s: { tool?: boolean; ended?: boolean }) => quietMs < (s.tool ? AGENT_TOOL_MS : s.ended ? TURN_END_MS : AGENT_ACTIVE_MS);
/** Idle/done hook records stay briefly so the user sees completion, then drop from the working list. */
export const AGENT_IDLE_KEEP_MS = 2 * 60_000;
/** Hook files older than this are pruned from .board/runs/. */
const HOOK_PRUNE_MS = 30 * 60_000;
/** Max tail bytes read from any single transcript file (keeps polling fast even on huge sessions). */
const MAX_TAIL_BYTES = 256 * 1024;
/** How far back the tail goes for one full row. */
const MAX_ROW_BYTES = 4 * 1024 * 1024;
/** Max head bytes read for session metadata: a Codex session's first line alone is 20 to 29 KB (2026-12). */
const MAX_HEAD_BYTES = 256 * 1024;

const AGENT_FILE_RE = /^agent-[0-9a-f]{16}\.json$/;
const DISMISSED_FILE = "agent-dismissed.json";
const DISMISS_KEEP_MS = 60 * 60_000;
/** Commands that work on what they name: `show` only reads. */
const TARGET_RE = /\b(?:freym|board)\s+(?:hold|progress|reply|job|replace|set|add|settings)\b[^\n;|&]*?\b([ctj]_[0-9a-f]{6}|n_[0-9a-z]{4,16})\b/g;
const CMD_ADD_RE = /\b(?:freym|board)\s+(?:add|replace\s+n_[0-9a-z]{4,16})\b([^\n;|&]*)/gi;
const FILE_WORD_RE = /^[^|;&]+\.(?:html?|jsx?|tsx?|css|svg|png|jpe?g|webp|mp4|webm|mov)/i;
const PATCH_FILE_RE = /^\*\*\*\s+(?:Update|Add)\s+File:\s*(.+)$/gm;
const WRITE_TOOLS = new Set([
  "edit",
  "edit_file",
  "multiedit",
  "write",
  "write_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "create_file",
]);
const SHELL_TOOLS = new Set(["bash", "run_command", "exec_command", "shell"]);
const MAX_ACTIVE_FILES = 8;

const collapse = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
const clip = (s: string, max = 100) => {
  const c = collapse(s);
  return c.length > max ? c.slice(0, max - 1) + "…" : c;
};
const baseName = (p: unknown): string | undefined => {
  if (typeof p !== "string" || !p.trim()) return undefined;
  const cleaned = p.trim().replace(/^["']|["']$/g, "");
  return path.basename(cleaned) || undefined;
};

/** Unwraps values that Antigravity's transcript.jsonl encodes as JSON strings inside args. */
function unwrapArg(v: unknown): unknown {
  if (typeof v !== "string") return v;
  const t = v.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("[") && t.endsWith("]")) || (t.startsWith("{") && t.endsWith("}"))) {
    try {
      return JSON.parse(t);
    } catch {
      return v;
    }
  }
  return v;
}

function unwrapArgs(raw: unknown): Record<string, unknown> {
  const obj = typeof raw === "string" ? unwrapArg(raw) : raw;
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) out[k] = unwrapArg(v);
  return out;
}

/** Extracts board comment/task/job/node ids referenced in a shell command. */
function extractTargets(cmd: unknown, into: Set<string>): void {
  if (typeof cmd !== "string" || !cmd) return;
  TARGET_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TARGET_RE.exec(cmd))) into.add(m[1]);
}

const USES_FREYM_RE = /\b(?:freym|board)\s+[a-z]/;
/** What a tool call did that counts as work on a board: the files it wrote, and a command of freym with its folder. */
function noteWork(name: string, args: Record<string, unknown>, cwd: unknown, into: string[]): void {
  extractFiles(name, args, into, Infinity);
  const cmd = args.command ?? args.cmd ?? args.CommandLine;
  if (typeof cmd === "string" && USES_FREYM_RE.test(cmd)) into.push(`${typeof cwd === "string" ? `cd ${cwd} ; ` : ""}${cmd}`);
}

function pushFile(raw: unknown, into: string[], max = MAX_ACTIVE_FILES): void {
  if (typeof raw !== "string") return;
  const cleaned = raw.trim().replace(/^["']|["']$/g, "").replace(/\\/g, "/");
  if (!cleaned || cleaned.includes("\0")) return;
  const idx = into.indexOf(cleaned);
  if (idx >= 0) into.splice(idx, 1);
  into.push(cleaned);
  if (into.length > max) into.splice(0, into.length - max);
}

/** Extracts recently edited/written file paths from a tool call so the canvas can show the agent cursor on that screen. */
function extractFiles(toolName: string, args: Record<string, unknown>, into: string[], max?: number): void {
  const lower = toolName.trim().toLowerCase();
  if (!lower) return;
  if (WRITE_TOOLS.has(lower)) {
    pushFile(args.file_path ?? args.path ?? args.Path ?? args.target_file ?? args.TargetFile ?? args.filename, into, max);
    return;
  }
  if (lower === "apply_patch") {
    const raw = typeof args.input === "string" ? args.input : typeof args.patch === "string" ? args.patch : "";
    if (!raw) return;
    PATCH_FILE_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = PATCH_FILE_RE.exec(raw))) pushFile(m[1], into, max);
    return;
  }
  if (SHELL_TOOLS.has(lower)) {
    const cmd = typeof args.command === "string" ? args.command : typeof args.CommandLine === "string" ? args.CommandLine : typeof args.cmd === "string" ? args.cmd : "";
    if (!cmd) return;
    // Word by word: one regex for the whole line took seconds on a long word.
    for (const m of cmd.matchAll(CMD_ADD_RE)) {
      for (const word of m[1].split(/[\s"']+/)) {
        const file = FILE_WORD_RE.exec(word);
        if (!file) continue;
        pushFile(file[0], into, max);
        break;
      }
    }
  }
}

const SCRIPT_PATCH_RE = /\*\*\*\s+(?:Update|Add)\s+File:\s*([^\n"'`\\]+)/g;
const SCRIPT_CMD_RE = /\bcmd\s*:\s*(["'`])((?:\\[\s\S]|(?!\1)[^\\])*)\1/;
const MAX_SCRIPT = 64 * 1024;

/** The text of a JavaScript string literal (its inside). */
const unescapeJs = (s: string) =>
  s.replace(/\\(?:u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([\s\S]))/g, (_m, u?: string, x?: string, c?: string) =>
    u || x ? String.fromCharCode(parseInt((u ?? x)!, 16)) : c === "n" ? "\n" : c === "t" ? "\t" : c === "r" ? "\r" : c === "\n" ? "" : c!,
  );

/**
 * The tool calls of a Codex script. Codex runs its tools from code since 2026-12: the custom tool `exec` gets
 * JavaScript (`await tools.exec_command({cmd:"npm test"})`), not JSON.
 */
function scriptCalls(script: string): { name: string; args: Record<string, unknown> }[] {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const parts = script.slice(0, MAX_SCRIPT).split(/\btools\.(?=[A-Za-z_])/);
  for (const part of parts.slice(1)) {
    const name = /^\w+/.exec(part)![0];
    if (name === "apply_patch") {
      const files = [...script.matchAll(SCRIPT_PATCH_RE)].map((m) => m[1].trim());
      calls.push({ name, args: { path: files[0], input: files.map((f) => `*** Update File: ${f}`).join("\n") } });
      continue;
    }
    const cmd = name === "exec_command" ? SCRIPT_CMD_RE.exec(part) : null;
    calls.push({ name, args: cmd ? { cmd: unescapeJs(cmd[2]) } : {} });
  }
  return calls.length ? calls : [{ name: "exec_command", args: {} }];
}

/**
 * The words of the first simple command of a shell line that does more than set variables. A word that holds a quote,
 * an expansion or a redirect is `plain: false`: it can hold a value, so nobody is shown it.
 */
function firstCommand(cmd: string): { text: string; plain: boolean }[] {
  const s = cmd.slice(0, 4000);
  let words: { text: string; plain: boolean }[] = [];
  let word = "";
  let plain = true;
  let open = false; // a word has begun (it can be empty: "")
  let quote = "";
  let depth = 0; // $( … )
  const endWord = () => {
    if (open) words.push({ text: word, plain });
    word = "";
    plain = true;
    open = false;
  };
  /** The command without its leading NAME=value words, or null when that is all it does. */
  const command = () => {
    let i = 0;
    while (i < words.length && (/^[A-Za-z_]\w*\+?=/.test(words[i].text) || (words[i].plain && words[i].text === "env"))) i++;
    const rest = words.slice(i);
    return rest.length && !(rest[0].plain && /^(?:export|set|unset|declare|local|readonly|typeset|source|\.)$/.test(rest[0].text)) ? rest : null;
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "\\" && quote !== "'") {
      if (s[i + 1] !== "\n") {
        word += s[i + 1] ?? "";
        plain = false;
        open = true;
      }
      i++;
    } else if (quote) {
      if (c === quote) quote = "";
      else word += c;
    } else if (c === '"' || c === "'" || c === "`") {
      quote = c;
      plain = false;
      open = true;
    } else if (c === "(" || c === ")") {
      depth = Math.max(0, depth + (c === "(" ? 1 : -1));
      plain = false;
      open = true;
    } else if (depth) {
      word += c;
    } else if (/[;|&\n]/.test(c)) {
      endWord();
      const done = command();
      if (done) return done;
      words = [];
    } else if (/\s/.test(c)) {
      endWord();
    } else if (c === "#" && !open) {
      while (i + 1 < s.length && s[i + 1] !== "\n") i++; // a comment
    } else {
      if (/[$<>*?{}[\]!]/.test(c)) plain = false;
      word += c;
      open = true;
    }
  }
  endWord();
  return quote || depth ? [] : (command() ?? []); // cut inside a quote: no word is sure
}

/** A word that can be shown: a file's name, an address's host, or a sub-command (letters only), never a key or a password. */
function safeWord(w: { text: string; plain: boolean } | undefined): string {
  if (!w?.plain || w.text.startsWith("-") || w.text.includes("=")) return "";
  if (w.text.includes("://")) {
    try {
      return new URL(w.text).hostname;
    } catch {
      return "";
    }
  }
  const name = baseName(w.text) ?? "";
  if (/^(?:sk|pk|rk)[-_]/i.test(name)) return "";
  return /^[a-z][a-z_:-]{0,23}$/i.test(name) || /^[\w+-][\w.+-]{0,39}\.[a-z][a-z0-9]{0,4}$/i.test(name) ? name : "";
}

function commandLabel(cmd: string): string {
  const words = firstCommand(cmd);
  const program = words[0]?.plain ? (baseName(words[0].text) ?? "") : "";
  if (!/^[\w.+-]{1,32}$/.test(program)) return "Running command";
  const line = words.map((w) => w.text).join(" "); // to compare only
  if (/^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b|^pytest\b|^cargo\s+test\b/.test(line)) return "Running tests";
  if (/^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?build\b|^tsc\b|^vite\s+build\b/.test(line)) return "Building project";
  const word = /^(?:echo|printf|login)$/.test(program) ? "" : safeWord(words[1]);
  return `Running ${program}${word ? ` ${word}` : ""}`;
}

/** The first line of a prompt that a person wrote; undefined for what the app itself puts into a user row. */
function promptTitle(text: unknown): string | undefined {
  if (typeof text !== "string") return undefined;
  const asked = /^## My request[^\n]*\n([\s\S]*)$/m.exec(text); // Codex Desktop: the files and the open page come first
  const own = (asked ? asked[1] : text).trimStart();
  if (/^(?:<|\[Request interrupted|# AGENTS\.md instructions)/.test(own)) return undefined;
  const first = own.split(/\r?\n/, 1)[0];
  return first ? clip(first, 100) : undefined;
}

/** Short, user-readable action label for a tool call. */
export function describeTool(name: string, rawArgs: unknown): string | undefined {
  const tool = name.trim();
  if (!tool) return undefined;
  const lower = tool.toLowerCase();
  const args = unwrapArgs(rawArgs);
  if (lower === "update_steps" || lower === "update_plan" || lower === "todowrite" || lower === "mcp__ccd_turn__update_plan") return undefined;
  if (lower === "taskcreate" || lower === "taskupdate" || lower === "tasklist" || lower === "taskget") return undefined;

  // Explicit tool summary (Antigravity run_command provides this!)
  if (typeof args.toolSummary === "string" && args.toolSummary.trim()) return clip(args.toolSummary, 64);

  const file = baseName(args.file_path ?? args.path ?? args.Path ?? args.target_file ?? args.filename);
  if (lower === "read" || lower === "read_file" || lower === "view_file") return file ? `Reading ${file}` : "Reading files";
  if (lower === "edit" || lower === "edit_file" || lower === "multiedit" || lower === "apply_patch") return file ? `Editing ${file}` : "Editing code";
  if (lower === "write" || lower === "write_file" || lower === "write_to_file") return file ? `Writing ${file}` : "Writing file";
  if (lower === "grep" || lower === "glob" || lower === "find_by_name" || lower === "grep_search") return "Searching codebase";
  if (lower === "search_web" || lower === "websearch" || lower === "webfetch") return "Searching web";
  if (lower === "bash" || lower === "run_command" || lower === "exec_command" || lower === "shell") {
    const cmd = typeof args.command === "string" ? args.command : typeof args.CommandLine === "string" ? args.CommandLine : typeof args.cmd === "string" ? args.cmd : "";
    return commandLabel(cmd);
  }
  if (lower === "agent" || lower === "task" || lower === "invoke_subagent" || lower === "spawn_agent") {
    const role = typeof args.Role === "string" ? args.Role : typeof args.description === "string" ? args.description : typeof args.subagent_type === "string" ? args.subagent_type : "";
    return role ? `Subagent · ${clip(role, 48)}` : "Running subagent";
  }
  if (lower.startsWith("mcp__")) {
    const parts = tool.split("__").slice(1);
    return `MCP · ${clip(parts.join(" "), 48)}`;
  }
  return clip(tool.replace(/_/g, " "), 48);
}

/** Friendly runtime display name. */
export function runtimeLabel(runtime: AgentRuntime, surface?: "cli" | "desktop" | "ide"): string {
  if (runtime === "claude") return surface === "desktop" ? "Claude Desktop" : "Claude Code";
  if (runtime === "codex") return surface === "desktop" ? "Codex App" : "Codex";
  if (surface === "ide") return "Antigravity IDE";
  if (surface === "desktop") return "Antigravity App";
  return "Antigravity";
}

function hookKey(runtime: AgentRuntime, sessionId: string): string {
  return crypto.createHash("sha1").update(`${runtime}\0${sessionId}`).digest("hex").slice(0, 16);
}

function hookFile(root: string, runtime: AgentRuntime, sessionId: string): string {
  return path.join(runsDir(root), `agent-${hookKey(runtime, sessionId)}.json`);
}

/** Bounded stat-stamped caches so polling unchanged transcripts skips open/read/JSON.parse. */
const MAX_CACHE = 400;
type Cached<T> = { stamp: string; value: T };

function fileStamp(st: fs.Stats): string {
  return `${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
}

/** The same file, however much was added to it: for facts of its first lines, which never change. */
function fileId(st: fs.Stats): string {
  return `${st.ino}:${st.birthtimeMs}`;
}

function pathStamp(p: string): string {
  try {
    return fileStamp(fs.statSync(p));
  } catch {
    return "-";
  }
}

function cacheGet<T>(map: Map<string, Cached<T>>, key: string, stamp: string): T | undefined {
  const hit = map.get(key);
  return hit && hit.stamp === stamp ? hit.value : undefined;
}

function cacheSet<T, V extends T>(map: Map<string, Cached<T>>, key: string, stamp: string, value: V): V {
  if (map.size >= MAX_CACHE && !map.has(key)) map.delete(map.keys().next().value as string);
  map.set(key, { stamp, value });
  return value;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function mentionsProject(text: string, rootReal: string, homeDir: string): boolean {
  if (!text) return false;
  const targets = [rootReal];
  const homeReal = realOrAbs(homeDir);
  if (rootReal.startsWith(homeReal + path.sep)) {
    targets.push("~/" + rootReal.slice(homeReal.length + 1).replace(/\\/g, "/"));
  }
  for (const t of targets) {
    if (!text.includes(t)) continue;
    const re = new RegExp(`(?:^|[\\s"'\\x60=:(])${escapeRe(t)}(?:$|[\\s"'\\x60/;,&|)])`);
    if (re.test(text)) return true;
  }
  return false;
}

const claudeCwdCache = new Map<string, Cached<string | null>>();
const claudeTasksCache = new Map<string, Cached<PlanStep[] | null>>();
type ClaudeBody = {
  sessionId: string;
  surface: "cli" | "desktop";
  title?: string;
  /** The time of the last prompt the scan saw. */
  promptAt?: string;
  startedAt: string;
  lastAt: string;
  steps?: PlanStep[];
  current?: string;
  lastWasToolUse: boolean;
  /** Its last word was the end of a turn. */
  ended: boolean;
  /** See noteWork. */
  workText: string;
  targets: string[];
  files: string[];
  mentionsText: string;
  /** Where the session was at the first row of the tail. */
  cwd?: string;
};
const claudeBodyCache = new Map<string, Cached<ClaudeBody | null>>();
type ClaudeSubBody = {
  id: string;
  name: string;
  current?: string;
  sum?: { done: number; total: number; pct: number };
  toolPending: boolean;
  ended: boolean;
  workText: string;
  targets: string[];
  files: string[];
};
const claudeSubCache = new Map<string, Cached<ClaudeSubBody>>();
type CodexMeta = {
  cwd?: string;
  threadId: string;
  parentId?: string;
  nickname?: string;
  surface: "cli" | "desktop";
  startedAt: string;
};
const codexMetaCache = new Map<string, Cached<CodexMeta>>();
const codexFirstPromptCache = new Map<string, Cached<string | null>>();
type CodexBody = {
  title?: string;
  promptAt?: string;
  steps?: PlanStep[];
  current?: string;
  lastAt: string;
  lastWasCall: boolean;
  ended: boolean;
  workText: string;
  targets: string[];
  files: string[];
  mentionsText: string;
};
const codexBodyCache = new Map<string, Cached<CodexBody>>();
type AntigravityBody = {
  cid: string;
  title?: string;
  promptAt?: string;
  startedAt: string;
  at: string;
  steps?: PlanStep[];
  current?: string;
  lastType: string;
  lastHadTools: boolean;
  lastStatus: string;
  childIds: { id: string; role: string }[];
  targets: string[];
  files: string[];
  mentionsText: string;
};
const agFileCache = new Map<string, Cached<AntigravityBody | null>>();

function readJsonSafe<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

/**
 * Reads up to `maxBytes` from the end of a file (aligned to the next full line if truncated). When one row is longer
 * than that (a screenshot in a tool result), it reads further back until it has a full row, up to 4 MB.
 */
function readTailLines(file: string, maxBytes = MAX_TAIL_BYTES): string[] {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    if (size <= 0) return [];
    for (let want = maxBytes; ; want *= 2) {
      const start = Math.max(0, size - want);
      const len = size - start;
      const buf = Buffer.allocUnsafe(len);
      fs.readSync(fd, buf, 0, len, start);
      let text = buf.toString("utf8");
      if (start > 0) {
        const nl = text.indexOf("\n");
        text = nl >= 0 ? text.slice(nl + 1) : "";
      }
      const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
      if (lines.length || start === 0 || want * 2 > MAX_ROW_BYTES) return lines;
    }
  } catch {
    return [];
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/** One JSONL row, or null for a line that is not a JSON object. */
function parseRow(line: string): Record<string, unknown> | null {
  try {
    const row = JSON.parse(line) as unknown;
    return row && typeof row === "object" ? (row as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The start of a file. Not cached: callers keep the fact they looked for, not up to 256 KB of text. */
function readHeadText(file: string, maxBytes = MAX_HEAD_BYTES): string {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, maxBytes);
    if (len <= 0) return "";
    const buf = Buffer.allocUnsafe(len);
    fs.readSync(fd, buf, 0, len, 0);
    return buf.toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function realOrAbs(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function belongsHere(rootReal: string, homeDir: string, cwd: string | undefined, mentionsText: string, workText: string): boolean {
  if (cwd) {
    const abs = realOrAbs(cwd);
    const nearest = abs === rootReal ? rootReal : findRoot(abs);
    const board = nearest && realOrAbs(nearest);
    if (board === rootReal) return true;
    mentionsText = workText;
    // A project with its own board inside this one: the paths of its own work also start with this folder.
    if (board && board.startsWith(rootReal + path.sep)) {
      const nested = path.basename(rootReal) + board.slice(rootReal.length);
      mentionsText = mentionsText.replace(new RegExp(`${escapeRe(nested)}(?![\\w.-])`, "g"), "");
    }
  }
  return mentionsProject(mentionsText, rootReal, homeDir);
}

/** The folder whose sessions this board shows: its own. A prototype on a copy of a board names the real one. */
const sessionFolder = (root: string) => realOrAbs(process.env.FREYM_AGENT_ROOT || root);

const belongsCache = new Map<string, { at: number; yes: boolean }>();
/** Whether a Claude session started in this project (the agent panel, src/agent-stream.ts). */
export function sessionBelongs(root: string, file: string, homeDir: string): boolean {
  const key = `${root}\n${file}`;
  const hit = belongsCache.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.yes;
  const cwd = claudeCwd(file);
  const yes = Boolean(cwd) && belongsHere(sessionFolder(root), homeDir, cwd, "", "");
  belongsCache.set(key, { at: Date.now(), yes });
  return yes;
}

/** A finished list belongs to the work before the next prompt. */
const allDone = (steps: PlanStep[] | undefined) => Boolean(steps?.length && steps.every((s) => s.status === "done" || s.status === "skipped"));

/** The newest of some ISO times. */
const newestAt = (...times: string[]): string => times.reduce((a, b) => ((Date.parse(b) || 0) > (Date.parse(a) || 0) ? b : a));

/**
 * Derives pct/done/total from steps first, falling back to subagent fan-out when >= 2 subagents exist. A saved count
 * is the count of an earlier event, so it is never kept.
 */
function finalizeMetrics(run: AgentRun): AgentRun {
  const out = { ...run };
  delete out.done;
  delete out.total;
  delete out.pct;
  if (out.steps?.length) {
    const sum = summarizeSteps(out.steps);
    out.done = sum.done;
    out.total = sum.total;
    out.pct = sum.pct;
    if (!out.current && sum.current) out.current = sum.current;
  } else if (out.subagents && out.subagents.length >= 2) {
    const done = out.subagents.filter((s) => s.status === "done").length;
    const total = out.subagents.length;
    out.done = done;
    out.total = total;
    out.pct = Math.round((done / total) * 100);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1. Real-time Hook Ingestion (`freym hook claude|codex|antigravity`)
// ---------------------------------------------------------------------------

/** The task folder's list, but not one that was finished before the last prompt (it is the work before that). */
function claudeTasksSince(homeDir: string, sessionId: string, promptAt: string | undefined): PlanStep[] | undefined {
  const steps = readClaudeTasksDir(homeDir, sessionId);
  if (!steps || !promptAt || !allDone(steps)) return steps;
  const dir = path.join(homeDir, ".claude", "tasks", sessionId);
  try {
    const times = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => fs.statSync(path.join(dir, f)).mtimeMs);
    return Math.max(...times) < Date.parse(promptAt) ? undefined : steps;
  } catch {
    return steps;
  }
}

/** Reads a Claude persistent task folder (~/.claude/tasks/<session_id>/*.json) if present. */
function readClaudeTasksDir(homeDir: string, sessionId: string): PlanStep[] | undefined {
  if (!sessionId || /[/\\.]/.test(sessionId)) return undefined;
  const dir = path.join(homeDir, ".claude", "tasks", sessionId);
  let names: string[];
  let dirStamp: string;
  try {
    dirStamp = fileStamp(fs.statSync(dir));
    names = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  } catch {
    return undefined;
  }
  const stamp = `${dirStamp}|${names.map((n) => `${n}=${pathStamp(path.join(dir, n))}`).join("|")}`;
  const cached = cacheGet(claudeTasksCache, dir, stamp);
  if (cached !== undefined) return cached ?? undefined;
  const tasks: { id: string; title: string; status: PlanStep["status"] }[] = [];
  for (const name of names) {
    const rec = readJsonSafe<Record<string, unknown>>(path.join(dir, name));
    if (!rec) continue;
    const status = normalizeStepStatus(rec.status);
    if (status === "skipped" && rec.status === "deleted") continue;
    const rawTitle = rec.subject ?? rec.title ?? rec.activeForm ?? rec.description;
    if (typeof rawTitle !== "string" || !rawTitle.trim()) continue;
    tasks.push({ id: String(rec.id ?? name), title: clip(rawTitle, 120), status });
  }
  if (!tasks.length) {
    cacheSet(claudeTasksCache, dir, stamp, null);
    return undefined;
  }
  tasks.sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
  return cacheSet(
    claudeTasksCache,
    dir,
    stamp,
    tasks.map(({ title, status }) => ({ title, status })),
  );
}

function upsertStep(steps: PlanStep[], subject: string, status: PlanStep["status"]): PlanStep[] {
  const title = clip(subject, 120);
  if (!title) return steps;
  const idx = steps.findIndex((s) => s.title === title);
  if (idx >= 0) {
    const next = [...steps];
    next[idx] = { title, status };
    return next;
  }
  return [...steps, { title, status }];
}

const RECORD_LOCK_STALE_MS = 2_000;
const RECORD_LOCK_WAIT_MS = 3_000; // an agent gives its hook 5 s

/**
 * One writer at a time for a session's record. Tools and subagents that end together start their hooks together, and
 * the second write dropped the first one's change. It never fails: after
 * the wait the event is written without the lock.
 */
function withRecordLock<T>(record: string, fn: () => T): T {
  const lock = record.replace(/\.json$/, ".lock");
  const until = Date.now() + RECORD_LOCK_WAIT_MS;
  let held = false;
  while (!held && Date.now() < until) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: "wx" });
      held = true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") break;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > RECORD_LOCK_STALE_MS) fs.rmSync(lock, { force: true }); // a killed hook
      } catch {
        continue; // it went away
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 + Math.random() * 15);
    }
  }
  try {
    return fn();
  } finally {
    if (held) fs.rmSync(lock, { force: true });
  }
}

/** A subagent that was killed sends no SubagentStop: without a word for this long it has ended. */
const atWork = (s: SubagentRun, now: number) => s.status === "running" && now - Date.parse(s.at) <= AGENT_STALE_MS;

/**
 * Ingests one lifecycle hook JSON payload from Claude Code, Codex, or Antigravity
 * and atomically updates `.board/runs/agent-<hash>.json`.
 */
export function ingestHookEvent(
  root: string,
  runtime: AgentRuntime,
  rawPayload: unknown,
  opts: { now?: number; homeDir?: string; pid?: number } = {},
): AgentRun | null {
  if (!rawPayload || typeof rawPayload !== "object") return null;
  const p = rawPayload as Record<string, unknown>;
  // Extract session ID (camelCase for Antigravity, snake_case for Claude/Codex).
  const sessionId = String(
    p.session_id ?? p.conversationId ?? p.thread_id ?? p.sessionId ?? "",
  ).trim();
  if (!sessionId) return null;
  ensureIgnores(root);
  fs.mkdirSync(runsDir(root), { recursive: true });
  return withRecordLock(hookFile(root, runtime, sessionId), () => applyHookEvent(root, runtime, p, sessionId, opts));
}

function applyHookEvent(
  root: string,
  runtime: AgentRuntime,
  p: Record<string, unknown>,
  sessionId: string,
  opts: { now?: number; homeDir?: string; pid?: number },
): AgentRun {
  const now = opts.now ?? Date.now();
  const at = new Date(now).toISOString();
  const homeDir = opts.homeDir ?? os.homedir();

  // Detect surface (CLI vs Desktop vs IDE) from transcript path or client hints.
  const transcriptPath = typeof p.transcript_path === "string" ? p.transcript_path : typeof p.transcriptPath === "string" ? p.transcriptPath : "";
  let surface: AgentRun["surface"] = "cli";
  if (runtime === "antigravity") {
    if (transcriptPath.includes("antigravity-ide")) surface = "ide";
    else if (transcriptPath.includes("antigravity/") && !transcriptPath.includes("antigravity-cli")) surface = "desktop";
  } else if (runtime === "claude") {
    if (String(p.tool_name ?? "").startsWith("mcp__ccd_")) surface = "desktop";
  }

  const file = hookFile(root, runtime, sessionId);
  const existing = readJsonSafe<AgentRun>(file);
  const run: AgentRun = existing
    ? { ...existing, at, source: "hook" }
    : {
        id: `${runtime}:${sessionId}`,
        runtime,
        surface,
        name: runtimeLabel(runtime, surface),
        status: "running",
        startedAt: at,
        at,
        source: "hook",
      };
  if (surface !== "cli") {
    run.surface = surface;
    run.name = runtimeLabel(runtime, surface);
  }
  if (typeof opts.pid === "number" && Number.isInteger(opts.pid) && opts.pid > 1) {
    run.pid = opts.pid;
  }

  const event = String(p.hook_event_name ?? p.hookEventName ?? "").trim();
  const targets = new Set<string>(run.targets ?? []);
  const files: string[] = [...(run.files ?? [])];
  let subagents = [...(run.subagents ?? [])];

  const upsertSub = (id: string, patch: Partial<SubagentRun> & { name?: string }) => {
    const idx = subagents.findIndex((s) => s.id === id);
    if (idx >= 0) {
      subagents[idx] = { ...subagents[idx], ...patch, at };
    } else {
      subagents.push({
        id,
        name: clip(patch.name || id, 40),
        status: patch.status ?? "running",
        ...(patch.current ? { current: patch.current } : {}),
        ...(patch.done !== undefined ? { done: patch.done } : {}),
        ...(patch.total !== undefined ? { total: patch.total } : {}),
        ...(patch.pct !== undefined ? { pct: patch.pct } : {}),
        at,
      });
    }
  };

  const nextSubId = () => {
    let n = subagents.length + 1;
    while (subagents.some((s) => s.id === `sub-${n}`)) n++;
    return `sub-${n}`;
  };

  // Capture user prompt title when available.
  const promptText = typeof p.prompt === "string" ? p.prompt : typeof p.lastUserInput === "string" ? p.lastUserInput : undefined;
  const asked = promptTitle(promptText);
  // A new prompt is new work: what the session touched for the last one, its finished list and its ended subagents go
  //. Antigravity sends no prompt event; the prompt comes with each event. A notice (`<task-…>`) is no prompt.
  if (event === "UserPromptSubmit" ? promptText === undefined || asked : runtime === "antigravity" && asked && run.title && asked !== run.title) {
    subagents = subagents.filter((s) => atWork(s, now));
    targets.clear();
    files.length = 0;
    for (const s of subagents) {
      for (const t of s.targets ?? []) targets.add(t);
      for (const f of s.files ?? []) pushFile(f, files);
    }
    if (allDone(run.steps)) delete run.steps;
    delete run.current;
    run.startedAt = at;
  }
  if (asked) run.title = asked;

  delete run.tool; // each event ends the wait for the call before it; the start of a call sets it again
  // Tool info: Claude/Codex use top-level tool_name / tool_input; Antigravity uses toolCall.{name,args}.
  const tc = p.toolCall && typeof p.toolCall === "object" ? (p.toolCall as Record<string, unknown>) : null;
  const toolName = String(p.tool_name ?? tc?.name ?? "").trim();
  const toolArgs = unwrapArgs(p.tool_input ?? tc?.args);
  const agentId = typeof p.agent_id === "string" && p.agent_id.trim() ? p.agent_id.trim() : undefined;
  const agentType = typeof p.agent_type === "string" && p.agent_type.trim() ? p.agent_type.trim() : undefined;

  if (event === "SessionStart" || event === "UserPromptSubmit" || event === "PreInvocation") {
    run.status = "running";
  } else if (event === "Stop" || event === "SessionEnd") {
    const fullyIdle = p.fullyIdle !== false;
    if (fullyIdle) {
      run.status = allDone(run.steps) ? "done" : "idle";
      delete run.current;
      // Antigravity has no event for a subagent's end; `fullyIdle` says that none works.
      if (runtime === "antigravity") for (const s of subagents) if (s.status === "running") upsertSub(s.id, { status: "done", current: undefined });
    }
  } else if (event === "SubagentStart") {
    run.status = "running";
    const sid = agentId ?? String(p.subagent_id ?? nextSubId());
    const sname = agentType ?? String(p.name ?? p.role ?? "subagent");
    upsertSub(sid, { name: sname, status: "running" });
  } else if (event === "SubagentStop") {
    const sid = agentId ?? String(p.subagent_id ?? "");
    if (sid) {
      upsertSub(sid, { name: agentType ?? sid, status: "done", current: undefined });
    }
    // Check subagent transcript if given to harvest any freym target ids.
    if (typeof p.agent_transcript_path === "string" && p.agent_transcript_path) {
      const tail = readTailLines(p.agent_transcript_path, 32 * 1024).join("\n");
      extractTargets(tail, targets);
    }
  } else if (event === "TaskCreated" || event === "TaskCompleted") {
    run.status = "running";
    const fromDisk = runtime === "claude" ? readClaudeTasksDir(homeDir, sessionId) : undefined;
    if (fromDisk) {
      run.steps = fromDisk;
    } else {
      const subject = String(p.task_subject ?? p.subject ?? p.title ?? "");
      if (subject) {
        run.steps = upsertStep(run.steps ?? [], subject, event === "TaskCompleted" ? "done" : "pending");
      }
    }
  } else if (event === "PreToolUse" || event === "PostToolUse" || event === "PostInvocation") {
    run.status = "running";
    if (event === "PreToolUse") run.tool = true;
    const lower = toolName.toLowerCase();
    extractTargets(toolArgs.command ?? toolArgs.CommandLine ?? toolArgs.cmd, targets);
    extractFiles(toolName, toolArgs, files);

    // Checklist / plan updates across all 3 ecosystems (CLI + Desktop).
    if (lower === "update_steps") {
      const steps = cleanSteps(toolArgs.steps);
      if (steps) run.steps = steps;
    } else if (lower === "update_plan") {
      const steps = cleanSteps(toolArgs.plan ?? toolArgs.steps);
      if (steps) run.steps = steps;
    } else if (lower === "todowrite") {
      const steps = cleanSteps(toolArgs.todos ?? toolArgs.steps);
      if (steps) run.steps = steps;
    } else if (lower === "mcp__ccd_turn__update_plan") {
      const steps = cleanSteps(toolArgs.steps ?? toolArgs.plan ?? toolArgs.items ?? toolArgs.tasks);
      if (steps) run.steps = steps;
    } else if (lower === "taskcreate" || lower === "taskupdate") {
      const fromDisk = runtime === "claude" ? readClaudeTasksDir(homeDir, sessionId) : undefined;
      if (fromDisk) {
        run.steps = fromDisk;
      } else if (lower === "taskcreate") {
        const subj = String(toolArgs.subject ?? toolArgs.title ?? "");
        if (subj) run.steps = upsertStep(run.steps ?? [], subj, "pending");
      } else if (lower === "taskupdate") {
        const subj = String(toolArgs.subject ?? toolArgs.taskId ?? "");
        const st = normalizeStepStatus(toolArgs.status);
        if (subj && run.steps?.length) {
          const numIdx = /^\d+$/.test(subj) ? Number(subj) - 1 : -1;
          if (numIdx >= 0 && numIdx < run.steps.length) {
            const next = [...run.steps];
            next[numIdx] = { ...next[numIdx], status: st };
            run.steps = next;
          } else {
            run.steps = upsertStep(run.steps, subj, st);
          }
        }
      }
    } else if (lower === "invoke_subagent" && event === "PreToolUse") {
      // Antigravity only, one row for a call. The call returns
      // at once and the subagent works on, so the row ends with the session's idle Stop. Codex sends SubagentStart.
      const role = String(toolArgs.Role ?? toolArgs.description ?? toolArgs.TypeName ?? "subagent");
      upsertSub(String(tc?.id ?? nextSubId()), { name: role, status: "running" });
    }

    const label = describeTool(toolName, toolArgs);
    if (agentId) {
      const prevSub = subagents.find((s) => s.id === agentId);
      const subTargets = new Set<string>(prevSub?.targets ?? []);
      const subFiles = [...(prevSub?.files ?? [])];
      extractTargets(toolArgs.command ?? toolArgs.CommandLine ?? toolArgs.cmd, subTargets);
      extractFiles(toolName, toolArgs, subFiles);
      upsertSub(agentId, {
        name: agentType ?? agentId,
        status: "running",
        ...(label ? { current: label } : {}),
        ...(subTargets.size ? { targets: [...subTargets] } : {}),
        ...(subFiles.length ? { files: subFiles } : {}),
      });
    } else if (label) {
      run.current = label;
    }
  }

  delete run.subagents;
  delete run.targets;
  delete run.files;
  if (subagents.length) run.subagents = subagents.slice(-12);
  if (targets.size) run.targets = [...targets];
  if (files.length) run.files = files;

  const finalRun = finalizeMetrics(run);
  writeJsonAtomic(file, finalRun);
  return finalRun;
}

// ---------------------------------------------------------------------------
// 2. Zero-setup Passive Local Transcript Scanners
// ---------------------------------------------------------------------------

/** Claude names a project's folder under `~/.claude/projects/` by its path, each `/` as `-`. */
function encodeClaudeDir(absPath: string): string {
  return absPath.replace(/[^a-zA-Z0-9-]/g, "-");
}

/** What a person wrote in a Claude `user` row; undefined for a tool result, a loaded skill, a summary or a notice. */
function claudePrompt(row: Record<string, unknown>, content: unknown): string | undefined {
  if (row.isMeta || row.isCompactSummary || row.sourceToolUseID) return undefined;
  if (typeof content === "string") return promptTitle(content);
  if (!Array.isArray(content)) return undefined;
  for (const block of content) {
    const b = block && typeof block === "object" ? (block as Record<string, unknown>) : null;
    const title = b?.type === "text" ? promptTitle(b.text) : undefined;
    if (title) return title;
  }
  return undefined;
}

const MAX_SUBAGENTS = 12;

/** The files of <proj>/<sid>/subagents/ that were written lately: the newest ones, in the order of their names. */
function freshSubagentFiles(file: string, now: number): { name: string; file: string; stat: fs.Stats }[] {
  const dir = path.join(path.dirname(file), path.basename(file, ".jsonl"), "subagents");
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((f) => /^agent-.*\.jsonl$/.test(f));
  } catch {
    return []; // no subagents
  }
  const fresh: { name: string; file: string; stat: fs.Stats }[] = [];
  for (const name of names) {
    try {
      const stat = fs.statSync(path.join(dir, name));
      if (now - stat.mtimeMs <= AGENT_STALE_MS) fresh.push({ name, file: path.join(dir, name), stat });
    } catch {
      /* it went away */
    }
  }
  if (fresh.length <= MAX_SUBAGENTS) return fresh;
  // The ids are random, so the last names are not the newest agents.
  return fresh
    .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs)
    .slice(0, MAX_SUBAGENTS)
    .sort((a, b) => (a.name < b.name ? -1 : 1));
}

function parseClaudeJsonl(file: string, homeDir: string, now: number): {
  sessionId: string;
  surface: "cli" | "desktop";
  title?: string;
  startedAt: string;
  at: string;
  running: boolean;
  /** A tool call of it, or of its subagent, has not ended. */
  tool: boolean;
  workText: string;
  steps?: PlanStep[];
  current?: string;
  subagents: SubagentRun[];
  targets: string[];
  files: string[];
  mentionsText: string;
  cwd?: string;
} | null {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return null;
  }
  const mtime = stat.mtimeMs;
  if (now - mtime > WAITING_MAIN_MS) return null;
  const subFiles = freshSubagentFiles(file, now);
  if (now - mtime > AGENT_STALE_MS && !subFiles.length) return null;

  const stamp = fileStamp(stat);
  let body = cacheGet(claudeBodyCache, file, stamp);
  if (body === undefined) {
    const lines = readTailLines(file);
    if (!stat.size) return cacheSet(claudeBodyCache, file, stamp, null);

    const sessionId = path.basename(file, ".jsonl");
    let surface: "cli" | "desktop" = "cli";
    let title: string | undefined;
    let sessionTitle: string | undefined; // what Claude Code itself notes: its rows are in the tail of a long session too
    let lastPrompt: string | undefined;
    // The prompt can be older than the tail: then the time of the last scan stays, or the file's own start.
    let promptAt = claudeBodyCache.get(file)?.value?.promptAt;
    let cwd: string | undefined;
    let lastAt = new Date(mtime).toISOString();
    let steps: PlanStep[] | undefined;
    let current: string | undefined;
    let lastWasToolUse = false;
    let ended = false;
    const work: string[] = [];
    const bodyTargets = new Set<string>();
    const bodyFiles: string[] = [];
    const pathHints: string[] = [];
    const taskMap = new Map<string, PlanStep>();
    let taskSeq = 0;

    for (const line of lines) {
      const row = parseRow(line);
      if (!row) continue;
      if (typeof row.timestamp === "string") lastAt = row.timestamp;
      if (!cwd && typeof row.cwd === "string") cwd = row.cwd;
      const type = row.type;
      if (type === "last-prompt") lastPrompt = promptTitle(row.lastPrompt) ?? lastPrompt;
      if (type === "ai-title") sessionTitle = promptTitle(row.aiTitle) ?? sessionTitle;
      const msg = row.message && typeof row.message === "object" ? (row.message as Record<string, unknown>) : null;
      if (type === "user" && msg) {
        const content = msg.content;
        const isResult = (x: unknown) => Boolean(x && typeof x === "object" && (x as Record<string, unknown>).type === "tool_result");
        if (Array.isArray(content) && content.some(isResult)) lastWasToolUse = false;
        ended = /^\[Request interrupted by user/.test(typeof content === "string" ? content : String((content as { text?: unknown }[] | undefined)?.[0]?.text ?? ""));
        if (ended) lastWasToolUse = false;
        const asked = claudePrompt(row, content);
        if (asked) {
          title = asked;
          promptAt = lastAt;
          // New work: the cursor and the meter leave the work before it.
          bodyTargets.clear();
          bodyFiles.length = 0;
          current = undefined;
          if (allDone(steps)) {
            steps = undefined;
            taskMap.clear();
          }
        }
      }
      if (type === "assistant" && msg && Array.isArray(msg.content)) {
        let sawTool = false;
        for (const block of msg.content) {
          if (!block || typeof block !== "object") continue;
          const b = block as Record<string, unknown>;
          if (b.type !== "tool_use") continue;
          sawTool = true;
          const name = String(b.name ?? "");
          const lower = name.toLowerCase();
          const input = unwrapArgs(b.input);
          if (typeof input.command === "string") pathHints.push(input.command);
          if (typeof input.file_path === "string") pathHints.push(input.file_path);
          if (typeof input.path === "string") pathHints.push(input.path);
          extractTargets(input.command, bodyTargets);
          extractFiles(name, input, bodyFiles);
          noteWork(name, input, row.cwd ?? cwd, work);
          if (lower === "mcp__ccd_turn__update_plan") {
            surface = "desktop";
            const next = cleanSteps(input.steps ?? input.plan ?? input.items ?? input.tasks);
            if (next) steps = next;
          } else if (lower === "todowrite") {
            const next = cleanSteps(input.todos ?? input.steps);
            if (next) steps = next;
          } else if (lower === "taskcreate") {
            const subj = String(input.subject ?? input.title ?? "");
            if (subj) {
              taskSeq++;
              taskMap.set(String(taskSeq), { title: clip(subj, 120), status: "pending" });
              steps = [...taskMap.values()];
            }
          } else if (lower === "taskupdate") {
            const tid = String(input.taskId ?? "");
            const st = normalizeStepStatus(input.status);
            if (tid && taskMap.has(tid)) {
              if (input.status === "deleted") taskMap.delete(tid);
              else taskMap.set(tid, { ...taskMap.get(tid)!, status: st });
              steps = [...taskMap.values()];
            }
          }
          const label = describeTool(name, input);
          if (label) current = label;
        }
        lastWasToolUse = sawTool;
        ended = !sawTool && msg.stop_reason !== "tool_use"; // a word before the call says «tool_use» too
      }
    }
    body = cacheSet(claudeBodyCache, file, stamp, {
      sessionId,
      surface,
      title: title ?? lastPrompt ?? sessionTitle,
      promptAt,
      startedAt: promptAt ?? new Date(stat.birthtimeMs || mtime).toISOString(),
      lastAt,
      steps,
      current,
      lastWasToolUse,
      ended,
      workText: work.join("\n"),
      targets: [...bodyTargets],
      files: bodyFiles,
      mentionsText: pathHints.join("\n"),
      cwd,
    });
  }
  if (!body) return null;

  const { sessionId, surface, title, promptAt, startedAt, lastAt, current, lastWasToolUse } = body;
  const targets = new Set<string>(body.targets);
  const files: string[] = [...body.files];
  const mentionsParts: string[] = body.mentionsText ? [body.mentionsText] : [];
  const workParts: string[] = [body.workText];
  // Persistent ~/.claude/tasks/<sid>/ overrides inline TaskCreate guesses when present.
  const diskTasks = claudeTasksSince(homeDir, sessionId, promptAt);
  const steps = diskTasks?.length ? diskTasks : body.steps;

  // Inspect subagents directory: <proj>/<sid>/subagents/agent-*.jsonl
  const subagents: SubagentRun[] = [];
  let tool = lastWasToolUse;
  const subDir = path.join(path.dirname(file), sessionId, "subagents");
  try {
    for (const { name, file: subFile, stat: sstat } of subFiles) {
      const aid = name.replace(/^agent-/, "").replace(/\.jsonl$/, "");
      const metaFile = path.join(subDir, `agent-${aid}.meta.json`);
      const sStamp = `${fileStamp(sstat)}|${pathStamp(metaFile)}`;
      let sBody = cacheGet(claudeSubCache, subFile, sStamp);
      if (!sBody) {
        const meta = readJsonSafe<Record<string, unknown>>(metaFile);
        const sLines = readTailLines(subFile, 64 * 1024);
        let sCurrent: string | undefined;
        let sSteps: PlanStep[] | undefined;
        let sToolPending = false;
        let sEnded = false;
        const sWork: string[] = [];
        const sTargets = new Set<string>();
        const sFiles: string[] = [];
        for (const sl of sLines) {
          const srow = parseRow(sl);
          if (!srow) continue;
          const smsg = srow.message && typeof srow.message === "object" ? (srow.message as Record<string, unknown>) : null;
          if (srow.type === "user" && smsg && Array.isArray(smsg.content)) {
            if (smsg.content.some((x) => x && typeof x === "object" && (x as Record<string, unknown>).type === "tool_result")) sToolPending = sEnded = false;
          }
          if (srow.type === "assistant" && smsg && Array.isArray(smsg.content)) {
            let saw = false;
            for (const b of smsg.content) {
              if (!b || typeof b !== "object" || (b as Record<string, unknown>).type !== "tool_use") continue;
              saw = true;
              const tn = String((b as Record<string, unknown>).name ?? "");
              const inp = unwrapArgs((b as Record<string, unknown>).input);
              extractTargets(inp.command, sTargets);
              extractFiles(tn, inp, sFiles);
              noteWork(tn, inp, srow.cwd, sWork);
              if (tn.toLowerCase() === "todowrite") {
                const ns = cleanSteps(inp.todos);
                if (ns) sSteps = ns;
              }
              const lbl = describeTool(tn, inp);
              if (lbl) sCurrent = lbl;
            }
            sToolPending = saw;
            sEnded = !saw && smsg.stop_reason !== "tool_use";
          }
        }
        sBody = cacheSet(claudeSubCache, subFile, sStamp, {
          id: aid,
          name: clip(String(meta?.agentType ?? meta?.description ?? meta?.name ?? aid), 40),
          current: sCurrent,
          sum: sSteps?.length ? summarizeSteps(sSteps) : undefined,
          toolPending: sToolPending,
          ended: sEnded,
          workText: sWork.join("\n"),
          targets: [...sTargets],
          files: sFiles,
        });
      }
      mentionsParts.push(...sBody.files);
      workParts.push(sBody.workText);
      // One in the middle of a call when the person wrote again was often stopped with the turn: only the short limit.
      const sTool = sBody.toolPending && !(promptAt && sstat.mtimeMs < Date.parse(promptAt));
      const sRunning = works(now - sstat.mtimeMs, { tool: sTool, ended: sBody.ended });
      if (sRunning && sTool) tool = true;
      if (!sRunning && promptAt && sstat.mtimeMs < Date.parse(promptAt)) continue; // it ended in the work before
      for (const t of sBody.targets) targets.add(t);
      for (const f of sBody.files) pushFile(f, files);
      subagents.push({
        id: sBody.id,
        name: sBody.name,
        status: sRunning ? "running" : "done",
        ...(sBody.current && sRunning ? { current: sBody.current } : {}),
        ...(sBody.sum ? { done: sBody.sum.done, total: sBody.sum.total, pct: sBody.sum.pct } : {}),
        ...(sBody.targets.length ? { targets: sBody.targets } : {}),
        ...(sBody.files.length ? { files: sBody.files } : {}),
        at: new Date(sstat.mtimeMs).toISOString(),
      });
    }
  } catch {
    /* a subagent file of a shape nobody expected */
  }

  const anySubRunning = subagents.some((s) => s.status === "running");
  const running = anySubRunning || works(now - mtime, { tool: lastWasToolUse, ended: body.ended });
  const at = newestAt(lastAt, ...subagents.map((x) => x.at)); // a waiting main session is as fresh as its subagents
  return { sessionId, surface, title, startedAt, at, running, tool: running && tool, steps, current, subagents, targets: [...targets], files, mentionsText: mentionsParts.join("\n"), workText: workParts.join("\n"), cwd: body.cwd };
}

const CWD_HEAD_BYTES = 64 * 1024;
const FOLDER_LIST_MS = 60_000;
const folderCache = new Map<string, { stamp: string; at: number; files: string[] }>();

/**
 * The transcripts of a folder that were written lately. A folder's own time changes when a file is added, not when one
 * grows, so its files are looked at again
 * once a minute.
 */
function recentTranscripts(dir: string, now: number, listMs: number): string[] {
  const stamp = pathStamp(dir);
  const hit = folderCache.get(dir);
  if (hit && hit.stamp === stamp && Math.abs(now - hit.at) < listMs) return hit.files;
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => path.join(dir, f));
  } catch {
    return [];
  }
  files = files.filter((f) => {
    try {
      return now - fs.statSync(f).mtimeMs <= WAITING_MAIN_MS;
    } catch {
      return false;
    }
  });
  folderCache.set(dir, { stamp, at: now, files });
  return files;
}

/** The folder a Claude session started in. Its first row with a `cwd` can be after some rows without one (up to 16 KB, 2026-12). */
function claudeCwd(file: string): string | undefined {
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return undefined;
  }
  const hit = cacheGet(claudeCwdCache, file, fileId(st)) ?? cacheGet(claudeCwdCache, file, fileStamp(st));
  if (hit !== undefined) return hit ?? undefined;
  const m = /"cwd"\s*:\s*("(?:[^"\\]|\\.)+")/.exec(readHeadText(file, CWD_HEAD_BYTES));
  const cwd = m ? (unwrapArg(m[1]) as string) : null;
  return cacheSet(claudeCwdCache, file, cwd || st.size > CWD_HEAD_BYTES ? fileId(st) : fileStamp(st), cwd) ?? undefined;
}

function scanClaude(rootReal: string, homeDir: string, now: number): AgentRun[] {
  const projectsDir = path.join(homeDir, ".claude", "projects");
  const encoded = encodeClaudeDir(rootReal);
  let dirs: string[];
  try {
    dirs = fs.readdirSync(projectsDir, { withFileTypes: true }).filter((e) => e.isDirectory() || e.name === encoded).map((e) => e.name);
  } catch {
    return [];
  }

  const runs: AgentRun[] = [];
  for (const name of dirs) {
    for (const file of recentTranscripts(path.join(projectsDir, name), now, name === encoded ? 0 : FOLDER_LIST_MS)) {
      const parsed = parseClaudeJsonl(file, homeDir, now);
      if (!parsed) continue;
      // By the session, not by its folder: Claude names the folder of /x/my-app and of /x/my/app the same.
      const cwd = claudeCwd(file) ?? (name === encoded ? rootReal : parsed.cwd);
      if (!belongsHere(rootReal, homeDir, cwd, parsed.mentionsText, parsed.workText)) continue;
      if (!parsed.running && now - Date.parse(parsed.at) > AGENT_IDLE_KEEP_MS) continue;
      runs.push(
        finalizeMetrics({
          id: `claude:${parsed.sessionId}`,
          runtime: "claude",
          surface: parsed.surface,
          name: runtimeLabel("claude", parsed.surface),
          ...(parsed.title ? { title: parsed.title } : {}),
          status: parsed.running ? "running" : parsed.steps?.every((s) => s.status === "done" || s.status === "skipped") ? "done" : "idle",
          startedAt: parsed.startedAt,
          at: parsed.at,
          ...(parsed.current && parsed.running ? { current: parsed.current } : {}),
          ...(parsed.tool ? { tool: true } : {}),
          ...(parsed.steps?.length ? { steps: parsed.steps } : {}),
          ...(parsed.subagents.length ? { subagents: parsed.subagents } : {}),
          ...(parsed.targets.length ? { targets: parsed.targets } : {}),
          ...(parsed.files.length ? { files: parsed.files } : {}),
          source: "transcript",
        }),
      );
    }
  }
  return runs;
}

/** A Codex session's own facts: the first `session_meta` row (a forked subagent has its parent's after it). */
function codexMeta(file: string, stat: fs.Stats): CodexMeta {
  const id = fileId(stat);
  const hit = cacheGet(codexMetaCache, file, id) ?? cacheGet(codexMetaCache, file, fileStamp(stat));
  if (hit) return hit;
  const meta: CodexMeta = {
    threadId: path.basename(file, ".jsonl"),
    surface: "cli",
    startedAt: new Date(stat.birthtimeMs || stat.mtimeMs).toISOString(),
  };
  for (const line of readHeadText(file).split(/\r?\n/).slice(0, 8)) {
    const row = parseRow(line);
    if (row?.type !== "session_meta" || !row.payload || typeof row.payload !== "object") continue;
    const mp = row.payload as Record<string, unknown>;
    if (typeof mp.cwd === "string") meta.cwd = mp.cwd;
    if (typeof mp.id === "string" && mp.id) meta.threadId = mp.id;
    if (typeof mp.timestamp === "string") meta.startedAt = mp.timestamp;
    if (/^codex[ _-](?:app|desktop)$/i.test(String(mp.originator)) || mp.source === "app_server") meta.surface = "desktop";
    const src = mp.source && typeof mp.source === "object" ? (mp.source as Record<string, unknown>) : null;
    const sub = src?.subagent && typeof src.subagent === "object" ? (src.subagent as Record<string, unknown>) : null;
    const spawn = sub?.thread_spawn && typeof sub.thread_spawn === "object" ? (sub.thread_spawn as Record<string, unknown>) : null;
    const parentId = spawn?.parent_thread_id ?? mp.parent_thread_id;
    const nickname = spawn?.agent_nickname ?? mp.agent_nickname;
    if (typeof parentId === "string" && parentId) meta.parentId = parentId;
    if (typeof nickname === "string" && nickname) meta.nickname = nickname;
    return cacheSet(codexMetaCache, file, id, meta);
  }
  return cacheSet(codexMetaCache, file, fileStamp(stat), meta); // a first row that is not whole yet: read again when it grows
}

/** What a person wrote in a Codex `message` row; undefined for the app's own parts (environment, heartbeat, pictures). */
function codexPrompt(payload: Record<string, unknown> | null): string | undefined {
  if (payload?.type !== "message" || payload.role !== "user" || !Array.isArray(payload.content)) return undefined;
  for (const part of payload.content) {
    const title = promptTitle((part as Record<string, unknown> | null)?.text);
    if (title) return title;
  }
  return undefined;
}

/** The session's first prompt, for a transcript whose tail holds none. */
function codexFirstPrompt(file: string, stat: fs.Stats): string | undefined {
  const id = fileId(stat);
  const hit = cacheGet(codexFirstPromptCache, file, id);
  if (hit !== undefined) return hit ?? undefined;
  for (const line of readHeadText(file).split(/\r?\n/)) {
    const row = parseRow(line);
    const title = row?.type === "response_item" ? codexPrompt(row.payload as Record<string, unknown> | null) : undefined;
    if (title) return cacheSet(codexFirstPromptCache, file, id, title);
  }
  return cacheSet(codexFirstPromptCache, file, id, null) ?? undefined;
}

const CODEX_DAYS = 30;
const codexOlderFiles = new Map<string, { at: number; files: string[] }>();

function scanCodex(rootReal: string, homeDir: string, now: number): AgentRun[] {
  const sessionsRoot = path.join(homeDir, ".codex", "sessions");
  if (!fs.existsSync(sessionsRoot)) return [];

  // Today's and yesterday's YYYY/MM/DD folders (handles midnight boundary cleanly), and once a minute the ones before:
  // Codex goes on in the file of the day the session started.
  const dayFiles = (daysAgo: number): string[] => {
    const d = new Date(now);
    d.setDate(d.getDate() - daysAgo);
    const dayDir = path.join(sessionsRoot, String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, "0"), String(d.getDate()).padStart(2, "0"));
    try {
      return fs.readdirSync(dayDir).filter((f) => f.endsWith(".jsonl")).map((f) => path.join(dayDir, f));
    } catch {
      return []; // no sessions that day
    }
  };
  let older = codexOlderFiles.get(sessionsRoot);
  if (!older || Math.abs(now - older.at) >= FOLDER_LIST_MS) {
    const files = Array.from({ length: CODEX_DAYS - 2 }, (_, i) => dayFiles(i + 2)).flat().filter((f) => {
      try {
        return now - fs.statSync(f).mtimeMs <= WAITING_MAIN_MS;
      } catch {
        return false;
      }
    });
    older = { at: now, files };
    codexOlderFiles.set(sessionsRoot, older);
  }
  const candidateFiles = [...dayFiles(0), ...dayFiles(1), ...older.files];

  type ParsedCodex = {
    threadId: string;
    parentId?: string;
    nickname?: string;
    surface: "cli" | "desktop";
    title?: string;
    startedAt: string;
    at: string;
    promptAt?: string;
    mtime: number;
    running: boolean;
    tool: boolean;
    steps?: PlanStep[];
    current?: string;
    targets: string[];
    files: string[];
  };

  const found: { file: string; stat: fs.Stats; meta: CodexMeta }[] = [];
  for (const file of candidateFiles) {
    try {
      const stat = fs.statSync(file);
      if (now - stat.mtimeMs <= WAITING_MAIN_MS) found.push({ file, stat, meta: codexMeta(file, stat) });
    } catch {
      /* it went away */
    }
  }
  const isFresh = (stat: fs.Stats) => now - stat.mtimeMs <= AGENT_STALE_MS;
  const waitedFor = new Set(found.filter((f) => isFresh(f.stat)).map((f) => f.meta.parentId));

  const parsedList: ParsedCodex[] = [];
  for (const { file, stat, meta } of found) {
    if (!isFresh(stat) && !waitedFor.has(meta.threadId)) continue;
    const stamp = fileStamp(stat);

    let body = cacheGet(codexBodyCache, file, stamp);
    if (!body) {
      const lines = readTailLines(file);
      let title: string | undefined;
      let steps: PlanStep[] | undefined;
      let current: string | undefined;
      let lastAt = new Date(stat.mtimeMs).toISOString();
      let lastWasCall = false;
      let ended = false;
      const work: string[] = [];
      const targets = new Set<string>();
      const files: string[] = [];
      const pathHints: string[] = [];
      let promptAt: string | undefined;
      const newPrompt = (asked: string | undefined) => {
        if (!asked) return;
        title = asked;
        promptAt = lastAt;
        targets.clear();
        files.length = 0;
        current = undefined;
        if (allDone(steps)) steps = undefined;
      };

      for (const line of lines) {
        const row = parseRow(line);
        if (!row) continue;
        if (typeof row.timestamp === "string") lastAt = row.timestamp;
        const payload = row.payload && typeof row.payload === "object" ? (row.payload as Record<string, unknown>) : null;
        if (row.type === "event_msg" && payload) {
          if (payload.type === "user_message") newPrompt(promptTitle(payload.message));
          if (payload.type === "task_started") ended = false;
          if (payload.type === "task_complete" || payload.type === "turn_aborted") {
            ended = true;
            lastWasCall = false;
          }
          if (payload.type === "plan_update" || payload.type === "turn_plan_updated") {
            const next = cleanSteps(payload.plan ?? payload.steps);
            if (next) steps = next;
          }
        }
        if (row.type === "response_item" && payload) {
          if (payload.type === "function_call" || payload.type === "custom_tool_call") {
            lastWasCall = true;
            ended = false;
            const toolName = String(payload.name ?? "");
            const input = payload.arguments ?? payload.input;
            const script = toolName === "exec" && typeof input === "string" ? input : undefined;
            if (script) pathHints.push(script);
            for (const { name, args } of script ? scriptCalls(script) : [{ name: toolName, args: unwrapArgs(input) }]) {
              if (typeof args.cmd === "string") pathHints.push(args.cmd);
              if (typeof args.command === "string") pathHints.push(args.command);
              if (typeof args.path === "string") pathHints.push(args.path);
              if (typeof args.file_path === "string") pathHints.push(args.file_path);
              extractTargets(args.cmd ?? args.command, targets);
              const given = !script && name === "apply_patch" && typeof input === "string" ? { input, ...args } : args;
              extractFiles(name, given, files);
              noteWork(name, given, args.workdir ?? meta.cwd, work);
              if (name === "update_plan") {
                const next = cleanSteps(args.plan ?? args.steps);
                if (next) steps = next;
              }
              const lbl = describeTool(name, args);
              if (lbl) current = lbl;
            }
          } else if (payload.type === "function_call_output" || payload.type === "custom_tool_call_output") {
            lastWasCall = false;
          } else if (payload.type === "message" && payload.role === "assistant") {
            lastWasCall = false;
          } else {
            newPrompt(codexPrompt(payload));
          }
        }
      }
      body = cacheSet(codexBodyCache, file, stamp, { title, promptAt, steps, current, lastAt, lastWasCall, ended, workText: work.join("\n"), targets: [...targets], files, mentionsText: pathHints.join("\n") });
    }
    if (!belongsHere(rootReal, homeDir, meta.cwd, body.mentionsText, body.workText)) continue;

    const running = works(now - stat.mtimeMs, { tool: body.lastWasCall, ended: body.ended });
    parsedList.push({
      threadId: meta.threadId,
      parentId: meta.parentId,
      nickname: meta.nickname,
      surface: meta.surface,
      title: body.title ?? (stat.size > MAX_TAIL_BYTES ? codexFirstPrompt(file, stat) : undefined),
      startedAt: meta.startedAt,
      at: body.lastAt,
      promptAt: body.promptAt,
      mtime: stat.mtimeMs,
      running,
      tool: running && body.lastWasCall,
      steps: body.steps,
      current: body.current,
      targets: [...body.targets],
      files: [...body.files],
    });
  }

  // Group child subagents under their parent thread when the parent is present.
  const byId = new Map<string, ParsedCodex>(parsedList.map((p) => [p.threadId, p]));
  const childrenOf = new Map<string, ParsedCodex[]>();
  for (const p of parsedList) {
    if (p.parentId && byId.has(p.parentId)) {
      (childrenOf.get(p.parentId) ?? childrenOf.set(p.parentId, []).get(p.parentId)!).push(p);
    }
  }

  const runs: AgentRun[] = [];
  for (const p of parsedList) {
    if (p.parentId && byId.has(p.parentId)) continue; // attached to parent
    for (const k of childrenOf.get(p.threadId) ?? []) {
      // As for Claude: stopped in the middle of a call by the next prompt.
      if (k.tool && p.promptAt && k.mtime < Date.parse(p.promptAt)) (k.tool = false), (k.running = works(now - k.mtime, {}));
    }
    const kids = (childrenOf.get(p.threadId) ?? []).filter((k) => k.running || !p.promptAt || Date.parse(k.at) >= Date.parse(p.promptAt));
    const subagents: SubagentRun[] = kids.map((k) => {
      const sum = k.steps?.length ? summarizeSteps(k.steps) : undefined;
      return {
        id: k.threadId,
        name: clip(k.nickname ?? k.title ?? "subagent", 40),
        status: k.running ? "running" : "done",
        ...(k.current && k.running ? { current: k.current } : {}),
        ...(sum ? { done: sum.done, total: sum.total, pct: sum.pct } : {}),
        ...(k.targets.length ? { targets: k.targets } : {}),
        ...(k.files.length ? { files: k.files } : {}),
        at: k.at,
      };
    });
    const allTargets = new Set<string>(p.targets);
    const allFiles: string[] = [...p.files];
    for (const k of kids) {
      for (const t of k.targets) allTargets.add(t);
      for (const f of k.files) pushFile(f, allFiles);
    }
    const running = p.running || subagents.some((s) => s.status === "running");
    const newestAt = [p.at, ...kids.map((k) => k.at)].sort().at(-1) ?? p.at;
    if (!running && now - Date.parse(newestAt) > AGENT_IDLE_KEEP_MS) continue;
    runs.push(
      finalizeMetrics({
        id: `codex:${p.threadId}`,
        runtime: "codex",
        surface: p.surface,
        name: runtimeLabel("codex", p.surface),
        ...(p.title ? { title: p.title } : {}),
        status: running ? "running" : p.steps?.every((s) => s.status === "done" || s.status === "skipped") ? "done" : "idle",
        startedAt: p.startedAt,
        at: newestAt,
        ...(p.current && running ? { current: p.current } : {}),
        ...(p.tool || kids.some((k) => k.tool) ? { tool: true } : {}),
        ...(p.steps?.length ? { steps: p.steps } : {}),
        ...(subagents.length ? { subagents } : {}),
        ...(allTargets.size ? { targets: [...allTargets] } : {}),
        ...(allFiles.length ? { files: allFiles } : {}),
        source: "transcript",
      }),
    );
  }
  return runs;
}

function parseAntigravityTranscript(file: string, now: number): {
  cid: string;
  title?: string;
  promptAt?: string;
  startedAt: string;
  at: string;
  mtime: number;
  running: boolean;
  /** A tool call of it, or of its subagent, has not ended. */
  tool: boolean;
  steps?: PlanStep[];
  current?: string;
  childIds: { id: string; role: string }[];
  targets: string[];
  files: string[];
  mentionsText: string;
} | null {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return null;
  }
  if (now - stat.mtimeMs > WAITING_MAIN_MS) return null; // scanAntigravity drops an old one with no subagent at work
  const stamp = fileStamp(stat);
  let body = cacheGet(agFileCache, file, stamp);
  if (body === undefined) {
    const lines = readTailLines(file);
    if (!stat.size) return cacheSet(agFileCache, file, stamp, null);

    const cid = path.basename(path.dirname(path.dirname(path.dirname(file))));
    let title: string | undefined;
    let startedAt = new Date(stat.birthtimeMs || stat.mtimeMs).toISOString();
    let lastAt = new Date(stat.mtimeMs).toISOString();
    let steps: PlanStep[] | undefined;
    let current: string | undefined;
    let lastType = "";
    let lastHadTools = false;
    let lastStatus = "";
    let promptAt: string | undefined;
    const childIds: { id: string; role: string }[] = [];
    const pendingSubRoles: string[] = [];
    const targets = new Set<string>();
    const files: string[] = [];
    const pathHints: string[] = [];

    for (const line of lines) {
      const row = parseRow(line);
      if (!row) continue;
      if (typeof row.created_at === "string") {
        if (!title && row.step_index === 0) startedAt = row.created_at;
        lastAt = row.created_at;
      }
      lastType = String(row.type ?? "");
      lastStatus = String(row.status ?? "");

      if (row.type === "USER_INPUT" && typeof row.content === "string") {
        const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(row.content);
        const text = (m ? m[1] : row.content).split(/\r?\n/).find((l) => l.trim());
        if (text) {
          title = clip(text, 100);
          promptAt = lastAt;
          targets.clear();
          files.length = 0;
          current = undefined;
          if (allDone(steps)) steps = undefined;
        }
      }

      if (row.type === "PLANNER_RESPONSE") {
        const calls = Array.isArray(row.tool_calls) ? row.tool_calls : [];
        lastHadTools = calls.length > 0;
        for (const c of calls) {
          if (!c || typeof c !== "object") continue;
          const call = c as Record<string, unknown>;
          const name = String(call.name ?? "");
          const args = unwrapArgs(call.args);
          if (typeof args.Path === "string") pathHints.push(args.Path);
          if (typeof args.path === "string") pathHints.push(args.path);
          if (typeof args.Cwd === "string") pathHints.push(args.Cwd);
          if (typeof args.CommandLine === "string") {
            pathHints.push(args.CommandLine);
            extractTargets(args.CommandLine, targets);
          }
          extractFiles(name, args, files);
          if (name === "update_steps") {
            const next = cleanSteps(args.steps);
            if (next) steps = next;
          } else if (name === "invoke_subagent") {
            pendingSubRoles.push(String(args.Role ?? args.TypeName ?? "subagent"));
          }
          const lbl = describeTool(name, args);
          if (lbl) current = lbl;
        }
      }

      if (row.type === "GENERIC" && typeof row.content === "string" && pendingSubRoles.length) {
        const m = /conversationId["']?\s*[:=]\s*["']?([a-z0-9_-]{8,})/i.exec(row.content);
        if (m) {
          const role = pendingSubRoles.shift() ?? "subagent";
          if (!childIds.some((x) => x.id === m[1])) childIds.push({ id: m[1], role });
        }
      }
    }
    body = cacheSet(agFileCache, file, stamp, {
      cid,
      title,
      promptAt,
      startedAt,
      at: lastAt,
      steps,
      current,
      lastType,
      lastHadTools,
      lastStatus,
      childIds,
      targets: [...targets],
      files,
      mentionsText: pathHints.join("\n"),
    });
  }
  if (!body) return null;

  const said = body.lastType === "PLANNER_RESPONSE";
  const tool = body.lastStatus === "RUNNING" || (said && body.lastHadTools);
  const running = works(now - stat.mtimeMs, { tool, ended: said && !tool });
  return {
    cid: body.cid,
    title: body.title,
    promptAt: body.promptAt,
    startedAt: body.startedAt,
    at: body.at,
    mtime: stat.mtimeMs,
    running,
    tool: running && tool,
    steps: body.steps,
    current: body.current,
    childIds: body.childIds,
    targets: [...body.targets],
    files: [...body.files],
    mentionsText: body.mentionsText,
  };
}

function scanAntigravity(rootReal: string, homeDir: string, now: number): AgentRun[] {
  const surfaces: { dir: string; surface: "cli" | "desktop" | "ide" }[] = [
    { dir: path.join(homeDir, ".gemini", "antigravity-cli", "brain"), surface: "cli" },
    { dir: path.join(homeDir, ".gemini", "antigravity", "brain"), surface: "desktop" },
    { dir: path.join(homeDir, ".gemini", "antigravity-ide", "brain"), surface: "ide" },
  ];

  const runs: AgentRun[] = [];
  for (const { dir, surface } of surfaces) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const parsedByCid = new Map<string, NonNullable<ReturnType<typeof parseAntigravityTranscript>>>();
    const childCids = new Set<string>();

    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const file = path.join(dir, ent.name, ".system_generated", "logs", "transcript.jsonl");
      const parsed = parseAntigravityTranscript(file, now);
      if (!parsed) continue;
      parsedByCid.set(parsed.cid, parsed);
      for (const ch of parsed.childIds) childCids.add(ch.id);
    }

    for (const parsed of parsedByCid.values()) {
      if (childCids.has(parsed.cid)) continue;
      // Match transcripts that touched files inside this project root.
      const belongs = parsed.mentionsText.includes(rootReal + path.sep) || mentionsProject(parsed.mentionsText, rootReal, homeDir);
      if (!belongs) continue;

      const subagents: SubagentRun[] = [];
      const allTargets = new Set<string>(parsed.targets);
      const allFiles: string[] = [...parsed.files];
      for (const ch of parsed.childIds) {
        const sub = parsedByCid.get(ch.id);
        if (!sub) {
          subagents.push({ id: ch.id, name: clip(ch.role, 40), status: parsed.running ? "running" : "done", at: parsed.at });
          continue;
        }
        if (!sub.running && parsed.promptAt && Date.parse(sub.at) < Date.parse(parsed.promptAt)) continue; // the work before
        for (const t of sub.targets) allTargets.add(t);
        for (const f of sub.files) pushFile(f, allFiles);
        const sum = sub.steps?.length ? summarizeSteps(sub.steps) : undefined;
        subagents.push({
          id: sub.cid,
          name: clip(ch.role, 40),
          status: sub.running ? "running" : "done",
          ...(sub.current && sub.running ? { current: sub.current } : {}),
          ...(sum ? { done: sum.done, total: sum.total, pct: sum.pct } : {}),
          ...(sub.targets.length ? { targets: sub.targets } : {}),
          ...(sub.files.length ? { files: sub.files } : {}),
          at: sub.at,
        });
      }

      const running = parsed.running || subagents.some((s) => s.status === "running");
      const at = newestAt(parsed.at, ...subagents.map((x) => x.at));
      if (!running && now - Date.parse(at) > AGENT_IDLE_KEEP_MS) continue;
      runs.push(
        finalizeMetrics({
          id: `antigravity:${parsed.cid}`,
          runtime: "antigravity",
          surface,
          name: runtimeLabel("antigravity", surface),
          ...(parsed.title ? { title: parsed.title } : {}),
          status: running ? "running" : parsed.steps?.every((s) => s.status === "done" || s.status === "skipped") ? "done" : "idle",
          startedAt: parsed.startedAt,
          at,
          ...(parsed.current && running ? { current: parsed.current } : {}),
          ...(parsed.tool || parsed.childIds.some((c) => parsedByCid.get(c.id)?.tool) ? { tool: true } : {}),
          ...(parsed.steps?.length ? { steps: parsed.steps } : {}),
          ...(subagents.length ? { subagents } : {}),
          ...(allTargets.size ? { targets: [...allTargets] } : {}),
          ...(allFiles.length ? { files: allFiles } : {}),
          source: "transcript",
        }),
      );
    }
  }
  return runs;
}

function readDismissedAgents(root: string, now = Date.now()): Record<string, number> {
  const file = path.join(runsDir(root), DISMISSED_FILE);
  const raw = readJsonSafe<Record<string, unknown>>(file);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, number> = {};
  for (const [id, v] of Object.entries(raw)) {
    if (typeof v === "number" && Number.isFinite(v) && now - v <= DISMISS_KEEP_MS) out[id] = v;
  }
  return out;
}

/**
 * Hides an AgentRun from `readAgents` until that session emits newer activity (`at > dismissedAt`).
 * Does not kill the process or touch the session's transcript.
 */
export function dismissAgent(root: string, id: string, at?: string, now = Date.now()): void {
  const cleanId = id.trim().slice(0, 200);
  if (!cleanId) return;
  const map = readDismissedAgents(root, now);
  const atMs = at ? Date.parse(at) : NaN;
  map[cleanId] = Math.max(now, Number.isFinite(atMs) ? atMs : 0);
  ensureIgnores(root);
  fs.mkdirSync(runsDir(root), { recursive: true });
  writeJsonAtomic(path.join(runsDir(root), DISMISSED_FILE), map);
}

function readHookAgentsInternal(root: string, now = Date.now()): { runs: AgentRun[]; deadIds: Map<string, number> } {
  const dir = runsDir(root);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return { runs: [], deadIds: new Map() };
  }
  const runs: AgentRun[] = [];
  const deadIds = new Map<string, number>();
  /** A file with no time of its own inside: a record that does not parse, what a killed hook left. */
  const pruneOld = (file: string) => {
    try {
      if (now - fs.statSync(file).mtimeMs > HOOK_PRUNE_MS) fs.unlinkSync(file);
    } catch {
      /* ignore */
    }
  };
  for (const name of names) {
    const full = path.join(dir, name);
    if (/^agent-.*\.(?:tmp|lock)$/.test(name)) pruneOld(full);
    if (!AGENT_FILE_RE.test(name)) continue;
    const rec = readJsonSafe<AgentRun>(full);
    if (!rec || typeof rec.id !== "string" || typeof rec.at !== "string") {
      pruneOld(full);
      continue;
    }
    const atMs = Date.parse(rec.at);
    const age = now - atMs;
    if (!Number.isFinite(age) || age > HOOK_PRUNE_MS) {
      try {
        fs.unlinkSync(full);
      } catch {
        /* ignore */
      }
      continue;
    }
    // Owning agent process died (e.g. kill -9 / closed terminal): drop immediately instead of waiting 90 s.
    // Keep the tombstone briefly until the transcript active window passes so the scanner won't resurrect it.
    if (typeof rec.pid === "number" && rec.pid > 1 && !alive(rec.pid)) {
      deadIds.set(rec.id, atMs);
      if (age > AGENT_TOOL_MS + 30_000) {
        try {
          fs.unlinkSync(full);
        } catch {
          /* ignore */
        }
      }
      continue;
    }
    if (age > AGENT_STALE_MS) continue;
    // Downgrade hook records that haven't received a tool event recently.
    const effectiveStatus = rec.status === "running" && !works(age, rec) ? "idle" : rec.status;
    if (effectiveStatus !== "running" && age > AGENT_IDLE_KEEP_MS) continue;
    const subagents = (Array.isArray(rec.subagents) ? rec.subagents : []).map((s): SubagentRun => {
      if (s.status !== "running" || atWork(s, now)) return s;
      const { current: _current, ...ended } = s;
      return { ...ended, status: "done" };
    });
    runs.push(finalizeMetrics({ ...rec, status: effectiveStatus, ...(subagents.length ? { subagents } : {}) }));
  }
  return { runs, deadIds };
}

/** Reads all hook-written agent progress records from `.board/runs/agent-*.json` and prunes stale ones. */
export function readHookAgents(root: string, now = Date.now()): AgentRun[] {
  return readHookAgentsInternal(root, now).runs;
}

/**
 * Unified snapshot of active local agents & subagents for this project.
 * Merges real-time hook records with passive local transcript scans.
 */
export function readAgents(
  root: string,
  opts: { now?: number; homeDir?: string; scan?: boolean } = {},
): AgentRun[] {
  const now = opts.now ?? Date.now();
  const homeDir = opts.homeDir ?? os.homedir();
  const scanEnabled = opts.scan ?? process.env.FREYM_AGENT_SCAN !== "0";

  const { runs: hookRuns, deadIds } = readHookAgentsInternal(root, now);
  const merged = new Map<string, AgentRun>();
  for (const r of hookRuns) merged.set(r.id, r);

  if (scanEnabled) {
    const rootReal = sessionFolder(root);
    // A transcript of a shape nobody expected costs that app's rows, never the board or the server's start.
    const quiet = (scan: () => AgentRun[]): AgentRun[] => {
      try {
        return scan();
      } catch {
        return [];
      }
    };
    const scanned = [
      ...quiet(() => scanClaude(rootReal, homeDir, now)),
      ...quiet(() => scanCodex(rootReal, homeDir, now)),
      ...quiet(() => scanAntigravity(rootReal, homeDir, now)),
    ];
    for (const s of scanned) {
      const deadAt = deadIds.get(s.id);
      if (deadAt !== undefined && (Date.parse(s.at) || 0) <= deadAt + 5_000) continue;
      const prev = merged.get(s.id);
      if (!prev) {
        merged.set(s.id, s);
        continue;
      }
      // Prefer whichever timestamp is newer, while preserving richer steps/subagents/targets.
      const sNewer = Date.parse(s.at) > Date.parse(prev.at);
      const base = sNewer ? s : prev;
      const other = sNewer ? prev : s;
      const targets = [...new Set([...(base.targets ?? []), ...(other.targets ?? [])])];
      const files: string[] = [];
      for (const f of [...(other.files ?? []), ...(base.files ?? [])]) pushFile(f, files);
      merged.set(
        s.id,
        finalizeMetrics({
          ...other,
          ...base,
          tool: base.tool, // of the newest word only
          steps: base.steps?.length ? base.steps : other.steps,
          // Antigravity's own transcripts know each subagent's end and work; its hooks only the start.
          subagents: s.runtime === "antigravity" && s.subagents?.length ? s.subagents : base.subagents?.length ? base.subagents : other.subagents,
          title: base.title ?? other.title,
          startedAt: newestAt(base.startedAt, other.startedAt), // the hook's is the last prompt's; the transcript's can be the session's
          ...(targets.length ? { targets } : {}),
          ...(files.length ? { files } : {}),
        }),
      );
    }
  }

  const dismissed = readDismissedAgents(root, now);
  const visible = [...merged.values()].filter((r) => {
    const d = dismissed[r.id];
    return d === undefined || (Date.parse(r.at) || 0) > d;
  });

  // The counts are made of the whole list; a long one is cut here, where it goes to the canvas.
  // Running agents first, then newest activity first.
  return visible.map((r) => (r.steps ? { ...r, steps: shownSteps(r.steps) } : r)).sort((a, b) => {
    const ar = a.status === "running" ? 0 : 1;
    const br = b.status === "running" ? 0 : 1;
    return ar - br || Date.parse(b.at) - Date.parse(a.at);
  });
}
