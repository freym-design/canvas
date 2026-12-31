import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { boardPaths, writeJsonAtomic, ensureIgnores } from "./store.js";
import { alive } from "./processes.js";
import type { WatchState } from "./working.js";

/** A watch writes its record this often. */
export const WATCH_BEAT_MS = Number(process.env.BOARD_WATCH_BEAT_MS) || 30_000;
/** A record older than this does not count (a watch that hangs, or a pid used again). */
export const WATCH_STALE_MS = Number(process.env.BOARD_WATCH_STALE_MS) || 90_000;

/** A one-check record counts this long after the check (the loop checks every 2 min). */
export const CHECK_FRESH_MS = Number(process.env.BOARD_WATCH_CHECK_MS) || 10 * 60_000;

export type WatchRecord = {
  /** "check": one `freym watch --once`; none: a running watch. */
  kind?: "check";
  pid: number;
  /** The agent process that runs the watch (none in a plain terminal). */
  agentPid?: number;
  since: string;
  at: string;
  /** `--page P`: this watch takes the comments of that page only. */
  page?: string;
  /** The agent that runs it, for the canvas («Claude Code», «Codex», «Antigravity», …); none in a plain terminal. */
  agent?: string;
  /** The agent session/thread id (e.g. CODEX_THREAD_ID). */
  session?: string;
};

/** What the board server sends as `watch` in /events: who takes comments, and the newest watch's agent & model. */
export type WatchEvent = WatchState & { agent?: string; model?: string };

/** The agent's name the canvas shows, from agentSession's kind. */
export function agentName(kind: string): string | undefined {
  switch (kind) {
    case "claude":
      return "Claude Code";
    case "codex":
      return "Codex";
    case "antigravity":
      return "Antigravity";
    case "gemini":
      return "Gemini CLI";
    case "cursor":
      return "Cursor";
    default:
      return undefined;
  }
}

export const watchesDir = (root: string) => path.join(boardPaths(root).dir, "watches");
const recordFile = (root: string, pid: number) => path.join(watchesDir(root), `${pid}.json`);

/**
 * The watch of this process: writes its record now and every WATCH_BEAT_MS, removes it when the process
 * ends (a signal ends the process after that, as it would with no handler). Returns the stop.
 */
export function startWatchSignal(root: string, opts: { page?: string; agentPid?: number; agent?: string; session?: string } = {}): () => void {
  ensureIgnores(root);
  const since = new Date().toISOString();
  const file = recordFile(root, process.pid);
  const beat = () => {
    try {
      fs.mkdirSync(watchesDir(root), { recursive: true });
      const rec: WatchRecord = {
        pid: process.pid,
        ...(opts.agentPid ? { agentPid: opts.agentPid } : {}),
        since,
        at: new Date().toISOString(),
        ...(opts.page !== undefined ? { page: opts.page } : {}),
        ...(opts.agent ? { agent: opts.agent } : {}),
        ...(opts.session ? { session: opts.session.slice(0, 120) } : {}),
      };
      writeJsonAtomic(file, rec);
    } catch {
      /* a full disk, a removed .board: the next beat tries again */
    }
  };
  beat();
  const timer = setInterval(beat, WATCH_BEAT_MS);
  timer.unref();
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    try {
      fs.unlinkSync(file);
    } catch {
      /* gone already */
    }
  };
  process.on("exit", stop);
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.once(sig, () => {
      stop();
      process.exit(128 + (os.constants.signals[sig] ?? 0));
    });
  return stop;
}

const checkFile = (root: string, key: string) => path.join(watchesDir(root), `check-${key}.json`);
/** One file per agent session and page: the same loop writes the same file again. */
const checkKey = (session: string, page?: string) => crypto.createHash("sha1").update(`${session}\0${page ?? ""}`).digest("hex").slice(0, 16);

/**
 * One check (`freym watch --once`): writes its record and returns the time of the previous check of this
 * session and page (none on the first one) and the start of this loop (its first check, or now).
 * `session` names the agent session (any stable string).
 */
