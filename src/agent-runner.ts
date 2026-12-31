import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import { listSessions as listExternalSessions, mask, readStream as readExternalStream, stopOf, type AgentRow, type SessionInfo, type SessionState, type Stopped, type StreamItem, type StreamRead } from "./agent-stream.js";
import { AGENT_HELP_CORE } from "./agent-help.js";
import { formatBoardKitPrompt, formatPageKitPrompt } from "./board-kit.js";
import { readBoardShared } from "./store.js";
import { isTaskFile } from "./taskpics.js";
import { readComments, type Comment } from "./comments.js";
import { holdComments, releaseDeadHolds, type Lead } from "./holds.js";
import { readWatches, readChecks } from "./watches.js";
import {
  cleanAgentEnv,
  detectProviders,
  getCachedCatalog,
  PROVIDER_LABELS,
  resolveProviderBin,
  stopAllDetectProcesses,
  type ProviderId,
  type RateLimitInfo,
} from "./agent-detect.js";
import { resolveProviderPref, withSavedModelOption } from "./agent-prefs.js";
import { canonicalRoot, getTrust, isTrusted, type PermissionMode } from "./agent-trust.js";
import {
  buildResumeFallbackDigest,
  listPersistedProjectRoots,
  readPersistedSessions,
  writePersistedSessions,
  type PersistedSessionRecord,
  type StreamSnapshot,
} from "./agent-session-store.js";
import { ClaudeAdapter } from "./adapters/claude.js";
import { CodexAdapter } from "./adapters/codex.js";
import { AntigravityAdapter } from "./adapters/antigravity.js";

