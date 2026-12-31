import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describeTool, sessionBelongs } from "./agent-progress.js";
import { readChecks, readWatches } from "./watches.js";

export type StreamItem = {
  /** The row's place in the file and the block's place in the row: the same at each read. */
  id: string;
  at: string;
  /** Grows with each change of the item: the canvas asks for what is newer than its last one. */
  rev: number;
  kind: "you" | "say" | "think" | "tool" | "note";
  text?: string;
  /** think: how long; tool: from the call to its result. */
  ms?: number;
  tool?: string;
  /** The whole command, path or search, and the start of the result. */
  detail?: string;
  out?: string;
  state?: "run" | "ok" | "error" | "back";
  file?: string;
  add?: number;
  del?: number;
  diff?: string[];
  /** Pictures in the row: ids for `picture`. */
  pics?: string[];
  /** Board ids (n_…, c_…, t_…) in the command and, for a freym command, in its result. */
  ids?: string[];
  /** The app's id of a command that goes on in the background: its output has a file of that name. */
  task?: string;
  /** A «you» that came from this board: a comment or a task. */
  board?: boolean;
  /** A question of the agent with its answers to pick from (AskUserQuestion). */
  ask?: { q: string; options: string[] }[];
  /** A subagent's id: its own stream can be opened. */
  sub?: string;
};

export type SessionState = "busy" | "idle" | "waiting" | "ended";
export type Stopped = { why: "limit" | "error"; text: string };
const LIMIT = /\b(?:hit|reached|exceeded)\b[^.]{0,40}\blimit\b|\blimit (?:hit|reached|exceeded)\b|\brate.?limit|\busage.?limit|\bquota\b|\bout of (?:extra )?(?:usage|credits)\b|too many requests|resource.?exhausted/i;
/** `code`: the service's own name for the error, when it gives one. */
export function stopOf(text: string, code = ""): Stopped {
  const line = mask(text).replace(/\s+/g, " ").trim();
  return { why: LIMIT.test(code) || LIMIT.test(line) ? "limit" : "error", text: line.slice(0, 200) };
}
/** `at`: its last words. `watch`: it runs `freym watch` here, so it takes what the person sends from this board. */
export type SessionInfo = {
  id: string;
  title?: string;
  at: string;
  createdAt?: string;
  state: SessionState;
  waitingFor?: string;
  stopped?: Stopped;
  watch?: true;
  managed?: true;
  provider?: "claude" | "codex" | "antigravity";
  role?: "board" | "task";
};

const MAX_ITEMS = 400;
const FIRST_ITEMS = 60;
const FIRST_BYTES = 1024 * 1024;
const MAX_FIRST_BYTES = 32 * 1024 * 1024;
const TEXT_MAX = 6000;
const DETAIL_MAX = 3000;
const OUT_MAX = 2400;
const DIFF_LINES = 40;
const LIST_MS = 24 * 3_600_000;

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const cut = (s: string, max: number) => (s.length > max ? s.slice(0, max).trimEnd() + "\n…" : s);