export function recordCheck(root: string, opts: { session: string; sessionId?: string; page?: string; agent?: string }, now = Date.now()): { prev?: string; since: string } {
  ensureIgnores(root);
  const file = checkFile(root, checkKey(opts.session, opts.page));
  let prev: string | undefined;
  let since = new Date(now).toISOString();
  try {
    const old = JSON.parse(fs.readFileSync(file, "utf8")) as WatchRecord;
    // An expired record is a new start: its loop stopped and the canvas said so.
    if (typeof old.at === "string" && now - Date.parse(old.at) < CHECK_FRESH_MS) {
      prev = old.at;
      if (typeof old.since === "string") since = old.since;
    }
  } catch {
    /* the first check */
  }
  try {
    fs.mkdirSync(watchesDir(root), { recursive: true });
    const rec: WatchRecord = {
      kind: "check",
      pid: process.pid,
      since,
      at: new Date(now).toISOString(),
      ...(opts.page !== undefined ? { page: opts.page } : {}),
      ...(opts.agent ? { agent: opts.agent } : {}),
      ...(opts.sessionId ? { session: opts.sessionId.slice(0, 120) } : {}),
    };
    writeJsonAtomic(file, rec);
  } catch {
    /* a full disk, a removed .board: the canvas says «no agent» until the next check */
  }
  return { ...(prev ? { prev } : {}), since };
}

/** The one-check records that count now (under CHECK_FRESH_MS old). Removes the expired ones. */
export function readChecks(root: string, now = Date.now()): WatchRecord[] {
  const dir = watchesDir(root);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: WatchRecord[] = [];
  for (const name of names) {
    if (!/^check-[0-9a-f]{16}\.json$/.test(name)) continue;
    let rec: WatchRecord;
    try {
      rec = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
    } catch {
      continue; // half written: the next read
    }
    const at = Date.parse(rec?.at);
    if (!rec || rec.kind !== "check" || !Number.isFinite(at)) continue;
    if (now - at >= CHECK_FRESH_MS) {
      try {
        fs.unlinkSync(path.join(dir, name));
      } catch {
        /* gone already */
      }
      continue;
    }
    out.push({
      kind: "check",
      pid: typeof rec.pid === "number" ? rec.pid : 0,
      since: typeof rec.since === "string" ? rec.since : rec.at,
      at: rec.at,
      ...(typeof rec.page === "string" ? { page: rec.page } : {}),
      ...(typeof rec.agent === "string" && rec.agent ? { agent: rec.agent.slice(0, 40) } : {}),
      ...(typeof rec.session === "string" && rec.session ? { session: rec.session.slice(0, 120) } : {}),
    });
  }
  return out;
}

/** The watches that count now (see the head of this file). Removes the records of ended processes. */
export function readWatches(root: string, now = Date.now()): WatchRecord[] {
  const dir = watchesDir(root);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: WatchRecord[] = [];
  for (const name of names) {
    const m = /^(\d+)\.json$/.exec(name);
    if (!m) continue;
    const pid = Number(m[1]);
    if (!alive(pid)) {
      try {
        fs.unlinkSync(path.join(dir, name));
      } catch {
        /* gone already */
      }
      continue;
    }
    let rec: WatchRecord;
    try {
      rec = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
    } catch {
      continue;
    }
    if (!rec || rec.pid !== pid || typeof rec.at !== "string") continue;
    const at = Date.parse(rec.at);
    if (!Number.isFinite(at) || now - at >= WATCH_STALE_MS) continue;
    if (typeof rec.agentPid === "number" && !alive(rec.agentPid)) continue;
    out.push({
      pid,
      ...(rec.agentPid ? { agentPid: rec.agentPid } : {}),
      since: rec.since,
      at: rec.at,
      ...(typeof rec.page === "string" ? { page: rec.page } : {}),
      ...(typeof rec.agent === "string" && rec.agent ? { agent: rec.agent.slice(0, 40) } : {}),
      ...(typeof rec.session === "string" && rec.session ? { session: rec.session.slice(0, 120) } : {}),
    });
  }
  return out;
}


/** Format raw provider model IDs into concise human-readable labels for the canvas picker. */
export function formatWatchModel(raw: string): string {
  const s = raw.trim();
  if (!s) return "";
  const claude = /^claude-(opus|sonnet|haiku)-(\d+)(?:-(\d+))?/i.exec(s);
  if (claude) {
    const fam = claude[1][0].toUpperCase() + claude[1].slice(1).toLowerCase();
    return claude[3] ? `${fam} ${claude[2]}.${claude[3]}` : `${fam} ${claude[2]}`;
  }
  const gpt = /^gpt-([\d.]+)(?:-(codex|mini|nano|turbo))?/i.exec(s);
  if (gpt) {
    const suffix = gpt[2] ? ` ${gpt[2][0].toUpperCase() + gpt[2].slice(1).toLowerCase()}` : "";
    return `GPT-${gpt[1]}${suffix}`;
  }
  const gemini = /^gemini-([\d.]+)-(pro|flash(?:-lite)?)/i.exec(s);
  if (gemini) {
    const tier = gemini[2].split("-").map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");
    return `Gemini ${gemini[1]} ${tier}`;
  }
  return s.slice(0, 28);
}