const MAX_ITEMS = 400;
const TEXT_MAX = 6000;
const DETAIL_MAX = 3000;
const OUT_MAX = 2400;
const BOARD_ID = /\b[nct]_[0-9a-f]{6}\b/g;
const BOARD_COMMAND = /(?:(?:^|[;&|(\n]\s*)(?:freym|board)|\bcli\.js)\s+(?:add|link|reply|hold|progress|note|accept|rm|move|set|title|text|settings)\b/;

export const cut = (s: string, max: number) => (s.length > max ? s.slice(0, max).trimEnd() + "\n…" : s);
export const extractBoardIds = (...texts: string[]) => [...new Set(texts.flatMap((t) => t.match(BOARD_ID) ?? []))].slice(0, 8);
export const isBoardCommand = (cmd: string) => BOARD_COMMAND.test(cmd);

/** Kill a detached child process group cleanly so sub-processes never orphan. */
export function killProcessGroup(child: ChildProcess | null | undefined, sig: NodeJS.Signals = "SIGTERM"): void {
  if (!child) return;
  try {
    if (child.pid && process.platform !== "win32") process.kill(-child.pid, sig);
    else child.kill(sig);
  } catch {
    try { child.kill(sig); } catch { /* gone */ }
  }
}

/** Shared in-memory stream buffer producing the exact StreamItem/StreamRead shape ui/AgentPanel.tsx expects. */
export class StreamBuffer {
  private items: StreamItem[] = [];
  private byId = new Map<string, StreamItem>();
  private liveMap = new Map<string, string>();
  rev = 0;
  private current: SessionState = "idle";
  /** Why the last turn did not finish (`stop`). A new turn clears it, whatever started that turn. */
  stopped?: Stopped;
  waitingFor?: string;
  model?: string;
  wroteTokens = 0;
  contextTokens = 0;
  turnStartedAt?: string;
  lastAt = new Date().toISOString();
  failed = false;

  get state(): SessionState {
    return this.current;
  }
  set state(s: SessionState) {
    if (s === "busy") this.stopped = undefined;
    this.current = s;
  }

  /** A turn is open: the agent works, or it waits for an answer in the middle of its work. */
  get working(): boolean {
    return this.current === "busy" || this.current === "waiting";
  }

  /** The turn ended before its work was done: a limit or an error. The words go in the talk too, with `id`. */
  stop(text: string, opts: { code?: string; id?: string; state?: SessionState } = {}): void {
    this.failed = true;
    this.waitingFor = undefined;
    this.state = opts.state ?? "idle";
    this.stopped = stopOf(text, opts.code);
    if (opts.id) this.push({ id: opts.id, at: new Date().toISOString(), kind: "note", text: cut(mask(text), 1200) });
  }

  push(item: Omit<StreamItem, "rev">): StreamItem {
    const it: StreamItem = { ...item, rev: ++this.rev };
    this.items.push(it);
    this.byId.set(it.id, it);
    this.lastAt = it.at;
    if (this.items.length > MAX_ITEMS) {
      const dropped = this.items.splice(0, this.items.length - MAX_ITEMS);
      for (const d of dropped) this.byId.delete(d.id);
    }
    return it;
  }

  upsert(id: string, create: () => Omit<StreamItem, "rev">, update: (it: StreamItem) => void): StreamItem {
    const existing = this.byId.get(id);
    if (!existing) return this.push(create());
    update(existing);
    existing.rev = ++this.rev;
    this.lastAt = new Date().toISOString();
    return existing;
  }

  appendText(id: string, kind: "say" | "think", delta: string): StreamItem {
    const clean = mask(delta);
    return this.upsert(
      id,
      () => ({ id, at: new Date().toISOString(), kind, text: cut(clean, TEXT_MAX) }),
      (it) => {
        it.text = cut((it.text ?? "") + clean, TEXT_MAX);
      },
    );
  }

  get(id: string): StreamItem | undefined {
    return this.byId.get(id);
  }

  finishRunning(finalState: "ok" | "error" = "ok"): void {
    for (const it of this.items) {
      if (it.kind === "tool" && it.state === "run") {
        it.state = finalState;
        it.ms = Math.max(0, Date.now() - Date.parse(it.at)) || undefined;
        it.rev = ++this.rev;
      }
    }
    this.liveMap.clear();
  }

  setLive(itemId: string, text: string): void {
    const lines = mask(text)
      .split(/\r?\n/)
      .map((l) => l.trimEnd().slice(0, 240))
      .filter((l) => l.trim())
      .slice(-8)
      .join("\n");
    if (lines) this.liveMap.set(itemId, lines);
    else this.liveMap.delete(itemId);
  }

  clearLive(itemId: string): void {
    this.liveMap.delete(itemId);
  }

  read(since = 0): StreamRead {
    const reset = since <= 0 || since > this.rev;
    const live = this.liveMap.size ? Object.fromEntries(this.liveMap) : undefined;
    return {
      rev: this.rev,
      reset,
      items: reset ? this.items.map((x) => ({ ...x })) : this.items.filter((i) => i.rev > since).map((x) => ({ ...x })),
      state: this.state,
      ...(this.waitingFor ? { waitingFor: this.waitingFor } : {}),
      ...(this.stopped ? { stopped: this.stopped } : {}),
      ...(live ? { live } : {}),
    };
  }

  nowLine(): string | undefined {
    for (let i = this.items.length - 1; i >= 0; i--) {
      const it = this.items[i];
      if (it.kind === "tool" || it.kind === "say") {
        const s = it.kind === "say" ? it.text?.split("\n")[0] : it.text;
        return s?.slice(0, 160);
      }
    }
    return undefined;
  }

  teamRow(label: string): AgentRow {
    const now = this.state === "busy" ? this.nowLine() : undefined;
    return {
      name: label,
      ...(this.model ? { model: this.model } : {}),
      state: this.state,
      ...(now ? { now } : {}),
      wrote: this.wroteTokens,
      context: this.contextTokens,
      ...(this.turnStartedAt ? { from: this.turnStartedAt } : {}),
      ...(this.state === "busy" ? {} : { to: this.lastAt }),
      ...(this.failed ? { failed: true as const } : {}),
    };
  }

  exportSnapshot(): StreamSnapshot {
    return {
      items: this.items.map((x) => ({ ...x })),
      rev: this.rev,
      ...(this.model ? { model: this.model } : {}),
      wroteTokens: this.wroteTokens,
      contextTokens: this.contextTokens,
      lastAt: this.lastAt,
      ...(this.stopped ? { stopped: this.stopped } : {}),
    };
  }

  hydrate(snap: StreamSnapshot): void {
    this.items = [];
    this.byId.clear();
    this.liveMap.clear();
    let maxRev = snap.rev || 0;
    for (const raw of snap.items.slice(-MAX_ITEMS)) {
      const it: StreamItem = raw.kind === "tool" && raw.state === "run" ? { ...raw, state: "error" } : { ...raw };
      if (!it.rev) it.rev = ++maxRev;
      else if (it.rev > maxRev) maxRev = it.rev;
      this.items.push(it);
      this.byId.set(it.id, it);
    }
    this.rev = Math.max(maxRev, this.items.length);
    if (snap.model) this.model = snap.model;
    this.wroteTokens = snap.wroteTokens || 0;
    this.contextTokens = snap.contextTokens || 0;
    if (snap.lastAt) this.lastAt = snap.lastAt;
    this.state = "idle";
    this.stopped = snap.stopped;
    this.failed = Boolean(snap.stopped);
    this.waitingFor = undefined;
  }
}

export type ApprovalDecision = "allow" | "allow_session" | "deny";

export type PendingApproval = {
  id: string;
  sessionId: string;
  provider: ProviderId;
  tool: string;
  summary: string;
  detail?: string;
  allowSession?: boolean;
  createdAt: string;
};

export type PendingQuestion = {
  id: string;
  sessionId: string;
  provider: ProviderId;
  questions: { q: string; options: string[] }[];
  createdAt: string;
};

export type AdapterCallbacks = {
  onApprovalRequest: (req: Omit<PendingApproval, "id" | "createdAt">, resolve: (decision: ApprovalDecision, reason?: string) => void) => string;
  onApprovalClear: (id: string) => void;
  onQuestionRequest: (req: Omit<PendingQuestion, "id" | "createdAt">, resolve: (answers: Record<string, string>) => void) => string;
  onQuestionClear: (id: string) => void;
  onRateLimit: (info: RateLimitInfo) => void;
  onStateChange: () => void;
  onSessionId?: (vendorSessionId: string) => void;
  log: (msg: string) => void;
};

export type AdapterStartOpts = {
  root: string;
  bin: string;
  permissionMode: PermissionMode;
  systemPrompt: string;
  env: NodeJS.ProcessEnv;
  serverPort?: number;
  hookToken?: string;
  model?: string;
  effort?: string;
  /** Upstream CLI conversation/thread ID to natively resume across Freym restarts. */
  resumeSessionId?: string;
  /** Pre-existing StreamBuffer state to hydrate seamlessly without resetting the UI transcript. */
  initialSnapshot?: StreamSnapshot;
  /** Compact fallback digest used ONLY if the upstream CLI cannot locate resumeSessionId. */
  fallbackContext?: string;
};

export type TurnInput = {
  text: string;
  displayText?: string;
  commentIds?: string[];
  nodeIds?: string[];
  imagePaths?: string[];
  /** Optional subtle system marker shown in the stream when context was handed off from another provider's session. */
  handoffNote?: string;
  /** If set, displays a compact system note instead of a user bubble (used for automatic resume after restart). */
  systemNote?: string;
};

export interface AgentAdapter {
  readonly id: string;
  readonly provider: ProviderId;
  readonly root: string;
  readonly permissionMode: PermissionMode;
  readonly pid?: number;
  readonly dormant?: boolean;
  start(opts: AdapterStartOpts): Promise<void>;
  configure(opts: { model?: string; effort?: string }): Promise<void>;
  sendTurn(input: TurnInput): Promise<void>;
  interrupt(opts?: { silent?: boolean; note?: string }): Promise<void>;
  close(): Promise<void>;
  getState(): SessionState;
  getWaitingFor(): string | undefined;
  getStopped(): Stopped | undefined;
  getLastAt(): string;
  getStream(since: number, sub?: string): StreamRead;
  getTeam(): AgentRow[];
  getRateLimit(): RateLimitInfo | undefined;
  getVendorSessionId(): string | undefined;
  exportSnapshot(): StreamSnapshot;
}

/**
 * Lightweight hydrated placeholder for an idle session restored from disk after Freym restarts.
 * Keeps the tab, transcript, and vendor resume ID immediately visible in the sidebar with zero
 * child processes spawned until the user sends a follow-up (or auto-resume wakes it).
 */
class DormantAdapter implements AgentAdapter {
  readonly dormant = true as const;
  private stream = new StreamBuffer();
  private closed = false;
  private vendorSessionId?: string;
  private noteSeq = 0;

  constructor(
    readonly id: string,
    readonly provider: ProviderId,
    readonly root: string,
    readonly permissionMode: PermissionMode,
    rec: PersistedSessionRecord,
  ) {
    this.vendorSessionId = rec.vendorSessionId;
    this.stream.hydrate({
      items: rec.items,
      rev: rec.items.reduce((m, it) => Math.max(m, it.rev || 0), rec.items.length),
      model: rec.model,
      wroteTokens: rec.wroteTokens ?? 0,
      contextTokens: rec.contextTokens ?? 0,
      lastAt: rec.lastAt,
      stopped: rec.stopped,
    });
    this.noteSeq = this.stream.rev + 10;
  }

  pushNote(text: string): void {
    this.stream.push({ id: `restore-${++this.noteSeq}`, at: new Date().toISOString(), kind: "note", text });
  }

  async start(): Promise<void> {}
  async configure(): Promise<void> {}
  async sendTurn(): Promise<void> {
    throw new Error("DormantAdapter must be woken before sending a turn");
  }
  async interrupt(): Promise<void> {}
  async close(): Promise<void> {
    this.closed = true;
    this.stream.state = "ended";
  }
  getState(): SessionState { return this.closed ? "ended" : "idle"; }
  getWaitingFor(): string | undefined { return undefined; }
  getStopped(): Stopped | undefined { return this.stream.stopped; }
  getLastAt(): string { return this.stream.lastAt; }
  getStream(since: number): StreamRead { return this.stream.read(since); }
  getTeam(): AgentRow[] { return [this.stream.teamRow(PROVIDER_LABELS[this.provider])]; }
  getRateLimit(): RateLimitInfo | undefined { return undefined; }
  getVendorSessionId(): string | undefined { return this.vendorSessionId; }
  exportSnapshot(): StreamSnapshot { return this.stream.exportSnapshot(); }
}

export type ManagedSessionRole = "board" | "task";

export type ManagedSessionInfo = SessionInfo & {
  managed: true;
  provider: ProviderId;
  role: ManagedSessionRole;
  createdAt?: string;
  permissionMode: PermissionMode;
  rateLimit?: RateLimitInfo;
};

export type CreateSessionResult =
  | { ok: true; session: ManagedSessionInfo }
  | { ok: false; needsTrust?: true; needsInstall?: true; needsLogin?: true; provider: ProviderId; error: string };

export type DispatchResult =
  | { ok: true; sessionId: string; provider: ProviderId; held: string[]; role?: ManagedSessionRole }
  | { ok: false; needsTrust?: true; needsInstall?: true; needsLogin?: true; provider: ProviderId; error: string };

/** Build concise board system instructions for Freym-launched agents. */
export function buildBoardSystemPrompt(root: string, role: ManagedSessionRole = "board"): string {
  const board = (() => {
    try { return readBoardShared(root); } catch { return null; }
  })();
  const pages = board?.pages.filter((p) => !p.archived).map((p) => `${p.title} (${p.id})`).join(", ") || "none yet";
  const kitPrompt = formatBoardKitPrompt(root);
  if (role === "task") {
    return [
      AGENT_HELP_CORE,
      "",
      "### Focused task session (isolated from board comments)",
      "- You were started by the user as a dedicated, isolated task session inside this project folder.",
      "- Board comments and pins go to the separate Board session and will NOT interrupt this conversation. Do NOT run `freym watch`.",
      `- Active pages on this board: ${pages}.`,
      "- Focus strictly on the user's messages in this thread. If the user selects or mentions board nodes, inspect their files and use `freym` CLI when updating the board.",
      ...(kitPrompt ? ["", kitPrompt] : []),
    ].join("\n");
  }
  return [
    AGENT_HELP_CORE,
    "",
    "### Direct mode — Board lane (launched by freym)",
    "- You are the dedicated Board session for this project folder: pins, comments, and quick board tasks arrive directly as your user messages. Do NOT run `freym watch`.",
    `- Active pages on this board: ${pages}.`,
    "- For every comment or task id (`c_...`, `t_...`) given in a message: post brief `freym progress <id> \"...\"` lines on longer work, save changes to the board files, and finish with `freym reply <id> \"...\"` plus clickable `freym link <node-id>` links.",
    "- If you need clarification from the user, put it on the board with `freym reply <id> --keep-open \"...?\"`.",
    ...(kitPrompt ? ["", kitPrompt] : []),
  ].join("\n");
}

/** Formats board comments/tasks into a rich prompt line matching `freym watch` context. */
export function formatCommentsPrompt(root: string, comments: Comment[]): { text: string; displayText: string; imagePaths: string[] } {
  const board = (() => {
    try { return readBoardShared(root); } catch { return { pages: [], nodes: [] }; }
  })();
  const pageTitle = new Map(board.pages.map((p) => [p.id, p.title]));
  const nodeById = new Map(board.nodes.map((n) => [n.id, n]));
  const lines: string[] = [];
  const imagePaths: string[] = [];
  const pageIds = new Set<string>();

  for (const c of comments) {
    const pid = c.page ?? (c.nodeId ? nodeById.get(c.nodeId)?.page : undefined);
    if (pid) pageIds.add(pid);
    const cleanText = c.text.replace(/\s*\n\s*/g, " ⏎ ");
    const ctxDir = path.join(root, ".board", "context", c.id);
    const crop = path.join(ctxDir, "crop.png");
    const mark = path.join(ctxDir, "mark.png");
    const stateHtml = path.join(ctxDir, "state.html");

    if (c.kind === "task") {
      const pName = pageTitle.get(c.page ?? "") ?? c.page ?? "board";
      const targetNodes = (c.nodes ?? []).map((nid) => nodeById.get(nid)).filter(Boolean);
      const names = targetNodes.map((n) => `@${(n!.title || n!.id).replace(/\s+/g, " ")} ${n!.id}`).join(", ");
      const files = targetNodes.map((n) => n!.src).filter(Boolean);
      const where = targetNodes.length ? `task on ${targetNodes.length} node${targetNodes.length === 1 ? "" : "s"} (${names}) on page "${pName}"` : `task on page "${pName}"`;
      const extras: string[] = [];
      if (files.length) extras.push(`files: ${files.join(", ")}`);
      if (c.pictures?.length) {
        for (const p of c.pictures) {
          const fp = path.join(ctxDir, p);
          if (fs.existsSync(fp)) imagePaths.push(fp);
          extras.push(`picture: .board/context/${c.id}/${p}`);
        }
      }
      if (c.files?.length) {
        for (const f of c.files) extras.push(`file: .board/context/${c.id}/${f}`);
      }
      if (fs.existsSync(crop)) {
        imagePaths.push(crop);
        extras.push(`drawing: .board/context/${c.id}/crop.png`);
      }
      lines.push(`${c.id}  ${where}: ${cleanText}${extras.length ? ` · ${extras.join(" · ")}` : ""}`);
    } else if (c.nodeId) {
      const node = nodeById.get(c.nodeId);
      const title = node?.title || c.nodeId;
      const src = node?.src || "";
      const extras: string[] = [];
      if (c.pin) extras.push(`pin: x ${Math.round(c.pin.x)} y ${Math.round(c.pin.y)}`);
      if (fs.existsSync(crop)) {
        imagePaths.push(crop);
        extras.push(`context: .board/context/${c.id}/crop.png${fs.existsSync(mark) ? ` (wider: .board/context/${c.id}/mark.png)` : ""}`);
      }
      if (fs.existsSync(stateHtml)) extras.push(`dom: .board/context/${c.id}/state.html`);
      lines.push(`${c.id}  on "${title}" (${src ? `${src}, ` : ""}node ${c.nodeId}): ${cleanText}${extras.length ? ` · ${extras.join(" · ")}` : ""}`);
    } else {
      const pName = pageTitle.get(c.page ?? "") ?? c.page ?? "board";
      const extras: string[] = [];
      if (c.pin) extras.push(`at x ${Math.round(c.pin.x)} y ${Math.round(c.pin.y)}`);
      if (fs.existsSync(crop)) {
        imagePaths.push(crop);
        extras.push(`drawing: .board/context/${c.id}/crop.png`);
      }
      lines.push(`${c.id}  on the canvas (page "${pName}"${extras.length ? `, ${extras.join(", ")}` : ""}): ${cleanText}`);
    }
  }

  const pageHints: string[] = [];
  for (const pid of pageIds) {
    const hint = formatPageKitPrompt(root, pid);
    if (hint) {
      const pName = pageTitle.get(pid) ?? pid;
      pageHints.push(`[Page context for "${pName}" (${pid})]\n${hint}`);
    }
  }
  const displayText = comments.map((c) => c.text.trim()).filter(Boolean).join("\n") || "(drawing)";
  const header = comments.length > 1 ? `Board batch (${comments.length} items — answer each with freym reply):\n` : "";
  const body = `${header}${lines.join("\n")}`;
  const fullText = pageHints.length ? `${pageHints.join("\n\n")}\n\n${body}` : body;
  return { text: fullText, displayText, imagePaths: [...new Set(imagePaths)] };
}

type ApprovalSlot = {
  info: PendingApproval;
  resolve: (decision: ApprovalDecision, reason?: string) => void;
};

type QuestionSlot = {
  info: PendingQuestion;
  resolve: (answers: Record<string, string>) => void;
};

type HookBridgeSlot = {
  sessionId: string;
  provider: ProviderId;
  root: string;
};

/** Whether any external `freym watch` / check / grace record is currently active on this project. */
export function hasExternalWatch(root: string): boolean {
  return readWatches(root).length > 0 || readChecks(root).length > 0;
}

type SessionMeta = {
  role: ManagedSessionRole;
  title?: string;
  createdAt: string;
};

/** Derive a concise tab title from a task session's first prompt. */
function deriveTaskTitle(raw: string): string | undefined {
  const clean = raw
    .replace(/^@(?:claude|codex|agy|antigravity)\b[\s,:;-]*/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return undefined;
  return clean.length > 36 ? clean.slice(0, 35).trimEnd() + "…" : clean;
}

/** Format an isolated task-tab turn with optional selected board nodes and attachments. */
function formatTaskTurnPrompt(
  root: string,
  text: string,
  opts?: { page?: string; nodes?: string[]; pictures?: string[]; files?: string[] },
): { prompt: string; displayText: string; nodeIds: string[] } {
  const clean = text.trim();
  const nodeIds = (opts?.nodes ?? []).filter(Boolean);
  const extras: string[] = [];
  if (nodeIds.length || opts?.page) {
    const board = (() => {
      try { return readBoardShared(root); } catch { return { pages: [], nodes: [] }; }
    })();
    const pageTitle = opts?.page ? (board.pages.find((p) => p.id === opts.page)?.title ?? opts.page) : undefined;
    const nodeById = new Map(board.nodes.map((n) => [n.id, n]));
    const picked = nodeIds.map((nid) => nodeById.get(nid)).filter(Boolean);
    if (picked.length) {
      const desc = picked.map((n) => `@${(n!.title || n!.id).replace(/\s+/g, " ")} (${n!.id}${n!.src ? `, ${n!.src}` : ""})`).join(", ");
      extras.push(`Selected board nodes${pageTitle ? ` on page "${pageTitle}"` : ""}: ${desc}`);
    } else if (pageTitle) {
      extras.push(`Current board page: "${pageTitle}"`);
    }
  }
  for (const p of opts?.pictures ?? []) if (isTaskFile(p)) extras.push(`Attached picture: .board/context/pasted/${p}`);
  for (const f of opts?.files ?? []) if (isTaskFile(f)) extras.push(`Attached file: .board/context/pasted/${f}`);
  const scopedHint = opts?.page ? formatPageKitPrompt(root, opts.page) : "";
  const ctxPrefix = [scopedHint, extras.length ? `[${extras.join(" · ")}]` : ""].filter(Boolean).join("\n\n");
  const prompt = ctxPrefix ? `${ctxPrefix}\n\n${clean || "(see attached context)"}` : clean;
  return { prompt, displayText: clean || "(attached context)", nodeIds };
}

export class AgentRunner {
  private adapters = new Map<string, AgentAdapter>(); // sessionId -> adapter (live or dormant)
  private meta = new Map<string, SessionMeta>(); // sessionId -> { role, title, createdAt }
  private byProjectProvider = new Map<string, string>(); // `${rootKey}:${provider}` -> board sessionId ONLY
  private lastHandoffAt = new Map<string, string>(); // `${rootKey}:${provider}` -> latest handed-off ISO timestamp
  private approvals = new Map<string, ApprovalSlot>();
  private questions = new Map<string, QuestionSlot>();
  private hookTokens = new Map<string, HookBridgeSlot>();
  private restoredRoots = new Set<string>();
  private saveTimers = new Map<string, NodeJS.Timeout>();
  private waking = new Map<string, Promise<AgentAdapter>>();
  private onCommentsChangedFn?: (root: string) => void;
  private serverPort = 0;
  private logFn: (msg: string) => void;

  constructor(log: (msg: string) => void = () => undefined) {
    this.logFn = log;
  }

  setServerPort(port: number): void {
    this.serverPort = port;
  }

  setOnCommentsChanged(fn: (root: string) => void): void {
    this.onCommentsChangedFn = fn;
  }

  private autoResumeWindowMs(): number {
    const raw = Number(process.env.FREYM_AUTO_RESUME_WINDOW_MS);
    return Number.isFinite(raw) && raw >= 0 ? raw : 30 * 60_000;
  }

  private collectHeldComments(root: string): Map<string, string[]> {
    const bySession = new Map<string, string[]>();
    try {
      for (const c of readComments(root).comments) {
        if (c.status !== "open" || c.draft || !c.lead?.session) continue;
        const arr = bySession.get(c.lead.session);
        if (arr) arr.push(c.id);
        else bySession.set(c.lead.session, [c.id]);
      }
    } catch {
      /* no comments file yet */
    }
    return bySession;
  }

  private schedulePersist(root: string): void {
    const key = canonicalRoot(root);
    if (this.saveTimers.has(key)) return;
    const t = setTimeout(() => {
      this.saveTimers.delete(key);
      this.persistProjectNow(root);
    }, 400);
    t.unref();
    this.saveTimers.set(key, t);
  }

  persistProjectNow(
    root: string,
    opts?: { busyIds?: ReadonlySet<string>; heldBySession?: Map<string, string[]>; markRunningAsError?: boolean },
  ): void {
    const key = canonicalRoot(root);
    const pendingTimer = this.saveTimers.get(key);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this.saveTimers.delete(key);
    }
    const heldMap = opts?.heldBySession ?? this.collectHeldComments(root);
    const records: PersistedSessionRecord[] = [];
    for (const a of this.adapters.values()) {
      if (canonicalRoot(a.root) !== key) continue;
      const st = a.getState();
      if (st === "ended") continue;
      const m = this.meta.get(a.id);
      const snap = a.exportSnapshot();
      const vendorSessionId = a.getVendorSessionId();
      const wasBusy = opts?.busyIds ? opts.busyIds.has(a.id) : (st === "busy" || st === "waiting");
      const held = heldMap.get(a.id);
      records.push({
        id: a.id,
        provider: a.provider,
        role: m?.role ?? "board",
        ...(m?.title ? { title: m.title } : {}),
        permissionMode: a.permissionMode,
        createdAt: m?.createdAt ?? snap.lastAt,
        lastAt: snap.lastAt,
        ...(vendorSessionId ? { vendorSessionId } : {}),
        ...(snap.model ? { model: snap.model } : {}),
        ...(snap.wroteTokens ? { wroteTokens: snap.wroteTokens } : {}),
        ...(snap.contextTokens ? { contextTokens: snap.contextTokens } : {}),
        ...(wasBusy ? { wasBusy: true } : {}),
        ...(snap.stopped ? { stopped: snap.stopped } : {}),
        ...(held?.length ? { heldCommentIds: held } : {}),
        items: snap.items,
      });
    }
    records.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    writePersistedSessions(root, records, { markRunningAsError: opts?.markRunningAsError });
  }

  /**
   * Hydrate persisted tabs & transcripts for one project root (idempotent) and automatically
   * continue any session that was mid-turn when Freym restarted.
   */
  restoreProject(root: string): { restored: number; autoResuming: string[] } {
    const key = canonicalRoot(root);
    if (this.restoredRoots.has(key)) return { restored: 0, autoResuming: [] };
    this.restoredRoots.add(key);

    const saved = readPersistedSessions(root);
    if (!saved || !saved.sessions.length) return { restored: 0, autoResuming: [] };

    const ageMs = Math.max(0, Date.now() - Date.parse(saved.updatedAt));
    const fresh = ageMs <= this.autoResumeWindowMs();
    const trusted = isTrusted(root);
    const autoResume: PersistedSessionRecord[] = [];
    let restored = 0;

    for (const rec of saved.sessions) {
      if (this.adapters.has(rec.id)) continue;
      const dormant = new DormantAdapter(rec.id, rec.provider, root, rec.permissionMode, rec);
      this.adapters.set(rec.id, dormant);
      this.meta.set(rec.id, { role: rec.role, ...(rec.title ? { title: rec.title } : {}), createdAt: rec.createdAt });
      if (rec.role === "board") {
        this.byProjectProvider.set(`${key}:${rec.provider}`, rec.id);
      }
      restored++;

      if (rec.wasBusy) {
        if (fresh && trusted) {
          autoResume.push(rec);
        } else {
          dormant.pushNote("Session restored from before restart — send a message to continue.");
        }
      }
    }

    if (restored > 0) {
      // Clear stale wasBusy flags on disk immediately (active auto-resumes will flip back to busy when their turn starts).
      this.persistProjectNow(root, { busyIds: new Set(autoResume.map((r) => r.id)) });
    }

    for (const rec of autoResume) {
      void this.autoResumeSession(root, rec);
    }

    return { restored, autoResuming: autoResume.map((r) => r.id) };
  }

  /** Restore persisted tabs for all known projects on server boot and resume interrupted turns. */
  restoreAllProjects(roots: string[]): { restored: number; autoResuming: string[] } {
    const merged = new Map<string, string>();
    for (const r of [...roots, ...listPersistedProjectRoots()]) {
      if (!r || !fs.existsSync(r)) continue;
      const key = canonicalRoot(r);
      if (!merged.has(key)) merged.set(key, r);
    }
    let restored = 0;
    const autoResuming: string[] = [];
    for (const r of merged.values()) {
      const res = this.restoreProject(r);
      restored += res.restored;
      autoResuming.push(...res.autoResuming);
    }
    return { restored, autoResuming };
  }

  private async autoResumeSession(root: string, rec: PersistedSessionRecord): Promise<void> {
    try {
      const providers = await detectProviders();
      const status = providers.find((p) => p.id === rec.provider);
      if (!status?.installed || status.auth === "signed_out" || !isTrusted(root)) {
        const cur = this.adapters.get(rec.id);
        if (cur instanceof DormantAdapter) {
          cur.pushNote(`Could not auto-resume ${PROVIDER_LABELS[rec.provider]} after restart — send a message to continue.`);
          this.persistProjectNow(root);
        }
        return;
      }

      const adapter = await this.wakeAdapter(rec.id);

      // Re-hold any still-open board comments under the resumed adapter's fresh PID.
      let stillOpenIds: string[] = [];
      if (rec.role === "board" && rec.heldCommentIds?.length) {
        try {
          const openSet = new Set(
            readComments(root).comments
              .filter((c) => c.status === "open" && !c.draft)
              .map((c) => c.id),
          );
          stillOpenIds = rec.heldCommentIds.filter((cid) => openSet.has(cid));
          if (stillOpenIds.length) {
            const lead: Lead = { session: adapter.id, ...(adapter.pid ? { pid: adapter.pid } : {}) };
            await holdComments(root, stillOpenIds, rec.provider, lead);
            this.onCommentsChangedFn?.(root);
          }
        } catch (e) {
          this.logFn(`auto-resume hold skipped (${rec.id}): ${(e as Error).message}`);
        }
      }

      const continuationPrompt = stillOpenIds.length
        ? `Freym restarted (for example to apply an update) while you were working. Inspect the current workspace and board state, and continue your interrupted work from where you left off. Still-open comments you were handling: ${stillOpenIds.join(", ")}. Do not repeat steps already completed on disk.`
        : `Freym restarted (for example to apply an update) while you were working. Inspect the current workspace state and continue your interrupted task from where you left off. Do not repeat steps already completed on disk.`;

      await adapter.sendTurn({
        text: continuationPrompt,
        systemNote: "↻ Resumed automatically after Freym restart",
        ...(stillOpenIds.length ? { commentIds: stillOpenIds } : {}),
      });
      this.persistProjectNow(root);
    } catch (e) {
      this.logFn(`auto-resume failed (${rec.id}): ${(e as Error).message}`);
      const cur = this.adapters.get(rec.id);
      if (cur instanceof DormantAdapter) {
        cur.pushNote(`Could not auto-resume after restart: ${(e as Error).message}`);
        this.persistProjectNow(root);
      }
    }
  }

  hasActiveTurns(): boolean {
    for (const a of this.adapters.values()) {
      if (a.getState() === "busy" || a.getState() === "waiting") return true;
    }
    return false;
  }

  private infoOf(a: AgentAdapter): ManagedSessionInfo {
    const m = this.meta.get(a.id);
    const role: ManagedSessionRole = m?.role ?? "board";
    const state = a.getState();
    const waitingFor = a.getWaitingFor();
    const stopped = a.getStopped();
    const rateLimit = a.getRateLimit();
    const title = role === "board" ? "Board" : (m?.title || PROVIDER_LABELS[a.provider]);
    return {
      id: a.id,
      title,
      at: a.getLastAt(),
      state,
      ...(waitingFor ? { waitingFor } : {}),
      ...(stopped ? { stopped } : {}),
      ...(state !== "ended" ? { watch: true as const } : {}),
      managed: true,
      provider: a.provider,
      role,
      ...(m?.createdAt ? { createdAt: m.createdAt } : {}),
      permissionMode: a.permissionMode,
      ...(rateLimit ? { rateLimit } : {}),
    };
  }

  listManagedSessions(root: string): ManagedSessionInfo[] {
    this.restoreProject(root);
    const key = canonicalRoot(root);
    const out: ManagedSessionInfo[] = [];
    for (const a of this.adapters.values()) {
      if (canonicalRoot(a.root) !== key) continue;
      out.push(this.infoOf(a));
    }
    return out.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  }

  readStream(root: string, id: string, since = 0, sub?: string): StreamRead | null {
    this.restoreProject(root);
    const a = this.adapters.get(id);
    if (!a || canonicalRoot(a.root) !== canonicalRoot(root)) return null;
    return a.getStream(since, sub);
  }

  readTeam(root: string, id: string): AgentRow[] | null {
    this.restoreProject(root);
    const a = this.adapters.get(id);
    if (!a || canonicalRoot(a.root) !== canonicalRoot(root)) return null;
    return a.getTeam();
  }

  pendingForProject(root: string): { approvals: PendingApproval[]; questions: PendingQuestion[] } {
    const key = canonicalRoot(root);
    const approvals: PendingApproval[] = [];
    const questions: PendingQuestion[] = [];
    for (const slot of this.approvals.values()) {
      const a = this.adapters.get(slot.info.sessionId);
      if (a && canonicalRoot(a.root) === key) approvals.push(slot.info);
    }
    for (const slot of this.questions.values()) {
      const a = this.adapters.get(slot.info.sessionId);
      if (a && canonicalRoot(a.root) === key) questions.push(slot.info);
    }
    return { approvals, questions };
  }

  private async spawnAdapter(
    root: string,
    provider: ProviderId,
    permissionMode: PermissionMode,
    role: ManagedSessionRole,
    opts?: {
      title?: string;
      sessionId?: string;
      createdAt?: string;
      resumeSessionId?: string;
      initialSnapshot?: StreamSnapshot;
      fallbackContext?: string;
    },
  ): Promise<AgentAdapter> {
    const rootKey = canonicalRoot(root);
    const pref = resolveProviderPref(provider, withSavedModelOption(provider, getCachedCatalog(provider).models));
    const bin = resolveProviderBin(provider);
    if (!bin) throw new Error(`${PROVIDER_LABELS[provider]} is not installed`);

    const shortId = crypto.randomBytes(6).toString("hex");
    const sessionId = opts?.sessionId ?? (role === "task" ? `managed:${provider}:task_${shortId}` : `managed:${provider}:${shortId}`);
    const hookToken = crypto.randomBytes(24).toString("hex");
    this.hookTokens.set(hookToken, { sessionId, provider, root: rootKey });

    const callbacks: AdapterCallbacks = {
      onApprovalRequest: (req, resolve) => {
        const id = `ap_${crypto.randomBytes(6).toString("hex")}`;
        this.approvals.set(id, {
          info: { ...req, id, createdAt: new Date().toISOString() },
          resolve,
        });
        return id;
      },
      onApprovalClear: (id) => {
        this.approvals.delete(id);
      },
      onQuestionRequest: (req, resolve) => {
        const id = `aq_${crypto.randomBytes(6).toString("hex")}`;
        this.questions.set(id, {
          info: { ...req, id, createdAt: new Date().toISOString() },
          resolve,
        });
        return id;
      },
      onQuestionClear: (id) => {
        this.questions.delete(id);
      },
      onRateLimit: () => undefined,
      onStateChange: () => {
        this.schedulePersist(root);
      },
      onSessionId: () => {
        this.persistProjectNow(root);
      },
      log: this.logFn,
    };

    const adapter: AgentAdapter =
      provider === "claude"
        ? new ClaudeAdapter(sessionId, root, permissionMode, callbacks)
        : provider === "codex"
          ? new CodexAdapter(sessionId, root, permissionMode, callbacks)
          : new AntigravityAdapter(sessionId, root, permissionMode, callbacks);

    await adapter.start({
      root,
      bin,
      permissionMode,
      systemPrompt: buildBoardSystemPrompt(root, role),
      env: cleanAgentEnv(),
      serverPort: this.serverPort,
      hookToken,
      model: pref.model,
      effort: pref.effort,
      ...(opts?.resumeSessionId ? { resumeSessionId: opts.resumeSessionId } : {}),
      ...(opts?.initialSnapshot ? { initialSnapshot: opts.initialSnapshot } : {}),
      ...(opts?.fallbackContext ? { fallbackContext: opts.fallbackContext } : {}),
    });

    this.adapters.set(sessionId, adapter);
    const existingMeta = this.meta.get(sessionId);
    this.meta.set(sessionId, {
      role,
      ...((opts?.title ?? existingMeta?.title) ? { title: opts?.title ?? existingMeta?.title } : {}),
      createdAt: opts?.createdAt ?? existingMeta?.createdAt ?? new Date().toISOString(),
    });
    this.persistProjectNow(root);
    return adapter;
  }

  /** Transparently upgrade a restored DormantAdapter into a live resumed CLI process keeping the same sessionId. */
  private async wakeAdapter(sessionId: string, permissionModeOverride?: PermissionMode): Promise<AgentAdapter> {
    const existing = this.adapters.get(sessionId);
    if (!existing) throw new Error("This session is no longer active");
    if (!existing.dormant) return existing;

    const inflight = this.waking.get(sessionId);
    if (inflight) return inflight;

    const p = (async () => {
      const m = this.meta.get(sessionId);
      const role: ManagedSessionRole = m?.role ?? "board";
      const snap = existing.exportSnapshot();
      const resumeSessionId = existing.getVendorSessionId();
      const fallbackContext = buildResumeFallbackDigest(snap.items, PROVIDER_LABELS[existing.provider]);
      const perm: PermissionMode = permissionModeOverride ?? existing.permissionMode;
      const live = await this.spawnAdapter(existing.root, existing.provider, perm, role, {
        sessionId: existing.id,
        title: m?.title,
        createdAt: m?.createdAt,
        resumeSessionId,
        initialSnapshot: snap,
        fallbackContext,
      });
      // If the user closed the tab while the process was waking up, tear it right back down.
      if (!this.meta.has(sessionId)) {
        this.adapters.delete(sessionId);
        await live.close().catch(() => undefined);
        throw new Error("Session closed");
      }
      return live;
    })();

    this.waking.set(sessionId, p);
    try {
      return await p;
    } finally {
      this.waking.delete(sessionId);
    }
  }

  private async ensureAdapter(root: string, provider: ProviderId, permissionMode: PermissionMode): Promise<AgentAdapter> {
    this.restoreProject(root);
    const rootKey = canonicalRoot(root);
    const ppKey = `${rootKey}:${provider}`;
    const pref = resolveProviderPref(provider, withSavedModelOption(provider, getCachedCatalog(provider).models));
    const existingId = this.byProjectProvider.get(ppKey);
    if (existingId) {
      const existing = this.adapters.get(existingId);
      if (existing && existing.getState() !== "ended") {
        if (existing.dormant) {
          return await this.wakeAdapter(existing.id, permissionMode);
        }
        if (existing.permissionMode === permissionMode) {
          await existing.configure({ model: pref.model, effort: pref.effort }).catch(() => undefined);
          return existing;
        }
      }
      if (existing) {
        await existing.close().catch(() => undefined);
        this.adapters.delete(existingId);
        this.meta.delete(existingId);
      }
    }

    const adapter = await this.spawnAdapter(root, provider, permissionMode, "board");
    this.byProjectProvider.set(ppKey, adapter.id);
    return adapter;
  }

  /** Create a brand-new isolated task session (triggered by the `+` tab button). Board comments never route here. */
  async createTaskSession(
    root: string,
    opts: { provider: ProviderId; permissionMode?: PermissionMode; title?: string },
  ): Promise<CreateSessionResult> {
    this.restoreProject(root);
    const { provider } = opts;
    const providers = await detectProviders();
    const status = providers.find((p) => p.id === provider);
    if (!status?.installed) {
      return { ok: false, needsInstall: true, provider, error: `${PROVIDER_LABELS[provider]} is not installed` };
    }
    if (status.auth === "signed_out") {
      return { ok: false, needsLogin: true, provider, error: `Sign in to ${PROVIDER_LABELS[provider]} first` };
    }
    if (!isTrusted(root)) {
      return { ok: false, needsTrust: true, provider, error: "Trust this folder before running an agent here" };
    }
    const trust = getTrust(root);
    const permissionMode: PermissionMode = opts.permissionMode ?? trust?.permissionMode ?? "bypass";
    const adapter = await this.spawnAdapter(root, provider, permissionMode, "task", {
      title: opts.title?.trim() || undefined,
    });
    return { ok: true, session: this.infoOf(adapter) };
  }

  /** IDs of all live (non-ended) managed sessions, optionally scoped to one project root. */
  activeSessionIds(root?: string): Set<string> {
    const want = root ? canonicalRoot(root) : null;
    const out = new Set<string>();
    for (const a of this.adapters.values()) {
      if (want && canonicalRoot(a.root) !== want) continue;
      if (a.getState() !== "ended") out.add(a.id);
    }
    return out;
  }

  /** Close and remove a managed session (e.g. when the user closes a `+` task tab or clears Board chat). */
  async closeSession(root: string, sessionId: string): Promise<boolean> {
    this.restoreProject(root);
    const adapter = this.adapters.get(sessionId);
    if (!adapter || canonicalRoot(adapter.root) !== canonicalRoot(root)) return false;
    for (const [id, slot] of [...this.approvals]) {
      if (slot.info.sessionId === sessionId) {
        this.approvals.delete(id);
        slot.resolve("deny", "Session closed by user");
      }
    }
    for (const [k, v] of [...this.hookTokens]) {
      if (v.sessionId === sessionId) this.hookTokens.delete(k);
    }
    for (const [k, sid] of [...this.byProjectProvider]) {
      if (sid === sessionId) this.byProjectProvider.delete(k);
    }
    this.adapters.delete(sessionId);
    this.meta.delete(sessionId);
    await adapter.close().catch(() => undefined);
    this.persistProjectNow(root);
    void releaseDeadHolds(root, this.activeSessionIds(root)).catch(() => undefined);
    return true;
  }

  /** Apply updated model/effort preferences immediately to all warm managed sessions for a provider. */
  async configureProvider(provider: ProviderId, cfg: { model?: string; effort?: string }): Promise<void> {
    const live = [...this.adapters.values()].filter((a) => !a.dormant && a.provider === provider && a.getState() !== "ended");
    await Promise.all(live.map((a) => a.configure(cfg).catch((e) => this.logFn(`configure ${provider} skipped: ${(e as Error).message}`))));
  }

  /**
   * Build a concise cross-provider handoff digest when switching to a different agent (e.g. Claude → Codex)
   * so the new branch immediately understands recent conversation context on this board.
   */
  private async buildHandoff(root: string, provider: ProviderId): Promise<{ promptPrefix: string; note: string } | null> {
    const rootKey = canonicalRoot(root);
    const handoffKey = `${rootKey}:${provider}`;
    const lastSeenAt = this.lastHandoffAt.get(handoffKey) ?? "";
    const SIX_HOURS_MS = 6 * 3600_000;
    const now = Date.now();

    const providerOfSession = (sid: string): ProviderId | null => {
      if (sid.startsWith("managed:claude:") || sid.startsWith("claude:")) return "claude";
      if (sid.startsWith("managed:codex:") || sid.startsWith("codex:")) return "codex";
      if (sid.startsWith("managed:antigravity:") || sid.startsWith("antigravity:")) return "antigravity";
      return null;
    };

    const candidates: { id: string; at: string; label: string; read: () => Promise<StreamItem[]> }[] = [];
    for (const a of this.adapters.values()) {
      if (canonicalRoot(a.root) !== rootKey || a.provider === provider) continue;
      // Only hand off between Board-lane sessions; isolated `+` task sessions stay strictly private.
      if (this.meta.get(a.id)?.role === "task") continue;
      const sr = a.getStream(0);
      if (!sr.items.length) continue;
      const at = sr.items[sr.items.length - 1]?.at ?? "";
      if (at && now - Date.parse(at) < SIX_HOURS_MS) {
        candidates.push({ id: a.id, at, label: PROVIDER_LABELS[a.provider], read: async () => sr.items });
      }
    }
    try {
      for (const s of (await listExternalSessions(root)).filter((x) => x.watch)) {
        const sp = providerOfSession(s.id);
        if (sp === provider) continue;
        if (now - Date.parse(s.at) >= SIX_HOURS_MS) continue;
        const label = sp ? PROVIDER_LABELS[sp] : (s.title || "Previous agent");
        candidates.push({
          id: s.id,
          at: s.at,
          label,
          read: async () => (await readExternalStream(root, s.id, { since: 0 }))?.items ?? [],
        });
      }
    } catch {
      /* ignore external session read errors */
    }

    candidates.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    const best = candidates[0];
    if (!best || (lastSeenAt && Date.parse(best.at) <= Date.parse(lastSeenAt))) return null;

    const msgs = (await best.read())
      .filter((it) => (it.kind === "you" || it.kind === "say") && typeof it.text === "string" && it.text.trim().length > 0)
      .slice(-6);
    if (!msgs.length) return null;

    const lines: string[] = [];
    let chars = 0;
    for (const m of msgs) {
      const who = m.kind === "you" ? "User" : best.label;
      const body = m.text!.replace(/\s+/g, " ").trim().slice(0, 380);
      const line = `- ${who}: ${body}`;
      if (chars + line.length > 2200) break;
      lines.push(line);
      chars += line.length;
    }
    if (!lines.length) return null;

    this.lastHandoffAt.set(handoffKey, best.at);
    return {
      promptPrefix:
        `[Handoff context from ${best.label} on this board — for continuity only, do not repeat unless asked:\n` +
        `${lines.join("\n")}\n]\n\n`,
      note: `↳ Handoff from ${best.label} · ${lines.length} recent message${lines.length === 1 ? "" : "s"} shared`,
    };
  }

  async dispatch(
    root: string,
    opts: {
      provider: ProviderId;
      sessionId?: string;
      commentIds?: string[];
      text?: string;
      page?: string;
      nodes?: string[];
      pictures?: string[];
      files?: string[];
      permissionMode?: PermissionMode;
    },
  ): Promise<DispatchResult> {
    this.restoreProject(root);
    const { provider } = opts;
    const providers = await detectProviders();
    const status = providers.find((p) => p.id === provider);
    if (!status?.installed) {
      return { ok: false, needsInstall: true, provider, error: `${PROVIDER_LABELS[provider]} is not installed` };
    }
    if (status.auth === "signed_out") {
      return { ok: false, needsLogin: true, provider, error: `Sign in to ${PROVIDER_LABELS[provider]} first` };
    }
    if (!isTrusted(root)) {
      return { ok: false, needsTrust: true, provider, error: "Trust this folder before running an agent here" };
    }

    // Explicit target session (isolated `+` task tab): send strictly to that session with zero board-comment leakage.
    if (opts.sessionId) {
      let target = this.adapters.get(opts.sessionId);
      if (!target || canonicalRoot(target.root) !== canonicalRoot(root) || target.getState() === "ended") {
        return { ok: false, provider, error: "This task session is no longer active" };
      }
      if (target.dormant) {
        target = await this.wakeAdapter(target.id);
      }
      const pref = resolveProviderPref(target.provider, withSavedModelOption(target.provider, getCachedCatalog(target.provider).models));
      await target.configure({ model: pref.model, effort: pref.effort }).catch(() => undefined);
      const formatted = formatTaskTurnPrompt(root, opts.text ?? "", {
        page: opts.page,
        nodes: opts.nodes,
        pictures: opts.pictures,
        files: opts.files,
      });
      if (!formatted.prompt) {
        return { ok: true, sessionId: target.id, provider: target.provider, held: [], role: this.meta.get(target.id)?.role ?? "task" };
      }
      const m = this.meta.get(target.id);
      if (m && m.role === "task" && !m.title) {
        const derived = deriveTaskTitle(formatted.displayText);
        if (derived) m.title = derived;
      }
      await target.sendTurn({
        text: formatted.prompt,
        displayText: formatted.displayText,
        ...(formatted.nodeIds.length ? { nodeIds: formatted.nodeIds } : {}),
      });
      this.persistProjectNow(root);
      return { ok: true, sessionId: target.id, provider: target.provider, held: [], role: m?.role ?? "task" };
    }

    const trust = getTrust(root);
    const permissionMode: PermissionMode = opts.permissionMode ?? trust?.permissionMode ?? "bypass";
    const adapter = await this.ensureAdapter(root, provider, permissionMode);
    const handoff = await this.buildHandoff(root, provider);

    let comments: Comment[] = [];
    if (opts.commentIds?.length) {
      const all = readComments(root).comments;
      const wanted = new Set(opts.commentIds);
      comments = all.filter((c) => wanted.has(c.id) && c.status === "open" && !c.draft);
    } else if (!opts.text) {
      // Release any holds left behind by a crashed/restarted agent before picking waiting comments.
      await releaseDeadHolds(root, this.activeSessionIds(root)).catch(() => undefined);
      // Pick all open, sent, unheld comments waiting on the board.
      comments = readComments(root).comments.filter((c) => c.status === "open" && !c.draft && !c.agent && c.by === "you");
    }

    const held: string[] = [];
    if (comments.length) {
      const lead: Lead = { session: adapter.id, ...(adapter.pid ? { pid: adapter.pid } : {}) };
      try {
        await holdComments(
          root,
          comments.map((c) => c.id),
          provider,
          lead,
        );
        held.push(...comments.map((c) => c.id));
      } catch (e) {
        this.logFn(`agent-runner hold skipped: ${(e as Error).message}`);
      }
      const formatted = formatCommentsPrompt(root, comments);
      await adapter.sendTurn({
        text: (handoff ? handoff.promptPrefix : "") + formatted.text,
        displayText: formatted.displayText,
        commentIds: comments.map((c) => c.id),
        imagePaths: formatted.imagePaths,
        ...(handoff ? { handoffNote: handoff.note } : {}),
      });
      this.persistProjectNow(root);
      return { ok: true, sessionId: adapter.id, provider, held };
    }

    if (opts.text?.trim()) {
      await adapter.sendTurn({
        text: (handoff ? handoff.promptPrefix : "") + opts.text.trim(),
        displayText: opts.text.trim(),
        ...(handoff ? { handoffNote: handoff.note } : {}),
      });
      this.persistProjectNow(root);
      return { ok: true, sessionId: adapter.id, provider, held };
    }

    return { ok: true, sessionId: adapter.id, provider, held: [] };
  }

  approve(root: string, approvalId: string, decision: ApprovalDecision, reason?: string): boolean {
    const slot = this.approvals.get(approvalId);
    if (!slot) return false;
    const adapter = this.adapters.get(slot.info.sessionId);
    if (!adapter || canonicalRoot(adapter.root) !== canonicalRoot(root)) return false;
    this.approvals.delete(approvalId);
    slot.resolve(decision, reason);
    return true;
  }

  answer(root: string, questionId: string, answers: Record<string, string>): boolean {
    const slot = this.questions.get(questionId);
    if (!slot) return false;
    const adapter = this.adapters.get(slot.info.sessionId);
    if (!adapter || canonicalRoot(adapter.root) !== canonicalRoot(root)) return false;
    this.questions.delete(questionId);
    slot.resolve(answers);
    return true;
  }

  async stop(root: string, sessionId: string): Promise<boolean> {
    const adapter = this.adapters.get(sessionId);
    if (!adapter || canonicalRoot(adapter.root) !== canonicalRoot(root)) return false;
    // Deny any pending approvals for this session so blocked hooks unblock immediately.
    for (const [id, slot] of [...this.approvals]) {
      if (slot.info.sessionId === sessionId) {
        this.approvals.delete(id);
        slot.resolve("deny", "Stopped by user");
      }
    }
    await adapter.interrupt();
    this.persistProjectNow(root);
    return true;
  }

  /** Loopback HTTP bridge for Claude's `PermissionRequest` hook when running in "ask" mode. */
  handleInternalApproval(
    token: string,
    payload: { tool_name?: string; tool_input?: Record<string, unknown> },
  ): Promise<{ decision: ApprovalDecision; reason?: string } | null> {
    let slot: HookBridgeSlot | undefined;
    const tokenBuf = Buffer.from(token);
    for (const [k, v] of this.hookTokens) {
      const kBuf = Buffer.from(k);
      if (kBuf.length === tokenBuf.length && crypto.timingSafeEqual(kBuf, tokenBuf)) {
        slot = v;
        break;
      }
    }
    if (!slot) return Promise.resolve(null);
    const tool = typeof payload.tool_name === "string" ? payload.tool_name : "Tool";
    const input = payload.tool_input && typeof payload.tool_input === "object" ? payload.tool_input : {};
    const cmd = typeof input.command === "string" ? input.command : typeof input.file_path === "string" ? input.file_path : "";
    const summary = cmd ? `${tool}: ${mask(cmd).slice(0, 140)}` : `Allow ${tool}?`;
    const detail = mask(JSON.stringify(input, null, 2)).slice(0, DETAIL_MAX);

    return new Promise((resolve) => {
      const id = `ap_${crypto.randomBytes(6).toString("hex")}`;
      const timer = setTimeout(() => {
        this.approvals.delete(id);
        resolve({ decision: "deny", reason: "Approval timed out" });
      }, 5 * 60_000);
      timer.unref();
      this.approvals.set(id, {
        info: {
          id,
          sessionId: slot!.sessionId,
          provider: slot!.provider,
          tool,
          summary,
          detail,
          allowSession: true,
          createdAt: new Date().toISOString(),
        },
        resolve: (decision, reason) => {
          clearTimeout(timer);
          resolve({ decision, reason });
        },
      });
    });
  }

  async closeAll(opts?: { preserveForRestart?: boolean }): Promise<void> {
    stopAllDetectProcesses();
    for (const t of this.saveTimers.values()) clearTimeout(t);
    this.saveTimers.clear();
    for (const [id, slot] of [...this.approvals]) {
      this.approvals.delete(id);
      slot.resolve("deny", "Server shutting down");
    }

    const all = [...this.adapters.values()];
    const roots = new Set(all.map((a) => a.root));
    const preserve = Boolean(opts?.preserveForRestart);
    const busyAdapters = preserve ? all.filter((a) => !a.dormant && (a.getState() === "busy" || a.getState() === "waiting")) : [];
    const busyIds = new Set(busyAdapters.map((a) => a.id));

    if (preserve) {
      const heldByRoot = new Map<string, Map<string, string[]>>();
      for (const r of roots) heldByRoot.set(r, this.collectHeldComments(r));

      // Gracefully interrupt active turns so vendor CLIs flush session files cleanly before exit.
      if (busyAdapters.length) {
        await Promise.all(
          busyAdapters.map((a) =>
            Promise.race([
              a.interrupt({ note: "Paused for Freym restart — resuming automatically…" }).catch(() => undefined),
              new Promise<void>((r) => setTimeout(r, 1500)),
            ]),
          ),
        );
        if (busyAdapters.some((a) => a.provider === "claude" || a.provider === "antigravity")) {
          await new Promise<void>((r) => setTimeout(r, 350));
        }
      }

      for (const r of roots) {
        this.persistProjectNow(r, {
          busyIds,
          heldBySession: heldByRoot.get(r),
          markRunningAsError: true,
        });
      }
    }

    this.adapters.clear();
    this.meta.clear();
    this.byProjectProvider.clear();
    this.hookTokens.clear();
    this.restoredRoots.clear();
    await Promise.all(all.map((a) => a.close().catch(() => undefined)));
    await Promise.all([...roots].map((r) => releaseDeadHolds(r, preserve ? busyIds : new Set()).catch(() => undefined)));
  }
}

export const shortOut = (s: string) => cut(mask(s), OUT_MAX);
export const cutDetail = (s: string) => cut(mask(s), DETAIL_MAX);
