// OpenAI Codex managed adapter: runs unmodified `codex app-server` over stdio JSON-RPC.
// Supports persistent threads, live streaming deltas, diffs, terminal output, plan rate limits,
// turn/interrupt, and bypass vs interactive requestApproval flows.
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { mask, type AgentRow, type SessionState, type Stopped, type StreamRead } from "../agent-stream.js";
import { getCachedCatalog, parseCodexCatalog, updateLiveCatalog, updateLiveRateLimit, type RateLimitInfo } from "../agent-detect.js";
import { AUTO_MODEL_ID } from "../agent-prefs.js";
import type { PermissionMode } from "../agent-trust.js";
import { pkgVersion } from "../version.js";
import {
  cut,
  cutDetail,
  shortOut,
  extractBoardIds,
  isBoardCommand,
  killProcessGroup,
  StreamBuffer,
  type AdapterCallbacks,
  type AdapterStartOpts,
  type AgentAdapter,
  type TurnInput,
} from "../agent-runner.js";

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

type PendingRpc = {
  resolve: (result: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
};

type SubagentSlot = {
  id: string;
  name: string;
  stream: StreamBuffer;
  activeTurnId: string | null;
};

const MAX_SUBAGENTS = 32;

export class CodexAdapter implements AgentAdapter {
  readonly provider = "codex" as const;
  private stream = new StreamBuffer();
  private child: ChildProcess | null = null;
  private startOpts: AdapterStartOpts | null = null;
  private buf = "";
  private rpcSeq = 1;
  private turnSeq = 0;
  private subSeq = 0;
  private pending = new Map<number, PendingRpc>();
  private threadId: string | null = null;
  private activeTurnId: string | null = null;
  private subagents = new Map<string, SubagentSlot>();
  private firstTurnNeedsSystem = false;
  private pendingFallbackContext?: string;
  private liveCmdOut = new Map<string, string>();
  private rateLimit?: RateLimitInfo;
  private selectedModel?: string;
  private selectedEffort?: string;
  private defaultModelId?: string;
  private hadExplicitModel = false;
  private closed = false;

  constructor(
    readonly id: string,
    readonly root: string,
    readonly permissionMode: PermissionMode,
    private callbacks: AdapterCallbacks,
  ) {}

  get pid(): number | undefined {
    return this.child?.pid;
  }

  getVendorSessionId(): string | undefined {
    return this.threadId ?? undefined;
  }

  exportSnapshot() {
    return this.stream.exportSnapshot();
  }

  private sendRaw(msg: Record<string, unknown>): void {
    if (!this.child?.stdin?.writable) return;
    this.child.stdin.write(JSON.stringify(msg) + "\n");
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs = 20_000): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const id = this.rpcSeq++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex RPC ${method} timed out`));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      this.sendRaw({ jsonrpc: "2.0", id, method, params });
    });
  }

  async start(opts: AdapterStartOpts): Promise<void> {
    this.startOpts = opts;
    this.selectedModel = opts.model;
    this.selectedEffort = opts.effort;
    this.defaultModelId = getCachedCatalog("codex").defaultModelId;
    this.hadExplicitModel = false;
    this.closed = false;
    if (opts.initialSnapshot && this.stream.rev === 0) {
      this.stream.hydrate(opts.initialSnapshot);
      this.turnSeq = Math.max(this.turnSeq, this.stream.rev + 10);
    }
    this.pendingFallbackContext = undefined;

    const child = spawn(opts.bin, ["app-server"], {
      cwd: this.root,
      env: opts.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    this.child = child;
    this.stream.state = "idle";

    child.stdout.on("data", (chunk: Buffer) => {
      this.buf += chunk.toString("utf8");
      for (let nl = this.buf.indexOf("\n"); nl >= 0; nl = this.buf.indexOf("\n")) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (line) this.handleMessage(line);
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      const text = mask(chunk.toString("utf8")).trim();
      if (text && /error|panic|auth/i.test(text)) this.callbacks.log(`codex stderr: ${text.slice(0, 200)}`);
    });

    child.on("exit", (code) => {
      if (this.child !== child) return;
      this.child = null;
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error(`Codex app-server exited (${code ?? "?"})`));
      }
      this.pending.clear();
      this.stream.finishRunning(code === 0 ? "ok" : "error");
      if (!this.closed && this.stream.working) {
        this.stream.stop(code ? `Codex exited (code ${code})` : "Codex exited before its work was done", { id: `exit-${++this.turnSeq}` });
      } else this.stream.state = this.closed ? "ended" : "idle";
      this.activeTurnId = null;
      for (const sub of this.subagents.values()) {
        sub.stream.finishRunning(code === 0 ? "ok" : "error");
        sub.stream.state = this.closed ? "ended" : "idle";
        sub.activeTurnId = null;
      }
      this.callbacks.onStateChange();
    });

    await this.request("initialize", { clientInfo: { name: "freym", version: pkgVersion() } });
    this.sendRaw({ jsonrpc: "2.0", method: "initialized", params: {} });

    // Resume existing thread if we have a saved vendor threadId; otherwise start a persistent thread.
    const approvalPolicy = this.permissionMode === "bypass" ? "never" : "on-request";
    const sandbox = this.permissionMode === "bypass" ? "danger-full-access" : "workspace-write";
    const explicitModel = this.selectedModel && this.selectedModel !== AUTO_MODEL_ID ? this.selectedModel : undefined;
    const threadBase: Record<string, unknown> = {
      cwd: this.root,
      approvalPolicy,
      sandbox,
      ...(explicitModel ? { model: explicitModel } : {}),
      ...(this.selectedEffort ? { config: { model_reasoning_effort: this.selectedEffort } } : {}),
    };
    this.threadId = null;
    if (opts.resumeSessionId) {
      try {
        const res = await this.request("thread/resume", {
          threadId: opts.resumeSessionId,
          ...threadBase,
          developerInstructions: opts.systemPrompt,
        });
        const thread = obj(res.thread);
        this.threadId = str(thread?.id) || str(res.threadId) || opts.resumeSessionId;
        if (str(res.model)) this.stream.model = str(res.model);
        if (explicitModel) this.hadExplicitModel = true;
      } catch {
        try {
          const res = await this.request("thread/resume", {
            threadId: opts.resumeSessionId,
            cwd: this.root,
            approvalPolicy,
            sandbox,
            ...(explicitModel ? { model: explicitModel } : {}),
          });
          const thread = obj(res.thread);
          this.threadId = str(thread?.id) || str(res.threadId) || opts.resumeSessionId;
          if (str(res.model)) this.stream.model = str(res.model);
          if (explicitModel) this.hadExplicitModel = true;
        } catch (e) {
          this.callbacks.log(`codex thread/resume fallback to fresh thread: ${(e as Error).message}`);
          this.pendingFallbackContext = opts.fallbackContext;
        }
      }
    }
    if (!this.threadId) {
      try {
        const res = await this.request("thread/start", {
          ...threadBase,
          developerInstructions: opts.systemPrompt,
        });
        const thread = obj(res.thread);
        this.threadId = str(thread?.id) || str(res.threadId) || null;
        if (str(res.model)) this.stream.model = str(res.model);
        if (explicitModel) this.hadExplicitModel = true;
      } catch {
        // Fallback for Codex versions that don't accept developerInstructions or config on thread/start.
        const res = await this.request("thread/start", {
          cwd: this.root,
          approvalPolicy,
          sandbox,
          ...(explicitModel ? { model: explicitModel } : {}),
        });
        const thread = obj(res.thread);
        this.threadId = str(thread?.id) || str(res.threadId) || null;
        if (str(res.model)) this.stream.model = str(res.model);
        if (explicitModel) this.hadExplicitModel = true;
        this.firstTurnNeedsSystem = true;
      }
    }
    if (this.threadId) {
      if (this.startOpts) this.startOpts = { ...this.startOpts, resumeSessionId: this.threadId, initialSnapshot: undefined };
      this.callbacks.onSessionId?.(this.threadId);
    }

    void this.refreshRateLimits();
    void this.refreshModels();
  }

  private async refreshModels(): Promise<void> {
    try {
      const mres = await this.request("model/list", {}, 4000);
      const parsed = parseCodexCatalog(mres.data);
      if (parsed.models.length > 1) updateLiveCatalog("codex", parsed.models, parsed.defaultModelId);
      if (parsed.defaultModelId) this.defaultModelId = parsed.defaultModelId;
    } catch {
      /* optional on older Codex builds */
    }
  }

  async configure(cfg: { model?: string; effort?: string }): Promise<void> {
    if (cfg.model !== undefined) this.selectedModel = cfg.model;
    if (cfg.effort !== undefined) this.selectedEffort = cfg.effort;
    if (this.startOpts) {
      this.startOpts = { ...this.startOpts, model: this.selectedModel, effort: this.selectedEffort };
    }
  }

  private async refreshRateLimits(): Promise<void> {
    try {
      const res = await this.request("account/rateLimits/read", {}, 5000);
      const primary = obj(obj(res.rateLimits)?.primary);
      if (primary && typeof primary.usedPercent === "number") {
        const remainingPct = Math.max(0, Math.min(100, Math.round(100 - primary.usedPercent)));
        const resetsAt = typeof primary.resetsAt === "number" ? new Date(primary.resetsAt * 1000).toISOString() : undefined;
        this.rateLimit = { remainingPct, ...(resetsAt ? { resetsAt } : {}), summary: `${remainingPct}% left` };
        updateLiveRateLimit("codex", this.rateLimit);
        this.callbacks.onRateLimit(this.rateLimit);
      }
    } catch {
      /* optional */
    }
  }

  private handleMessage(raw: string): void {
    let msg: Record<string, unknown> | null;
    try {
      msg = obj(JSON.parse(raw));
    } catch {
      return;
    }
    if (!msg) return;

    // 1. Response to our RPC request
    if (typeof msg.id === "number" && !msg.method) {
      const slot = this.pending.get(msg.id);
      if (!slot) return;
      this.pending.delete(msg.id);
      clearTimeout(slot.timer);
      if (msg.error) {
        const err = obj(msg.error);
        slot.reject(new Error(str(err?.message) || "Codex RPC error"));
      } else {
        slot.resolve(obj(msg.result) ?? {});
      }
      return;
    }

    // 2. Server-initiated request (approvals!)
    if (msg.id !== undefined && typeof msg.method === "string") {
      this.handleServerRequest(msg.id as number | string, msg.method, obj(msg.params) ?? {});
      return;
    }

    // 3. Streaming notification
    if (typeof msg.method === "string") {
      this.handleNotification(msg.method, obj(msg.params) ?? {});
    }
  }

  private handleServerRequest(rpcId: number | string, method: string, params: Record<string, unknown>): void {
    if (!/approval/i.test(method)) {
      this.sendRaw({ jsonrpc: "2.0", id: rpcId, result: {} });
      return;
    }
    if (this.permissionMode === "bypass") {
      this.sendRaw({ jsonrpc: "2.0", id: rpcId, result: { decision: "accept" } });
      return;
    }
    const cmd = Array.isArray(params.command) ? params.command.join(" ") : str(params.command) || str(params.parsedCmd);
    const reason = str(params.reason);
    const tool = /file|patch/i.test(method) ? "Edit" : "Command";
    const summary = cmd ? `${tool}: ${mask(cmd).slice(0, 140)}` : reason || `Allow ${tool}?`;
    const detail = cutDetail(cmd || JSON.stringify(params, null, 2));

    this.stream.state = "waiting";
    this.stream.waitingFor = summary;
    this.callbacks.onStateChange();

    this.callbacks.onApprovalRequest(
      { sessionId: this.id, provider: "codex", tool, summary, detail, allowSession: true },
      (decision) => {
        const mapped = decision === "allow" ? "accept" : decision === "allow_session" ? "acceptForSession" : "decline";
        this.stream.state = "busy";
        this.stream.waitingFor = undefined;
        this.sendRaw({ jsonrpc: "2.0", id: rpcId, result: { decision: mapped } });
        this.callbacks.onStateChange();
      },
    );
  }

  private isSubThread(tid: string): boolean {
    return Boolean(tid && this.threadId && tid !== this.threadId);
  }

  private ensureSub(threadId: string, hints?: { name?: string; model?: string }): SubagentSlot {
    let slot = this.subagents.get(threadId);
    const niceName = hints?.name?.trim();
    if (!slot) {
      slot = {
        id: threadId,
        name: niceName || `Subagent ${++this.subSeq}`,
        stream: new StreamBuffer(),
        activeTurnId: null,
      };
      this.subagents.set(threadId, slot);
      if (this.subagents.size > MAX_SUBAGENTS) {
        for (const [k, s] of this.subagents) {
          if (s.stream.state !== "busy") {
            this.subagents.delete(k);
            if (this.subagents.size <= MAX_SUBAGENTS) break;
          }
        }
      }
    } else if (niceName && /^Subagent \d+$/.test(slot.name)) {
      slot.name = niceName;
    }
    if (hints?.model) slot.stream.model = hints.model;
    return slot;
  }

  private hasBusySub(): boolean {
    for (const sub of this.subagents.values()) {
      if (sub.stream.state === "busy") return true;
    }
    return false;
  }

  private effectiveState(): SessionState {
    if (this.stream.state === "idle" && this.hasBusySub()) return "busy";
    return this.stream.state;
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    const at = new Date().toISOString();
    const tid = str(params.threadId) || str(obj(params.thread)?.id);
    const isSub = this.isSubThread(tid);

    if (method === "thread/started") {
      const thread = obj(params.thread);
      const id = str(thread?.id);
      if (id && this.threadId && id !== this.threadId) {
        const label = str(thread?.name) || str(thread?.agentNickname) || str(thread?.agentRole) || undefined;
        const sub = this.ensureSub(id, { name: label, model: str(thread?.model) || undefined });
        if (str(obj(thread?.status)?.type) === "active" && sub.stream.state !== "busy") {
          sub.stream.state = "busy";
          sub.stream.turnStartedAt ??= at;
          this.callbacks.onStateChange();
        }
      }
      return;
    }

    if (method === "thread/closed" || method === "thread/archived") {
      if (isSub) {
        const sub = this.subagents.get(tid);
        if (sub && sub.stream.state === "busy") {
          sub.stream.finishRunning("ok");
          sub.stream.state = "idle";
          sub.activeTurnId = null;
          this.callbacks.onStateChange();
        }
      }
      return;
    }

    if (method === "thread/status/changed") {
      const statusType = str(obj(params.status)?.type);
      if (isSub) {
        const sub = this.ensureSub(tid);
        if (statusType === "active" && sub.stream.state !== "busy") {
          sub.stream.state = "busy";
          sub.stream.turnStartedAt ??= at;
          this.callbacks.onStateChange();
        } else if ((statusType === "idle" || statusType === "notLoaded" || statusType === "systemError") && sub.stream.state === "busy") {
          sub.stream.finishRunning(statusType === "systemError" ? "error" : "ok");
          sub.stream.state = "idle";
          sub.activeTurnId = null;
          if (statusType === "systemError") sub.stream.failed = true;
          this.callbacks.onStateChange();
        }
      } else if ((!tid || tid === this.threadId) && statusType === "active" && this.stream.state === "idle") {
        this.stream.state = "busy";
        this.stream.turnStartedAt ??= at;
        this.callbacks.onStateChange();
      }
      return;
    }

    if (method === "turn/started") {
      const turn = obj(params.turn);
      const turnId = str(turn?.id) || str(params.turnId);
      if (isSub) {
        const sub = this.ensureSub(tid);
        sub.activeTurnId = turnId || sub.activeTurnId;
        sub.stream.failed = false;
        sub.stream.state = "busy";
        sub.stream.turnStartedAt = at;
      } else {
        this.activeTurnId = turnId || this.activeTurnId;
        this.stream.failed = false;
        this.stream.state = "busy";
        this.stream.turnStartedAt = at;
      }
      this.callbacks.onStateChange();
      return;
    }

    const target = isSub ? this.ensureSub(tid).stream : this.stream;
    const markLiveBusy = () => {
      if (target.state === "idle") {
        target.state = "busy";
        target.turnStartedAt ??= at;
        this.callbacks.onStateChange();
      }
    };

    if (method === "item/agentMessage/delta" || method === "agentMessage/delta") {
      const itemId = str(params.itemId) || `msg-${this.turnSeq}`;
      const delta = str(params.delta) || str(params.text);
      if (delta) {
        markLiveBusy();
        target.appendText(`say-${itemId}`, "say", delta);
      }
      return;
    }

    if (method === "item/reasoning/summaryTextDelta" || method === "item/reasoning/textDelta") {
      const itemId = str(params.itemId) || `think-${this.turnSeq}`;
      const delta = str(params.delta) || str(params.text);
      if (delta) {
        markLiveBusy();
        target.appendText(`think-${itemId}`, "think", delta);
      }
      return;
    }

    if (method === "item/commandExecution/outputDelta") {
      const itemId = `tool-${str(params.itemId)}`;
      const outKey = isSub ? `${tid}:${itemId}` : itemId;
      const delta = str(params.delta);
      if (delta) {
        markLiveBusy();
        const next = ((this.liveCmdOut.get(outKey) ?? "") + delta).slice(-6000);
        this.liveCmdOut.set(outKey, next);
        target.setLive(itemId, next);
      }
      return;
    }

    if (method === "item/started" || method === "item/completed") {
      const item = obj(params.item) ?? params;
      const type = str(item.type);
      const rawId = str(item.id) || `it-${++this.turnSeq}`;
      const done = method === "item/completed";
      if (!done) markLiveBusy();

      if (type === "agentMessage") {
        const text = str(item.text) || (Array.isArray(item.content) ? item.content.map((c) => str(obj(c)?.text)).join("") : "");
        if (text.trim()) {
          const id = `say-${rawId}`;
          const clean = cut(mask(text.trim()), 6000);
          target.upsert(id, () => ({ id, at, kind: "say", text: clean }), (it) => { it.text = clean; });
        }
        return;
      }

      if (type === "commandExecution") {
        const id = `tool-${rawId}`;
        const outKey = isSub ? `${tid}:${id}` : id;
        const cmd = Array.isArray(item.command) ? item.command.join(" ") : str(item.command);
        const out = str(item.aggregatedOutput) || str(item.output);
        const failed = done && typeof item.exitCode === "number" && item.exitCode !== 0;
        const ids = isBoardCommand(cmd) ? extractBoardIds(cmd, out) : [];
        if (done) {
          this.liveCmdOut.delete(outKey);
          target.clearLive(id);
        }
        target.upsert(
          id,
          () => ({
            id,
            at,
            kind: "tool",
            tool: "Bash",
            text: cut(mask(cmd.split("\n")[0] || "Run command"), 160),
            state: done ? (failed ? "error" : "ok") : "run",
            ...(cmd ? { detail: cutDetail(cmd) } : {}),
            ...(out ? { out: shortOut(out) } : {}),
            ...(ids.length ? { ids } : {}),
          }),
          (it) => {
            it.state = done ? (failed ? "error" : "ok") : "run";
            if (done) it.ms = Math.max(0, Date.now() - Date.parse(it.at)) || undefined;
            if (out) it.out = shortOut(out);
            if (ids.length) it.ids = ids;
          },
        );
        return;
      }

      if (type === "fileChange") {
        const id = `tool-${rawId}`;
        const changes = Array.isArray(item.changes) ? item.changes : [];
        const first = obj(changes[0]);
        const file = str(first?.path) || str(item.path) || undefined;
        const diffRaw = str(first?.diff) || str(item.diff);
        const diff = diffRaw ? diffRaw.split("\n").slice(0, 40).map((l) => mask(l.slice(0, 240))) : undefined;
        const add = diff ? diff.filter((l) => l.startsWith("+") && !l.startsWith("+++")).length : undefined;
        const del = diff ? diff.filter((l) => l.startsWith("-") && !l.startsWith("---")).length : undefined;
        target.upsert(
          id,
          () => ({
            id,
            at,
            kind: "tool",
            tool: "Edit",
            text: file ? `Edit ${path.basename(file)}` : "Edit files",
            state: done ? (str(item.status) === "failed" ? "error" : "ok") : "run",
            ...(file ? { file } : {}),
            ...(diff ? { diff, add, del } : {}),
          }),
          (it) => {
            it.state = done ? (str(item.status) === "failed" ? "error" : "ok") : "run";
            if (done) it.ms = Math.max(0, Date.now() - Date.parse(it.at)) || undefined;
            if (diff) { it.diff = diff; it.add = add; it.del = del; }
          },
        );
        return;
      }

      if (type === "collabAgentToolCall") {
        const toolName = str(item.tool) || "subagent";
        const receivers = Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds.map(str).filter(Boolean) : [];
        const states = obj(item.agentsStates) ?? {};
        const model = str(item.model) || undefined;
        let subStateChanged = false;
        for (const [subId, rawSt] of Object.entries(states)) {
          if (!subId || subId === this.threadId) continue;
          const st = str(obj(rawSt)?.status);
          const sub = this.ensureSub(subId, { model });
          if (st === "pendingInit" || st === "running") {
            if (sub.stream.state !== "busy") {
              sub.stream.state = "busy";
              sub.stream.turnStartedAt ??= at;
              subStateChanged = true;
            }
          } else if (st === "completed" || st === "errored" || st === "interrupted" || st === "shutdown") {
            if (sub.stream.state === "busy") {
              sub.stream.finishRunning(st === "errored" ? "error" : "ok");
              sub.stream.state = "idle";
              sub.activeTurnId = null;
              if (st === "errored") sub.stream.failed = true;
              subStateChanged = true;
            }
          }
        }
        const firstSubId = receivers.find((r) => r !== this.threadId);
        const prompt = str(item.prompt);
        const subName = firstSubId ? this.ensureSub(firstSubId, { model }).name : undefined;
        const label =
          toolName === "spawnAgent"
            ? (prompt ? cut(mask(prompt.split("\n")[0]), 120) : subName || "Subagent")
            : toolName === "wait"
              ? `Wait for ${receivers.length > 1 ? `${receivers.length} subagents` : (subName || "subagent")}`
              : subName
                ? `${toolName} · ${subName}`
                : toolName;
        const id = `tool-${rawId}`;
        const failed = done && str(item.status) === "failed";
        target.upsert(
          id,
          () => ({
            id,
            at,
            kind: "tool",
            tool: "Agent",
            text: label,
            state: done ? (failed ? "error" : "ok") : "run",
            ...(prompt ? { detail: cutDetail(prompt) } : {}),
            ...(firstSubId ? { sub: firstSubId } : {}),
          }),
          (it) => {
            it.text = label;
            it.state = done ? (failed ? "error" : "ok") : "run";
            if (done) it.ms = Math.max(0, Date.now() - Date.parse(it.at)) || undefined;
            if (firstSubId) it.sub = firstSubId;
          },
        );
        if (subStateChanged) this.callbacks.onStateChange();
        return;
      }

      if (type === "subAgentActivity") {
        const subId = str(item.agentThreadId);
        const kind = str(item.kind);
        if (subId && subId !== this.threadId) {
          const agentPath = str(item.agentPath);
          const sub = this.ensureSub(subId, {
            name: agentPath ? path.basename(agentPath) : undefined,
            model: str(item.model) || undefined,
          });
          if ((kind === "started" || kind === "interacted") && sub.stream.state !== "busy") {
            sub.stream.state = "busy";
            sub.stream.turnStartedAt ??= at;
            this.callbacks.onStateChange();
          } else if ((kind === "completed" || kind === "interrupted") && sub.stream.state === "busy") {
            sub.stream.finishRunning(kind === "interrupted" ? "error" : "ok");
            sub.stream.state = "idle";
            sub.activeTurnId = null;
            this.callbacks.onStateChange();
          }
        }
        return;
      }
      return;
    }

    if (method === "thread/tokenUsage/updated") {
      const usage = obj(params.tokenUsage) ?? params;
      const last = obj(usage.last) ?? usage;
      const out = Number(last.outputTokens ?? last.output_tokens) || 0;
      const total = Number(last.totalTokens ?? last.inputTokens) || 0;
      if (out) target.wroteTokens += out;
      if (total) target.contextTokens = total;
      return;
    }

    if (method === "turn/completed" || method === "turn/failed" || method === "turn/interrupted") {
      const turn = obj(params.turn);
      const turnId = str(turn?.id) || str(params.turnId);
      const status = str(turn?.status) || (method === "turn/failed" ? "failed" : "completed");
      if (isSub) {
        const sub = this.ensureSub(tid);
        if (sub.activeTurnId && turnId && turnId !== sub.activeTurnId) return;
        sub.activeTurnId = null;
        sub.stream.finishRunning(status === "failed" ? "error" : "ok");
        sub.stream.state = "idle";
        if (status === "failed") sub.stream.failed = true;
        this.callbacks.onStateChange();
        return;
      }
      if (this.activeTurnId && turnId && turnId !== this.activeTurnId) return;
      this.activeTurnId = null;
      this.stream.finishRunning(status === "failed" ? "error" : "ok");
      if (status === "failed") {
        const err = obj(turn?.error);
        const info = err?.codexErrorInfo;
        this.stream.stop(str(err?.message) || str(params.error) || "Codex stopped before its work was done", {
          code: typeof info === "string" ? info : Object.keys(obj(info) ?? {})[0],
          id: `err-${++this.turnSeq}`,
        });
      } else {
        this.stream.state = "idle";
        this.stream.waitingFor = undefined;
      }
      this.callbacks.onStateChange();
      void this.refreshRateLimits();
    }
  }

  async sendTurn(input: TurnInput): Promise<void> {
    if (!this.child || !this.threadId) {
      if (!this.startOpts) throw new Error("Codex adapter not started");
      await this.start(this.startOpts);
    }
    this.stream.failed = false;
    this.stream.state = "busy";
    this.stream.waitingFor = undefined;
    this.stream.turnStartedAt = new Date().toISOString();
    if (input.handoffNote) {
      this.stream.push({ id: `handoff-${this.turnSeq + 1}`, at: this.stream.turnStartedAt, kind: "note", text: input.handoffNote });
    }
    const ids = [...(input.commentIds ?? []), ...(input.nodeIds ?? [])];
    if (input.systemNote) {
      this.stream.push({
        id: `sys-${++this.turnSeq}`,
        at: this.stream.turnStartedAt,
        kind: "note",
        text: cut(mask(input.systemNote), 1200),
        ...(ids.length ? { ids } : {}),
      });
    } else {
      this.stream.push({
        id: `you-${++this.turnSeq}`,
        at: this.stream.turnStartedAt,
        kind: "you",
        board: Boolean(input.commentIds?.length),
        text: cut(mask(input.displayText ?? input.text), 6000),
        ...(ids.length ? { ids } : {}),
      });
    }

    const fallbackPrefix = this.pendingFallbackContext ?? "";
    this.pendingFallbackContext = undefined;
    const baseText = fallbackPrefix + input.text;
    const text = this.firstTurnNeedsSystem && this.startOpts
      ? `${this.startOpts.systemPrompt}\n\n---\n\n${baseText}`
      : baseText;
    this.firstTurnNeedsSystem = false;

    const turnInput: Record<string, unknown>[] = [{ type: "text", text }];
    const turnParams: Record<string, unknown> = { threadId: this.threadId, input: turnInput };
    if (this.selectedModel && this.selectedModel !== AUTO_MODEL_ID) {
      turnParams.model = this.selectedModel;
      this.hadExplicitModel = true;
    } else if (this.hadExplicitModel && this.defaultModelId) {
      turnParams.model = this.defaultModelId;
      this.hadExplicitModel = false;
    }
    if (this.selectedEffort) {
      turnParams.effort = this.selectedEffort;
    }
    const res = await this.request("turn/start", turnParams).catch((e: Error) => {
      // Codex refused the turn: without this the tab shows work that never started.
      if (!this.closed && this.stream.working) {
        this.stream.stop(e.message, { id: `err-${++this.turnSeq}` });
        this.callbacks.onStateChange();
      }
      throw e;
    });
    const turn = obj(res.turn);
    this.activeTurnId = str(turn?.id) || str(res.turnId) || null;
    this.callbacks.onStateChange();
  }

  async interrupt(opts?: { silent?: boolean; note?: string }): Promise<void> {
    if (this.threadId && this.activeTurnId) {
      try {
        await this.request("turn/interrupt", { threadId: this.threadId, turnId: this.activeTurnId }, 4000);
      } catch {
        /* fallback */
      }
    }
    this.activeTurnId = null;
    this.stream.finishRunning("error");
    this.stream.state = "idle";
    this.stream.waitingFor = undefined;
    for (const sub of this.subagents.values()) {
      sub.activeTurnId = null;
      sub.stream.finishRunning("error");
      sub.stream.state = "idle";
    }
    if (!opts?.silent) {
      this.stream.push({ id: `stop-${++this.turnSeq}`, at: new Date().toISOString(), kind: "note", text: opts?.note ?? "Stopped by you" });
    }
    this.callbacks.onStateChange();
  }

  async close(): Promise<void> {
    this.closed = true;
    const child = this.child;
    this.child = null;
    if (child) {
      try { child.stdin?.end(); } catch { /* ignore */ }
      killProcessGroup(child, "SIGTERM");
      setTimeout(() => killProcessGroup(child, "SIGKILL"), 2500).unref();
    }
    this.stream.state = "ended";
    for (const sub of this.subagents.values()) sub.stream.state = "ended";
  }

  getState(): SessionState { return this.effectiveState(); }
  getWaitingFor(): string | undefined { return this.stream.waitingFor; }
  getStopped(): Stopped | undefined { return this.stream.stopped; }
  getLastAt(): string {
    let best = this.stream.lastAt;
    for (const sub of this.subagents.values()) {
      if (sub.stream.lastAt > best) best = sub.stream.lastAt;
    }
    return best;
  }
  getStream(since: number, sub?: string): StreamRead {
    if (sub) {
      const slot = this.subagents.get(sub);
      if (slot) return slot.stream.read(since);
      return { rev: 0, reset: true, items: [], state: "idle" };
    }
    const r = this.stream.read(since);
    r.state = this.effectiveState();
    return r;
  }
  getTeam(): AgentRow[] {
    const main = this.stream.teamRow("Codex");
    const subs: AgentRow[] = [];
    for (const sub of this.subagents.values()) {
      subs.push({ ...sub.stream.teamRow(sub.name), sub: sub.id });
    }
    return [main, ...subs];
  }
  getRateLimit(): RateLimitInfo | undefined { return this.rateLimit; }
}