const watchModelCache = new Map<string, { checkedAt: number; mtimeMs: number; file: string; model?: string }>();

function readTailText(file: string, maxBytes = 64 * 1024): string {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, maxBytes);
    const buf = Buffer.allocUnsafe(len);
    fs.readSync(fd, buf, 0, len, Math.max(0, size - len));
    return buf.toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function findClaudeSessionFile(root: string, session: string): string | null {
  if (!/^[a-zA-Z0-9._-]{8,120}$/.test(session)) return null;
  const base = path.join(os.homedir(), ".claude", "projects");
  const encoded = path.resolve(root).replace(/[^a-zA-Z0-9-]/g, "-");
  const direct = path.join(base, encoded, `${session}.jsonl`);
  if (fs.existsSync(direct)) return direct;
  try {
    for (const d of fs.readdirSync(base)) {
      const candidate = path.join(base, d, `${session}.jsonl`);
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch {
    /* ignore */
  }
  return null;
}

function findCodexSessionFile(session: string): string | null {
  if (!/^[a-zA-Z0-9._-]{8,120}$/.test(session)) return null;
  const base = path.join(os.homedir(), ".codex", "sessions");
  try {
    const years = fs.readdirSync(base).sort().reverse().slice(0, 2);
    for (const y of years) {
      const yDir = path.join(base, y);
      const months = fs.readdirSync(yDir).sort().reverse().slice(0, 3);
      for (const m of months) {
        const mDir = path.join(yDir, m);
        const days = fs.readdirSync(mDir).sort().reverse().slice(0, 7);
        for (const d of days) {
          const dDir = path.join(mDir, d);
          for (const f of fs.readdirSync(dDir)) {
            if (f.includes(session) && f.endsWith(".jsonl")) return path.join(dDir, f);
          }
        }
      }
    }
  } catch {
    /* ignore */
  }
  return null;
}

function detectWatchModel(root: string, agent?: string, session?: string, now = Date.now()): string | undefined {
  if (!agent || !session) return undefined;
  const cacheKey = `${agent}:${session}`;
  const cached = watchModelCache.get(cacheKey);
  if (cached && now - cached.checkedAt < 10_000) return cached.model;
  let file = cached?.file && fs.existsSync(cached.file) ? cached.file : null;
  if (!file) {
    if (agent === "Claude Code") file = findClaudeSessionFile(root, session);
    else if (agent === "Codex") file = findCodexSessionFile(session);
  }
  if (!file) {
    watchModelCache.set(cacheKey, { checkedAt: now, mtimeMs: 0, file: "", model: undefined });
    return undefined;
  }
  try {
    const st = fs.statSync(file);
    if (cached && cached.file === file && cached.mtimeMs === st.mtimeMs) {
      cached.checkedAt = now;
      return cached.model;
    }
    const tail = readTailText(file, 64 * 1024);
    let lastRaw = "";
    const re = /"model"\s*:\s*"([^"]+)"/g;
    for (let m = re.exec(tail); m; m = re.exec(tail)) {
      if (m[1] && m[1] !== "<synthetic>") lastRaw = m[1];
    }
    const model = lastRaw ? formatWatchModel(lastRaw) : undefined;
    watchModelCache.set(cacheKey, { checkedAt: now, mtimeMs: st.mtimeMs, file, model });
    return model;
  } catch {
    return undefined;
  }
}

/** Who takes the comments now: a watch of every page, else the pages of `--page` watches. */
export function watchState(root: string, now = Date.now()): WatchEvent {
  const recs = [...readWatches(root, now), ...readChecks(root, now)];
  const all = recs.some((r) => r.page === undefined);
  // The newest watch that names its agent (the canvas shows `comment.agent` first, else this).
  const best = [...recs].filter((r) => r.agent).sort((a, b) => Date.parse(b.since) - Date.parse(a.since))[0];
  const agent = best?.agent;
  const model = detectWatchModel(root, agent, best?.session, now);
  return {
    all,
    pages: all ? [] : [...new Set(recs.map((r) => r.page!))].sort(),
    ...(agent ? { agent } : {}),
    ...(model ? { model } : {}),
  };
}
