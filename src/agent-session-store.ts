// Persistent storage for Freym's managed agent tabs, transcripts, and vendor resume IDs.
// Stored outside the git repository in ~/.board/managed-sessions/<projectHash>.json (mode 0600)
// so restarting or updating Freym.app restores every open tab and resumes interrupted agents
// without ever dirtying the project repository.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ProviderId } from "./agent-detect.js";
import type { Stopped, StreamItem } from "./agent-stream.js";
import { canonicalRoot, type PermissionMode } from "./agent-trust.js";
import { boardHome } from "./registry.js";

export type PersistedSessionRole = "board" | "task";

export type StreamSnapshot = {
  items: StreamItem[];
  rev: number;
  model?: string;
  wroteTokens: number;
  contextTokens: number;
  lastAt: string;
  stopped?: Stopped;
};

export type PersistedSessionRecord = {
  id: string;
  provider: ProviderId;
  role: PersistedSessionRole;
  title?: string;
  permissionMode: PermissionMode;
  createdAt: string;
  lastAt: string;
  vendorSessionId?: string;
  model?: string;
  wroteTokens?: number;
  contextTokens?: number;
  wasBusy?: boolean;
  stopped?: Stopped;
  heldCommentIds?: string[];
  items: StreamItem[];
};

export type PersistedProjectSessions = {
  version: 1;
  root: string;
  updatedAt: string;
  sessions: PersistedSessionRecord[];
};

const MAX_PERSISTED_ITEMS = 200;
const MAX_SESSIONS_PER_PROJECT = 24;

function sessionsDir(): string {
  return path.join(boardHome(), "managed-sessions");
}

function projectHash(root: string): string {
  return crypto.createHash("sha256").update(canonicalRoot(root)).digest("hex").slice(0, 16);
}

export function persistedSessionsPath(root: string): string {
  return path.join(sessionsDir(), `${projectHash(root)}.json`);
}

function sanitizeItemsForDisk(items: StreamItem[], markRunningAsError: boolean): StreamItem[] {
  return items.slice(-MAX_PERSISTED_ITEMS).map((it) => {
    if (markRunningAsError && it.kind === "tool" && it.state === "run") {
      return { ...it, state: "error" as const };
    }
    return { ...it };
  });
}

function validProvider(v: unknown): v is ProviderId {
  return v === "claude" || v === "codex" || v === "antigravity";
}

function validRole(v: unknown): v is PersistedSessionRole {
  return v === "board" || v === "task";
}

function validPerm(v: unknown): v is PermissionMode {
  return v === "bypass" || v === "ask";
}

function validStop(v: unknown): Stopped | undefined {
  const s = v as Partial<Stopped> | null | undefined;
  return s && (s.why === "limit" || s.why === "error") && typeof s.text === "string" ? { why: s.why, text: s.text.slice(0, 220) } : undefined;
}