/** What looks like a key, a token or a password shows as dots. */
export function mask(s: string): string {
  return s
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "•••")
    // `NAME_TOKEN=…` as a terminal prints it, `"token": "…"`, and the password in an address
    .replace(/\b((?:[A-Z0-9]+_)*(?:KEY|TOKEN|SECRET|PASSWORD|PASS|PWD)=["']?)[^\s"']{6,}/g, "$1•••")
    .replace(/(\btoken["']?\s*[:=]\s*["']?)(?=[^\s"',;]*\d)[^\s"',;]{8,}/gi, "$1•••")
    .replace(/(\b[a-z][\w+.-]*:\/\/[^\s:@/]*:)[^\s@/]+(?=@)/gi, "$1•••")
    .replace(/\b(?:sk|pk|rk|sbp|ghp|gho|ghs|npm|xox[abprs]|github_pat|AKIA|AIza)[-_A-Za-z0-9]{14,}/g, "•••")
    .replace(/\beyJ[-_A-Za-z0-9]{12,}(?:\.[-_A-Za-z0-9]+){0,2}/g, "•••")
    .replace(/([?&][\w-]*(?:share|token|key|sig|signature|secret|code)=)[^&\s"'<>]+/gi, "$1•••")
    .replace(/((?:authorization|bearer|api[-_]?key|access[-_]?token|secret|password|passwd)["']?\s*(?:[:=]\s*|\s)["']?(?:bearer\s+)?)(?=[^\s"',;]*\d)[^\s"',;]{8,}/gi, "$1•••");
}

const BOARD_ID = /\b[nct]_[0-9a-f]{6}\b/g;
/** A command that works on the board: only its ids count (code and its comments are full of old ones). */
const BOARD_COMMAND = /(?:(?:^|[;&|(\n]\s*)(?:freym|board)|\bcli\.js)\s+(?:add|link|reply|hold|progress|note|accept|rm|move|set|title|text|settings)\b/;
const boardIds = (...texts: string[]) => [...new Set(texts.flatMap((t) => t.match(BOARD_ID) ?? []))].slice(0, 8);

/** The words of a person, without what the app puts around them; "" when nothing of a person is left. */
function ownWords(s: string): string {
  return s
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replace(/<(command-(?:name|message|args)|local-command-[a-z]+)>[\s\S]*?<\/\1>/g, "")
    .trim();
}
const tag = (s: string, name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(s)?.[1].trim() ?? "";

function questions(input: Record<string, unknown>): { q: string; options: string[] }[] {
  const list = Array.isArray(input.questions) ? input.questions : [];
  return list.slice(0, 4).flatMap((x) => {
    const q = str(obj(x)?.question).trim();
    const options = Array.isArray(obj(x)?.options) ? (obj(x)!.options as unknown[]).map((o) => str(obj(o)?.label) || str(o)).filter(Boolean).slice(0, 6) : [];
    return q ? [{ q: mask(q.slice(0, 600)), options: options.map((o) => mask(o.slice(0, 120))) }] : [];
  });
}

/**
 * What an Edit or a Write changed, from Claude Code's own result: `toolUseResult` in a session's file, `tool_use_result` in
 * stream-json. A new file has an empty patch: all its lines are new. A Write of the same words changes nothing.
 */
export function changeOf(result: unknown): Pick<StreamItem, "add" | "del" | "diff"> {
  const r = obj(result);
  const lines = (Array.isArray(r?.structuredPatch) ? r!.structuredPatch : []).flatMap((h) => (Array.isArray(obj(h)?.lines) ? (obj(h)!.lines as unknown[]).map(str) : []));
  if (lines.length) return { add: lines.filter((l) => l.startsWith("+")).length, del: lines.filter((l) => l.startsWith("-")).length, diff: lines.slice(0, DIFF_LINES).map((l) => mask(l.slice(0, 240))) };
  return r?.type === "create" && str(r.content) ? { add: str(r.content).replace(/\n$/, "").split("\n").length } : {};
}

/** «Read App.tsx»: one line for a call, in the words of a list of things done. */
function callLine(name: string, input: Record<string, unknown>): string {
  const said = str(input.description).trim();
  const lower = name.toLowerCase();
  if (lower === "bash" && said) return said;
  // No words for it: the command itself, without the folder it goes to first.
  if (lower === "bash" && str(input.command).trim()) return str(input.command).trim().replace(/^cd\s+(?:"[^"]*"|'[^']*'|[^\s;&]+)\s*(?:&&|;|\n)\s*/, "").split("\n")[0].slice(0, 120);
  if (lower === "agent" || lower === "task") return said || "A subagent";
  const file = path.basename(str(input.file_path) || str(input.path) || str(input.notebook_path));
  if (lower === "read" && file) return `Read ${file}`;
  if ((lower === "edit" || lower === "multiedit" || lower === "notebookedit") && file) return `Edit ${file}`;
  if (lower === "write" && file) return `Write ${file}`;
  if (lower === "grep" || lower === "glob") return `Search ${str(input.pattern).slice(0, 80)}`.trim();
  if (lower === "websearch") return `Search the web: ${str(input.query)}`;
  if (lower === "webfetch") return `Open ${str(input.url).replace(/^https?:\/\//, "").replace(/[/?#].*$/, "")}`;
  if (lower === "monitor") return said ? `Watch: ${said}` : "Watch";
  if (lower.startsWith("mcp__")) return name.split("__").slice(1).map((p) => p.replace(/_/g, " ")).join(" · ");
  return describeTool(name, input) ?? name;
}

function callDetail(input: Record<string, unknown>): string {
  for (const k of ["command", "file_path", "url", "query", "pattern", "prompt", "message"]) if (str(input[k])) return str(input[k]);
  const j = JSON.stringify(input);
  return j === "{}" ? "" : j;
}

const textOf = (content: unknown): string =>
  typeof content === "string" ? content : Array.isArray(content) ? content.map((b) => (obj(b)?.type === "text" ? str(obj(b)!.text) : "")).filter(Boolean).join("\n") : "";

/** The pictures of a row, in order: in a prompt, in a queued prompt, in a result. */
function rowPictures(row: Record<string, unknown>): { type: string; data: string }[] {
  const out: { type: string; data: string }[] = [];
  const walk = (v: unknown) => {
    if (Array.isArray(v)) return v.forEach(walk);
    const b = obj(v);
    if (!b) return;
    const src = obj(b.source);
    if (b.type === "image" && src?.type === "base64" && str(src.data)) out.push({ type: str(src.media_type), data: str(src.data) });
    else if (b.type === "tool_result") walk(b.content);
  };
  walk(obj(row.message)?.content);
  walk(obj(row.attachment)?.prompt);
  return out;
}

/** One session's file, read on from the last place. */
class Reader {
  private offset = -1;
  private calls = new Map<string, StreamItem>();
  private message = "";
  private items: StreamItem[] = [];
  /** Its last words are an error of the service (none after the next words). */
  stopped?: Stopped;
  rev = 0;
  usedAt = Date.now();
  constructor(readonly file: string) {}

  /** The items newer than `since`; `reset` when the caller must drop what it has. */
  read(since: number): { rev: number; reset: boolean; items: StreamItem[] } {
    this.usedAt = Date.now();
    const size = fs.statSync(this.file).size;
    if (this.offset < 0 || size < this.offset) this.first(size);
    else if (size > this.offset) this.take(this.offset, size);
    const reset = since <= 0 || since > this.rev;
    return { rev: this.rev, reset, items: reset ? this.items : this.items.filter((i) => i.rev > since) };
  }

  /** The words for what goes on now, the last start of a turn, and the calls that have no result yet. */
  now(): { line?: string; turnAt?: string; running: StreamItem[] } {
    this.read(Number.MAX_SAFE_INTEGER);
    const newest = (ok: (i: StreamItem) => boolean) => [...this.items].reverse().find(ok);
    const last = newest((i) => i.kind === "tool" || i.kind === "say");
    const line = last?.kind === "say" ? last.text?.split("\n")[0] : last?.text;
    return { ...(line ? { line: line.slice(0, 160) } : {}), turnAt: newest((i) => i.kind === "you" || i.kind === "note")?.at, running: this.items.filter((i) => i.state === "run" || i.task) };
  }

  stop(): Stopped | undefined {
    this.read(Number.MAX_SAFE_INTEGER);
    return this.stopped;
  }

  /** The end of the file first: further back until there is enough to read (a row with a picture is large). */
  private first(size: number) {
    for (let want = FIRST_BYTES; ; want *= 2) {
      this.items = [];
      this.calls.clear();
      const start = Math.max(0, size - want);
      this.take(start, size, start > 0);
      if (this.items.length >= FIRST_ITEMS || start === 0 || want >= MAX_FIRST_BYTES) break;
    }
  }

  private take(from: number, to: number, midRow = false) {
    const buf = Buffer.allocUnsafe(to - from);
    const fd = fs.openSync(this.file, "r");
    let got = 0;
    try {
      while (got < buf.length) {
        const n = fs.readSync(fd, buf, got, buf.length - got, from + got);
        if (n <= 0) break;
        got += n;
      }
    } finally {
      fs.closeSync(fd);
    }
    let at = midRow ? buf.indexOf(10) + 1 : 0;
    this.offset = from + at;
    for (;;) {
      const nl = buf.indexOf(10, at);
      if (nl < 0 || nl >= got) break; // a row that is still being written waits for the next read
      this.line(buf.subarray(at, nl), from + at);
      at = nl + 1;
      this.offset = from + at;
    }
    if (this.items.length > MAX_ITEMS) this.items = this.items.slice(-MAX_ITEMS);
  }

  private line(raw: Buffer, off: number) {
    // Most of the bytes are the app's own notes of its requests: they are not read as JSON at all.
    const head = raw.toString("latin1", 0, 60);
    if (/^\{"type":"(?:api-request|data-flow|last-prompt|ai-title|mode|relocated|permission-mode|session-owner|bridge-session|worktree-state|atis-latch|tools-used|file-history)/.test(head)) return;
    let row: Record<string, unknown> | null;
    try {
      row = obj(JSON.parse(raw.toString("utf8")));
    } catch {
      return;
    }
    if (row) this.row(row, off, raw.length);
  }

  private push(item: Omit<StreamItem, "rev">): StreamItem {
    const it = { ...item, rev: ++this.rev } as StreamItem;
    this.items.push(it);
    return it;
  }

  private row(row: Record<string, unknown>, off: number, len: number) {
    const at = str(row.timestamp) || new Date().toISOString();
    const pics = () => {
      const n = rowPictures(row).length;
      return n ? { pics: Array.from({ length: Math.min(n, 6) }, (_, i) => `${off}-${len}-${i}`) } : {};
    };
    if (row.type === "assistant") {
      const content = obj(row.message)?.content;
      if (!Array.isArray(content)) return;
      this.stopped = row.isApiErrorMessage === true ? stopOf(textOf(content), str(row.error)) : undefined;
      // The next message starts only when every call of the one before has its result: one without (a stopped turn, a
      // row of an unknown shape) does not turn for ever.
      const mid = str(obj(row.message)?.id);
      if (mid && mid !== this.message) {
        for (const c of this.calls.values()) (c.state = "ok"), (c.rev = ++this.rev);
        this.calls.clear();
        this.message = mid;
      }
      content.forEach((c, i) => {
        const b = obj(c);
        const id = `${off}.${i}`;
        if (b?.type === "text" && str(b.text).trim()) this.push({ id, at, kind: "say", text: cut(mask(str(b.text).trim()), TEXT_MAX) });
        else if (b?.type === "thinking") {
          const text = str(b.thinking).trim();
          const ms = Number(row.thinkingDurationMs) || 0;
          // Without words a thought is only a pause: «Works · 12 s» at the end of the list says it.
          if (text) this.push({ id, at, kind: "think", text: cut(mask(text), TEXT_MAX), ...(ms > 1000 ? { ms } : {}) });
        } else if (b?.type === "tool_use" || b?.type === "server_tool_use") {
          const input = obj(b.input) ?? {};
          const detail = callDetail(input);
          const ids = BOARD_COMMAND.test(str(input.command)) ? boardIds(str(input.command)) : [];
          const file = str(input.file_path);
          const ask = str(b.name) === "AskUserQuestion" ? questions(input) : [];
          const it = this.push({
            id, at, kind: "tool", tool: str(b.name), text: cut(mask(callLine(str(b.name), input)), 200), state: "run",
            ...(detail ? { detail: cut(mask(detail), DETAIL_MAX) } : {}), ...(ids.length ? { ids } : {}), ...(file ? { file } : {}), ...(ask.length ? { ask, text: "Asks you" } : {}),
          });
          this.calls.set(str(b.id), it);
        } else if (str(b?.tool_use_id)) this.result(str(b!.tool_use_id), b!, row, at, {});
      });
      return;
    }
    if (row.type === "user") {
      if (row.isCompactSummary || row.isMeta) return;
      this.stopped = undefined;
      const content = obj(row.message)?.content;
      if (Array.isArray(content)) {
        for (const c of content) {
          const b = obj(c);
          if (b?.type === "tool_result") this.result(str(b.tool_use_id), b, row, at, pics());
        }
        if (content.some((c) => obj(c)?.type === "tool_result")) return;
      }
      this.said(`${off}.0`, at, textOf(content), pics());
      return;
    }
    const att = obj(row.attachment);
    if (att?.type === "queued_command") this.said(`${off}.0`, at, textOf(att.prompt), pics());
    else if (row.type === "system" && row.subtype === "compact_boundary") this.push({ id: `${off}.0`, at, kind: "note", text: "The start of the talk was made shorter to free memory" });
  }

  /** A prompt of the person, or a message of the app (a background command that ended, a line of a watch). */
  private said(id: string, at: string, raw: string, pics: { pics?: string[] }) {
    if (/<task-notification>/.test(raw)) {
      const event = tag(raw, "event");
      // `freym watch` printed comments or tasks of this board: the person's own words, sent from the canvas.
      const sent = [...event.matchAll(/^([ct]_[0-9a-f]{6}) {2}(?:on|task on) .*?: (.+)$/gm)];
      if (sent.length) return void sent.forEach((m, i) => this.push({ id: `${id}.${i}`, at, kind: "you", board: true, text: cut(mask(m[2]), TEXT_MAX), ids: [m[1]] }));
      if (/^\[Monitor expired/.test(event)) return;
      const text = [tag(raw, "summary"), event].filter(Boolean).join("\n");
      const ids = boardIds(text);
      // A watch that starts says so each half hour: that is not news.
      if (text && !/\nwatching .+ open, \d+ taken$/.test(text)) this.push({ id, at, kind: "note", text: cut(mask(text), 1200), ...(ids.length ? { ids } : {}) });
      return;
    }
    // Another session wrote to this one: its words are not the person's.
    const other = /^\s*<cross-session-message\b([^>]*)>([\s\S]*?)<\/cross-session-message>/.exec(raw);
    if (other) {
      const body = other[2].trim();
      const from = /\bfrom-name="([^"]*)"/.exec(other[1])?.[1].trim() || "another session";
      const ids = boardIds(body);
      return void this.push({ id, at, kind: "note", text: cut(mask(`A message of another session\nFrom «${from}»: ${body}`), 1200), ...(ids.length ? { ids } : {}) });
    }
    const text = ownWords(raw);
    if (/^\[Request interrupted by user/.test(text)) this.push({ id, at, kind: "note", text: "Stopped by you" });
    else if (text || pics.pics) this.push({ id, at, kind: "you", text: cut(mask(text), TEXT_MAX), ...pics });
  }

  private result(callId: string, b: Record<string, unknown>, row: Record<string, unknown>, at: string, pics: { pics?: string[] }) {
    const it = this.calls.get(callId);
    if (!it) return;
    this.calls.delete(callId);
    const more = obj(row.toolUseResult);
    it.state = b.is_error ? "error" : more?.backgroundTaskId || more?.isAsync ? "back" : "ok";
    if (TASK.test(str(more?.backgroundTaskId))) it.task = str(more!.backgroundTaskId);
    it.ms = Math.max(0, Date.parse(at) - Date.parse(it.at)) || undefined;
    const out = textOf(b.content).trim();
    if (out && !["Read", "Edit", "Write"].includes(it.tool ?? "")) it.out = cut(mask(out), OUT_MAX);
    else if (out && b.is_error) it.out = cut(mask(out), OUT_MAX);
    if (it.tool === "Bash" && BOARD_COMMAND.test(it.detail ?? "")) {
      const ids = boardIds((it.ids ?? []).join(" "), out);
      if (ids.length) it.ids = ids;
    }
    if (str(more?.agentId)) it.sub = str(more!.agentId);
    Object.assign(it, changeOf(more), pics);
    it.rev = ++this.rev;
  }
}

/** What the app calls a command's output file; nothing else is read by a name from a session's file. */
const TASK = /^[a-z0-9]{6,20}$/;

const readers = new Map<string, Reader>();
function readerOf(file: string): Reader {
  let r = readers.get(file);
  if (!r) readers.set(file, (r = new Reader(file)));
  for (const [f, x] of readers) if (Date.now() - x.usedAt > 5 * 60_000) readers.delete(f);
  return r;
}

const SESSION = /^claude:([0-9a-f-]{36})$/;
const SUB = /^[a-z0-9]{6,40}$/;

type Live = { status?: string; state?: string; waitingFor?: string; name?: string };
let live: { at: number; map: Map<string, Live>; asking?: Promise<void> } = { at: 0, map: new Map() };
/** What Claude Code itself says of its sessions, at most every 3 s and only while a panel is open. */
function askLive(): Promise<void> {
  if (live.asking || Date.now() - live.at < 3000) return live.asking ?? Promise.resolve();
  const bin = process.env.FREYM_CLAUDE_BIN || "claude";
  live.asking = new Promise<void>((done) => {
    execFile(bin, ["agents", "--json"], { timeout: 4000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      const map = new Map<string, Live>();
      try {
        for (const x of err ? [] : (JSON.parse(stdout) as unknown[])) {
          const a = obj(x);
          if (str(a?.sessionId)) map.set(str(a!.sessionId), a as Live);
        }
      } catch {
        /* an older Claude Code: only the files speak */
      }
      live = { at: Date.now(), map };
      done();
    });
  });
  return live.asking;
}

const TAIL_BYTES = 64 * 1024;
const lastRows = new Map<string, { size: number; at: number }>();
/**
 * When a session's last row was written, by its own clock. The file's date is not that: Claude Code adds rows with no time
 * when it cleans up, and a session of nine days before was «of the last day» and first in the list.
 */
function lastRow(file: string, st: fs.Stats): number {
  const hit = lastRows.get(file);
  if (hit?.size === st.size) return hit.at;
  const buf = Buffer.alloc(Math.min(st.size, TAIL_BYTES));
  const fd = fs.openSync(file, "r");
  try {
    fs.readSync(fd, buf, 0, buf.length, st.size - buf.length);
  } finally {
    fs.closeSync(fd);
  }
  // A quote inside a row's words is written \", so this finds the rows' own times only. None (one huge row): the file's date.
  const times = [...buf.toString("latin1").matchAll(/"timestamp":"(\d{4}-[^"\\]{10,30})"/g)].map((m) => Date.parse(m[1])).filter(Number.isFinite);
  const at = times.length ? Math.min(Math.max(...times), st.mtimeMs) : st.mtimeMs;
  lastRows.set(file, { size: st.size, at });
  return at;
}

function stateOf(sid: string, mtime: number): Pick<SessionInfo, "state" | "waitingFor"> {
  const l = live.map.get(sid);
  if (l) {
    if (l.waitingFor || l.status === "waiting" || l.state === "blocked") return { state: "waiting", ...(l.waitingFor ? { waitingFor: l.waitingFor } : {}) };
    if (l.status === "busy" || l.state === "working") return { state: "busy" };
    return { state: "idle" };
  }
  return { state: Date.now() - mtime < 60_000 ? "busy" : "ended" };
}

/** The project's Claude Code sessions of the last day, the newest first. */
export async function listSessions(root: string, homeDir = os.homedir()): Promise<SessionInfo[]> {
  await askLive();
  const base = path.join(homeDir, ".claude", "projects");
  const out: SessionInfo[] = [];
  const watching = new Set([...readWatches(root), ...readChecks(root)].map((w) => w.session));
  for (const dir of fs.existsSync(base) ? fs.readdirSync(base) : []) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(path.join(base, dir)).filter((f) => /^[0-9a-f-]{36}\.jsonl$/.test(f));
    } catch {
      continue;
    }
    for (const n of names) {
      const file = path.join(base, dir, n);
      const st = fs.statSync(file, { throwIfNoEntry: false });
      const sid = n.slice(0, -6);
      // The one that takes the board's messages is there also when nobody said a word for a day.
      const old = (at: number) => Date.now() - at > LIST_MS && !watching.has(sid);
      if (!st || old(st.mtimeMs) || !sessionBelongs(root, file, homeDir)) continue;
      const last = lastRow(file, st);
      if (old(last)) continue;
      const state = stateOf(sid, last);
      const title = live.map.get(sid)?.name;
      // Only a session that takes the board's messages has a tab: only its file is read for this.
      const stopped = watching.has(sid) && state.state === "idle" ? readerOf(file).stop() : undefined;
      out.push({ id: `claude:${sid}`, ...(title ? { title: mask(title) } : {}), at: new Date(last).toISOString(), ...state, ...(stopped ? { stopped } : {}), ...(watching.has(sid) && state.state !== "ended" ? { watch: true as const } : {}) });
    }
  }
  const rank = (s: SessionInfo) => (s.state === "ended" ? 2 : s.watch ? 0 : 1);
  return out.sort((a, b) => rank(a) - rank(b) || Date.parse(b.at) - Date.parse(a.at)).slice(0, 12);
}

/** The session's own file, only when the session belongs to this project. */
function fileOf(root: string, id: string, sub: string | undefined, homeDir: string): string | null {
  const sid = SESSION.exec(id)?.[1];
  if (!sid || (sub !== undefined && !SUB.test(sub))) return null;
  const base = path.join(homeDir, ".claude", "projects");
  for (const dir of fs.existsSync(base) ? fs.readdirSync(base) : []) {
    const file = path.join(base, dir, `${sid}.jsonl`);
    if (!fs.existsSync(file) || !sessionBelongs(root, file, homeDir)) continue;
    if (sub === undefined) return file;
    const s = path.join(base, dir, sid, "subagents", `agent-${sub}.jsonl`);
    return fs.existsSync(s) ? s : null;
  }
  return null;
}

export type StreamRead = { rev: number; reset: boolean; items: StreamItem[]; state: SessionState; waitingFor?: string; stopped?: Stopped; /** A command that runs now, by its item: the last lines it wrote. */ live?: Record<string, string> };

/** Claude Code writes what a command prints to a file while it runs (a command in front loses it when it ends). */
const outputBase = () => process.env.FREYM_CLAUDE_TMP || `/private/tmp/claude-${process.getuid?.() ?? 501}`;
const outputDir = (file: string, sid: string) => path.join(outputBase(), path.basename(path.dirname(file)), sid, "tasks");
const LIVE_BYTES = 6000;
const LIVE_LINES = 8;

/** The last lines of a terminal: no colours, and of a line that was drawn again and again only its last state. */
export function tailLines(raw: string): string {
  return raw
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g, "")
    .split("\n")
    .map((l) => l.replace(/\r+$/, "").split("\r").pop()!.trimEnd().slice(0, 240))
    .filter((l) => l.trim())
    .slice(-LIVE_LINES)
    .join("\n");
}

function tailOf(file: string): string {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || !st.size) return ""; // a subagent's is a link to its session file: that has its own view
    const from = Math.max(0, st.size - LIVE_BYTES);
    const buf = Buffer.alloc(st.size - from);
    const fd = fs.openSync(file, "r");
    try {
      fs.readSync(fd, buf, 0, buf.length, from);
    } finally {
      fs.closeSync(fd);
    }
    const text = buf.toString("utf8");
    return mask(tailLines(from ? text.slice(text.indexOf("\n") + 1) : text));
  } catch {
    return "";
  }
}

/** What a command of a session that the app runs prints now, by the name that stream-json gives it («task_started»); "" when there is no file. */
export function commandOutput(sid: string, task: string): string {
  if (!SESSION.test(`claude:${sid}`) || !TASK.test(task)) return "";
  const base = outputBase();
  for (const dir of fs.existsSync(base) ? fs.readdirSync(base) : []) {
    const text = tailOf(path.join(base, dir, sid, "tasks", `${task}.output`));
    if (text) return text;
  }
  return "";
}

/**
 * What the commands of now print. One in the background has its file's name in its result. One in front has none: its file
 * is the first that came after its call and has no other owner (calls of one message run in their order).
 */
function liveOutput(file: string, sid: string, running: StreamItem[]): Record<string, string> {
  const out: Record<string, string> = {};
  const front = running.filter((i) => i.state === "run" && i.tool === "Bash").sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const back = running.filter((i) => i.task);
  if (!front.length && !back.length) return out;
  const dir = outputDir(file, sid);
  for (const i of back.slice(-6)) {
    const f = path.join(dir, `${i.task}.output`);
    const st = fs.statSync(f, { throwIfNoEntry: false });
    if (st && Date.now() - st.mtimeMs < 60_000) out[i.id] = tailOf(f);
  }
  if (front.length) {
    const owned = new Set(back.map((i) => `${i.task}.output`));
    const from = Date.parse(front[0].at) - 1500;
    let files: { f: string; born: number }[] = [];
    try {
      files = fs
        .readdirSync(dir)
        .filter((n) => n.endsWith(".output") && !owned.has(n))
        .map((n) => ({ f: path.join(dir, n), st: fs.lstatSync(path.join(dir, n), { throwIfNoEntry: false }) }))
        .flatMap(({ f, st }) => (st?.isFile() && st.birthtimeMs >= from ? [{ f, born: st.birthtimeMs }] : []))
        .sort((a, b) => a.born - b.born);
    } catch {
      /* no such folder: an older Claude Code */
    }
    front.forEach((i, n) => files[n] && (out[i.id] = tailOf(files[n].f)));
  }
  for (const k of Object.keys(out)) if (!out[k]) delete out[k];
  return out;
}

// ---------------------------------------------------------------- who works: the session and its subagents

export type AgentRow = {
  /** None: the session itself. */
  sub?: string;
  name: string;
  model?: string;
  state: SessionState;
  /** What it does now, in its call's words. */
  now?: string;
  /** Tokens it wrote, and how many its last request carried (what it has in mind). */
  wrote: number;
  context: number;
  /** The start of its work: a subagent's first row, the session's last turn. */
  from?: string;
  /** Its last row, when it does not work. */
  to?: string;
  /** Its last words are an error of the service: it did not finish. */
  failed?: true;
};

/** The tokens of one session file: read once from its start, then on from the last place, never at once. */
class Count {
  private offset = 0;
  private rest = Buffer.alloc(0);
  private id = "";
  private last = 0;
  private sum = 0;
  context = 0;
  model?: string;
  first?: string;
  latest?: string;
  failed = false;
  usedAt = Date.now();
  private busy?: Promise<void>;
  constructor(readonly file: string) {}
  get wrote() {
    return this.sum + this.last;
  }

  read(): Promise<void> {
    this.usedAt = Date.now();
    return (this.busy ??= this.go().finally(() => (this.busy = undefined)));
  }

  private async go() {
    const fh = await fs.promises.open(this.file, "r");
    try {
      const { size } = await fh.stat();
      if (size < this.offset) Object.assign(this, { offset: 0, rest: Buffer.alloc(0), id: "", last: 0, sum: 0, first: undefined });
      while (this.offset < size) {
        const buf = Buffer.allocUnsafe(Math.min(4 * 1024 * 1024, size - this.offset));
        const { bytesRead } = await fh.read(buf, 0, buf.length, this.offset);
        if (!bytesRead) break;
        this.offset += bytesRead;
        let all = this.rest.length ? Buffer.concat([this.rest, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead);
        for (let nl = all.indexOf(10); nl >= 0; nl = all.indexOf(10)) {
          this.line(all.subarray(0, nl));
          all = all.subarray(nl + 1);
        }
        this.rest = Buffer.from(all);
      }
    } finally {
      await fh.close();
    }
  }

  private line(raw: Buffer) {
    // A row of the app itself, or one with a picture in it (a person's, a result's), has no tokens to count.
    if (raw.length > 2 * 1024 * 1024 || raw.indexOf('"usage":{') < 0 || raw.indexOf('"assistant"') < 0) {
      if (!this.first) this.first = /"timestamp":"([^"]{10,40})"/.exec(raw.toString("latin1", 0, 4000))?.[1];
      return;
    }
    let row: Record<string, unknown> | null = null;
    try {
      row = obj(JSON.parse(raw.toString("utf8")));
    } catch {
      return;
    }
    const m = obj(row?.message);
    const u = obj(m?.usage);
    if (row?.type !== "assistant" || !u) return;
    this.failed = row.isApiErrorMessage === true;
    const n = (k: string) => Number(u[k]) || 0;
    // One answer is some rows (words, calls) with the same id: its last row has its whole count.
    if (str(m!.id) !== this.id) (this.sum += this.last), (this.id = str(m!.id));
    this.last = n("output_tokens");
    const context = n("input_tokens") + n("cache_creation_input_tokens") + n("cache_read_input_tokens");
    if (context) this.context = context;
    if (/^[\w.:-]{3,60}$/.test(str(m!.model))) this.model = str(m!.model);
    this.first ??= str(row.timestamp);
    this.latest = str(row.timestamp) || this.latest;
  }
}
const counts = new Map<string, Count>();
async function countOf(file: string): Promise<Count> {
  let c = counts.get(file);
  if (!c) counts.set(file, (c = new Count(file)));
  for (const [f, x] of counts) if (Date.now() - x.usedAt > 30 * 60_000) counts.delete(f);
  await c.read().catch(() => undefined);
  return c;
}

/** A finished subagent's file does not change: its count is read once. */
const SUB_QUIET_MS = 15 * 60_000;

/** The session and its subagents: who works, on what, with how many tokens, for how long. The newest first. */
export async function readTeam(root: string, id: string, homeDir = os.homedir()): Promise<AgentRow[] | null> {
  const file = fileOf(root, id, undefined, homeDir);
  if (!file) return null;
  await askLive();
  const sid = SESSION.exec(id)![1];
  const main = await countOf(file);
  const mst = fs.statSync(file);
  const { state } = stateOf(sid, lastRow(file, mst));
  const now = readerOf(file).now();
  const row = (c: Count) => ({ wrote: c.wrote, context: c.context, ...(c.model ? { model: c.model } : {}) });
  const title = live.map.get(sid)?.name;
  const rows: AgentRow[] = [{ name: title ? mask(title) : "Claude Code", state, ...(state === "busy" && now.line ? { now: now.line } : {}), ...row(main), ...(now.turnAt ? { from: now.turnAt } : {}), ...(state === "busy" ? {} : { to: main.latest }) }];
  const dir = path.join(path.dirname(file), sid, "subagents");
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => /^agent-[a-z0-9]{6,40}\.jsonl$/.test(n)) : [];
  const subs = await Promise.all(
    names.map(async (n): Promise<AgentRow & { at: number }> => {
      const f = path.join(dir, n);
      const st = fs.statSync(f);
      let meta: Record<string, unknown> | null = null;
      try {
        meta = obj(JSON.parse(fs.readFileSync(f.replace(/\.jsonl$/, ".meta.json"), "utf8")));
      } catch {
        /* an older Claude Code: the file's age says if it works */
      }
      const c = await countOf(f);
      const works = !meta?.finished && !meta?.stoppedByUser && state !== "ended" && Date.now() - st.mtimeMs < SUB_QUIET_MS;
      const line = works ? readerOf(f).now().line : undefined;
      return {
        sub: n.slice(6, -6), name: mask(cut(str(meta?.description) || str(meta?.agentType) || "A subagent", 120)), state: works ? "busy" : "ended", ...(line ? { now: line } : {}), ...row(c),
        ...(c.first ? { from: c.first } : {}), ...(works ? {} : { to: c.latest ?? new Date(st.mtimeMs).toISOString(), ...(c.failed || meta?.stoppedByUser ? { failed: true as const } : {}) }), at: st.mtimeMs,
      };
    }),
  );
  subs.sort((a, b) => (a.state === "busy" ? 0 : 1) - (b.state === "busy" ? 0 : 1) || b.at - a.at);
  return [...rows, ...subs.map(({ at: _at, ...x }) => x)];
}

export function readStream(root: string, id: string, opts: { since?: number; sub?: string; homeDir?: string } = {}): StreamRead | null {
  const file = fileOf(root, id, opts.sub, opts.homeDir ?? os.homedir());
  if (!file) return null;
  void askLive();
  const reader = readerOf(file);
  const r = reader.read(opts.since ?? 0);
  const live = liveOutput(file, SESSION.exec(id)![1], reader.now().running.slice(-40));
  const st = fs.statSync(file);
  const s = opts.sub ? { state: Date.now() - st.mtimeMs < 90_000 ? ("busy" as const) : ("ended" as const) } : stateOf(SESSION.exec(id)![1], lastRow(file, st));
  return { ...r, ...s, ...(s.state === "idle" && reader.stopped ? { stopped: reader.stopped } : {}), ...(Object.keys(live).length ? { live } : {}) };
}

/** One picture of a row: read from the file again, so the stream itself stays small. */
export function picture(root: string, id: string, pic: string, opts: { sub?: string; homeDir?: string } = {}): { type: string; body: Buffer } | null {
  const file = fileOf(root, id, opts.sub, opts.homeDir ?? os.homedir());
  const m = /^(\d{1,12})-(\d{1,9})-(\d)$/.exec(pic);
  if (!file || !m) return null;
  const [off, len, n] = m.slice(1).map(Number);
  if (len > 40 * 1024 * 1024 || off + len > fs.statSync(file).size) return null;
  const buf = Buffer.allocUnsafe(len);
  const fd = fs.openSync(file, "r");
  try {
    fs.readSync(fd, buf, 0, len, off);
  } finally {
    fs.closeSync(fd);
  }
  try {
    const p = rowPictures(obj(JSON.parse(buf.toString("utf8"))) ?? {})[n];
    return p && /^image\/(?:png|jpeg|gif|webp)$/.test(p.type) ? { type: p.type, body: Buffer.from(p.data, "base64") } : null;
  } catch {
    return null;
  }
}