export function readPersistedSessions(root: string): PersistedProjectSessions | null {
  const file = persistedSessionsPath(root);
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    if (!raw || raw.version !== 1 || !Array.isArray(raw.sessions)) return null;
    const canon = canonicalRoot(root);
    if (typeof raw.root === "string" && canonicalRoot(raw.root) !== canon) return null;
    const sessions: PersistedSessionRecord[] = [];
    for (const entry of raw.sessions) {
      if (!entry || typeof entry !== "object") continue;
      const e = entry as Record<string, unknown>;
      if (typeof e.id !== "string" || !e.id.startsWith("managed:")) continue;
      if (!validProvider(e.provider)) continue;
      const role: PersistedSessionRole = validRole(e.role) ? e.role : (/:task_/.test(e.id) ? "task" : "board");
      const permissionMode: PermissionMode = validPerm(e.permissionMode) ? e.permissionMode : "bypass";
      const createdAt = typeof e.createdAt === "string" ? e.createdAt : new Date().toISOString();
      const lastAt = typeof e.lastAt === "string" ? e.lastAt : createdAt;
      const items = Array.isArray(e.items)
        ? (e.items.filter((x) => x && typeof x === "object" && typeof (x as StreamItem).id === "string") as StreamItem[]).slice(-MAX_PERSISTED_ITEMS)
        : [];
      const stopped = validStop(e.stopped);
      sessions.push({
        id: e.id,
        provider: e.provider,
        role,
        ...(typeof e.title === "string" && e.title.trim() ? { title: e.title.trim() } : {}),
        permissionMode,
        createdAt,
        lastAt,
        ...(typeof e.vendorSessionId === "string" && e.vendorSessionId.trim() ? { vendorSessionId: e.vendorSessionId.trim() } : {}),
        ...(typeof e.model === "string" && e.model.trim() ? { model: e.model.trim() } : {}),
        ...(typeof e.wroteTokens === "number" ? { wroteTokens: e.wroteTokens } : {}),
        ...(typeof e.contextTokens === "number" ? { contextTokens: e.contextTokens } : {}),
        ...(e.wasBusy === true ? { wasBusy: true } : {}),
        ...(stopped ? { stopped } : {}),
        ...(Array.isArray(e.heldCommentIds) && e.heldCommentIds.length
          ? { heldCommentIds: e.heldCommentIds.filter((x): x is string => typeof x === "string" && Boolean(x)) }
          : {}),
        items,
      });
    }
    return {
      version: 1,
      root: canon,
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
      sessions: sessions.slice(-MAX_SESSIONS_PER_PROJECT),
    };
  } catch {
    return null;
  }
}

export function writePersistedSessions(
  root: string,
  sessions: PersistedSessionRecord[],
  opts?: { markRunningAsError?: boolean },
): void {
  const file = persistedSessionsPath(root);
  const trimmed = sessions.slice(-MAX_SESSIONS_PER_PROJECT).map((s) => ({
    ...s,
    items: sanitizeItemsForDisk(s.items, Boolean(opts?.markRunningAsError)),
  }));
  if (trimmed.length === 0) {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      /* ignore */
    }
    return;
  }
  const payload: PersistedProjectSessions = {
    version: 1,
    root: canonicalRoot(root),
    updatedAt: new Date().toISOString(),
    sessions: trimmed,
  };
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
  }
}

export function listPersistedProjectRoots(): string[] {
  const dir = sessionsDir();
  if (!fs.existsSync(dir)) return [];
  const roots: string[] = [];
  const seen = new Set<string>();
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".json")) continue;
      try {
        const raw = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as { version?: number; root?: unknown };
        if (raw?.version !== 1 || typeof raw.root !== "string" || !raw.root) continue;
        const canon = canonicalRoot(raw.root);
        if (!seen.has(canon) && fs.existsSync(canon)) {
          seen.add(canon);
          roots.push(canon);
        }
      } catch {
        /* ignore corrupt file */
      }
    }
  } catch {
    /* ignore */
  }
  return roots;
}

/**
 * Compact continuity digest used ONLY as a fallback if the upstream CLI cannot find or load
 * its saved vendorSessionId (for example, if the user deleted local CLI history files).
 */
export function buildResumeFallbackDigest(items: StreamItem[], providerLabel: string): string | undefined {
  const msgs = items
    .filter((it) => (it.kind === "you" || it.kind === "say") && typeof it.text === "string" && it.text.trim().length > 0)
    .slice(-8);
  if (!msgs.length) return undefined;
  const lines: string[] = [];
  let chars = 0;
  for (const m of msgs) {
    const who = m.kind === "you" ? "User" : providerLabel;
    const body = m.text!.replace(/\s+/g, " ").trim().slice(0, 420);
    const line = `- ${who}: ${body}`;
    if (chars + line.length > 2600) break;
    lines.push(line);
    chars += line.length;
  }
  if (!lines.length) return undefined;
  return (
    `[Restored session summary from before Freym restarted — the previous CLI thread could not be resumed directly, so use this for continuity and do not repeat completed work:\n` +
    `${lines.join("\n")}\n]\n\n`
  );
}
