// Google Antigravity (and generic ACP) managed adapter: runs unmodified `agy acp --stdio` over JSON-RPC 2.0.
// Supports --dangerously-skip-permissions in bypass mode, interactive session/request_permission in ask mode,
// live agent_message_chunk / agent_thought_chunk / tool_call streaming, and session/cancel.
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { mask, type AgentRow, type SessionState, type Stopped, type StreamRead } from "../agent-stream.js";
import { parseAntigravityCatalog, updateLiveCatalog, type RateLimitInfo } from "../agent-detect.js";
import { AUTO_MODEL_ID, fitEffort } from "../agent-prefs.js";
import type { PermissionMode } from "../agent-trust.js";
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

export class AntigravityAdapter implements AgentAdapter {
  readonly provider = "antigravity" as const;
  private stream = new StreamBuffer();
  private child: ChildProcess | null = null;
  private startOpts: AdapterStartOpts | null = null;
  private buf = "";
  private rpcSeq = 1;
  private turnSeq = 0;
  private activeTurns = 0;
  private promptQueue: Promise<void> = Promise.resolve();
  private pending = new Map<number, PendingRpc>();
  private acpSessionId: string | null = null;
  private firstTurnNeedsSystem = false;
  private pendingFallbackContext?: string;
  private suppressReplay = false;
  private rateLimit?: RateLimitInfo;
  private selectedModel?: string;
  private selectedEffort?: string;
  private defaultModelId?: string;
  private currentModelId?: string;
  private currentEffort?: string;
  private supportedEfforts: string[] = [];
  private hasModelConfig = false;
  private hasThoughtConfig = false;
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
    return this.acpSessionId ?? undefined;
  }

  exportSnapshot() {
    return this.stream.exportSnapshot();
  }

  private sendRaw(msg: Record<string, unknown>): void {
    if (!this.child?.stdin?.writable) return;
    this.child.stdin.write(JSON.stringify(msg) + "\n");
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs = 30_000): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const id = this.rpcSeq++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`ACP ${method} timed out`));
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
    this.closed = false;
    if (opts.initialSnapshot && this.stream.rev === 0) {
      this.stream.hydrate(opts.initialSnapshot);
      this.turnSeq = Math.max(this.turnSeq, this.stream.rev + 10);
    }
    this.pendingFallbackContext = undefined;
    const args = ["acp", "--stdio", ...(this.permissionMode === "bypass" ? ["--dangerously-skip-permissions"] : [])];

    const child = spawn(opts.bin, args, {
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
      if (text && /error|auth|login/i.test(text)) this.callbacks.log(`agy stderr: ${text.slice(0, 200)}`);
    });

    child.on("exit", (code) => {
      if (this.child !== child) return;
      this.child = null;
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(new Error(`Antigravity ACP exited (${code ?? "?"})`));
      }
      this.pending.clear();
      this.stream.finishRunning(code === 0 ? "ok" : "error");
      this.stream.state = this.closed ? "ended" : "idle";
      this.callbacks.onStateChange();
    });

    const init = await this.request("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const caps = obj(init.agentCapabilities);
    const agyMeta = obj(obj(caps?._meta)?.antigravity);
    const supportsAppend = Boolean(obj(agyMeta?.systemPrompt)?.append);

    const sessionParams: Record<string, unknown> = {
      cwd: this.root,
      mcpServers: [],
      ...(supportsAppend ? { _meta: { antigravity: { systemPrompt: { append: opts.systemPrompt } } } } : {}),
    };
    let sess: Record<string, unknown> | null = null;
    this.acpSessionId = null;
    if (opts.resumeSessionId) {
      try {
        sess = await this.request("session/resume", { sessionId: opts.resumeSessionId, ...sessionParams }, 15_000);
        this.acpSessionId = str(sess.sessionId) || opts.resumeSessionId;
      } catch {
        this.suppressReplay = true;
        try {
          sess = await this.request("session/load", { sessionId: opts.resumeSessionId, cwd: this.root, mcpServers: [] }, 15_000);
          this.acpSessionId = str(sess.sessionId) || opts.resumeSessionId;
        } catch (e) {
          this.callbacks.log(`agy session resume/load fallback to session/new: ${(e as Error).message}`);
          this.pendingFallbackContext = opts.fallbackContext;
        } finally {
          this.suppressReplay = false;
        }
      }
    }
    if (!this.acpSessionId) {
      sess = await this.request("session/new", sessionParams);
      this.acpSessionId = str(sess.sessionId) || null;
      this.firstTurnNeedsSystem = !supportsAppend;
    } else {
      this.firstTurnNeedsSystem = false;
    }
    if (this.acpSessionId) {
      if (this.startOpts) this.startOpts = { ...this.startOpts, resumeSessionId: this.acpSessionId, initialSnapshot: undefined };
      this.callbacks.onSessionId?.(this.acpSessionId);
    }
    if (sess) this.syncConfigOptions(sess.configOptions, sess.models, true);
    await this.applyConfig();
  }

  private syncConfigOptions(rawConfigOptions: unknown, rawModels?: unknown, initial = false): void {
    const configs = Array.isArray(rawConfigOptions) ? rawConfigOptions.map(obj).filter((x): x is Record<string, unknown> => Boolean(x)) : [];
    const modelCfg = configs.find((c) => str(c.id) === "model" || str(c.category) === "model");
    const thoughtCfg = configs.find((c) => str(c.id) === "thought_level" || str(c.category) === "thought_level");
    this.hasModelConfig = Boolean(modelCfg);
    this.hasThoughtConfig = Boolean(thoughtCfg);
    if (modelCfg) {
      const cur = str(modelCfg.currentValue);
      if (cur) {
        this.currentModelId = cur;
        if (initial && !this.defaultModelId) this.defaultModelId = cur;
        const opts = Array.isArray(modelCfg.options) ? modelCfg.options.map(obj) : [];
        const match = opts.find((o) => str(o?.value) === cur);
        this.stream.model = str(match?.name) || cur;
      }
    }
    if (thoughtCfg) {
      const cur = str(thoughtCfg.currentValue);
      if (cur) this.currentEffort = cur;
      const opts = Array.isArray(thoughtCfg.options) ? thoughtCfg.options.map((o) => str(obj(o)?.value)).filter(Boolean) : [];
      this.supportedEfforts = opts;
    } else {
      this.supportedEfforts = [];
    }
    if (rawModels !== undefined) {
      const parsed = parseAntigravityCatalog(rawConfigOptions, rawModels);
      if (parsed.models.length) updateLiveCatalog("antigravity", parsed.models, parsed.defaultModelId);
    }
  }

  private async applyConfig(): Promise<void> {
    if (!this.child || !this.acpSessionId) return;
    const targetModel = this.selectedModel && this.selectedModel !== AUTO_MODEL_ID ? this.selectedModel : this.defaultModelId;
    if (this.hasModelConfig && targetModel && targetModel !== this.currentModelId) {
      try {
        const res = await this.request("session/set_config_option", {
          sessionId: this.acpSessionId,
          configId: "model",
          value: targetModel,
        }, 10_000);
        if (res.configOptions) this.syncConfigOptions(res.configOptions);
        else this.currentModelId = targetModel;
      } catch (e) {
        this.callbacks.log(`agy set model skipped: ${(e as Error).message}`);
      }
    }
    const targetEffort = fitEffort(this.selectedEffort, this.supportedEfforts);
    if (this.hasThoughtConfig && targetEffort && targetEffort !== this.currentEffort) {
      try {
        const res = await this.request("session/set_config_option", {
          sessionId: this.acpSessionId,
          configId: "thought_level",
          value: targetEffort,
        }, 10_000);
        if (res.configOptions) this.syncConfigOptions(res.configOptions);
        else this.currentEffort = targetEffort;
      } catch (e) {
        this.callbacks.log(`agy set effort skipped: ${(e as Error).message}`);
      }
    }
  }

  async configure(cfg: { model?: string; effort?: string }): Promise<void> {
    if (cfg.model !== undefined) this.selectedModel = cfg.model;
    if (cfg.effort !== undefined) this.selectedEffort = cfg.effort;
    if (this.startOpts) {
      this.startOpts = { ...this.startOpts, model: this.selectedModel, effort: this.selectedEffort };
    }
    if (this.child && this.acpSessionId) {
      await this.applyConfig();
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
        slot.reject(new Error(str(err?.message) || "Antigravity ACP error"));
      } else {
        slot.resolve(obj(msg.result) ?? {});
      }
      return;
    }

    // 2. Server-initiated permission request
    if (msg.id !== undefined && msg.method === "session/request_permission") {
      this.handlePermissionRequest(msg.id as number | string, obj(msg.params) ?? {});
      return;
    }

    // 3. Streaming update notification
    if (msg.method === "session/update") {
      if (this.suppressReplay) return;
      this.handleUpdate(obj(msg.params) ?? {});
    }
  }

  private handlePermissionRequest(rpcId: number | string, params: Record<string, unknown>): void {
    const options = Array.isArray(params.options) ? params.options.map(obj).filter((x): x is Record<string, unknown> => Boolean(x)) : [];
    const pickOption = (kinds: string[]) => options.find((o) => kinds.includes(str(o.kind)))?.optionId;
    const allowAlways = str(pickOption(["allow_always", "allow_once"]) ?? options[0]?.optionId);
    const allowOnce = str(pickOption(["allow_once", "allow_always"]) ?? options[0]?.optionId);
    const rejectOpt = str(pickOption(["reject_once", "reject_always"]));

    if (this.permissionMode === "bypass" && allowAlways) {
      this.sendRaw({ jsonrpc: "2.0", id: rpcId, result: { outcome: { outcome: "selected", optionId: allowAlways } } });
      return;
    }

    const tc = obj(params.toolCall);
    const tool = str(tc?.title) || str(tc?.kind) || "Tool";
    const summary = mask(str(tc?.title) || `Allow ${tool}?`).slice(0, 140);
    const detail = cutDetail(JSON.stringify(tc?.rawInput ?? params, null, 2));

    this.stream.state = "waiting";
    this.stream.waitingFor = summary;
    this.callbacks.onStateChange();

    this.callbacks.onApprovalRequest(
      { sessionId: this.id, provider: "antigravity", tool, summary, detail, allowSession: Boolean(allowAlways) },
      (decision) => {
        this.stream.state = "busy";
        this.stream.waitingFor = undefined;
        const chosen = decision === "allow_session" ? allowAlways : decision === "allow" ? allowOnce : rejectOpt;
        const outcome = chosen ? { outcome: "selected", optionId: chosen } : { outcome: "cancelled" };
        this.sendRaw({ jsonrpc: "2.0", id: rpcId, result: { outcome } });
        this.callbacks.onStateChange();
      },
    );
  }

  private handleUpdate(params: Record<string, unknown>): void {
    const u = obj(params.update) ?? params;
    const type = str(u.sessionUpdate) || str(u.type);
    const at = new Date().toISOString();

    if ((type === "agent_message_chunk" || type === "agent_thought_chunk" || type === "tool_call" || type === "tool_call_update") && this.stream.state === "idle") {
      this.stream.state = "busy";
      if (!this.stream.turnStartedAt) this.stream.turnStartedAt = at;
      this.callbacks.onStateChange();
    }

    const metaUsage = obj(obj(u._meta)?.usage) ?? obj(obj(u._meta)?.turnUsage) ?? obj(u.usage);
    if (metaUsage) {
      const outTok = Number(metaUsage.outputTokens ?? metaUsage.output_tokens) || 0;
      const inTok = Number(metaUsage.inputTokens ?? metaUsage.input_tokens) || 0;
      if (outTok > this.stream.wroteTokens) this.stream.wroteTokens = outTok;
      if (inTok) this.stream.contextTokens = inTok;
    }

    if (type === "agent_message_chunk") {
      const content = obj(u.content);
      const text = str(content?.text) || str(u.text);
      if (text) this.stream.appendText(`say-${this.turnSeq}`, "say", text);
      return;
    }

    if (type === "agent_thought_chunk") {
      const content = obj(u.content);
      const text = str(content?.text) || str(u.text);
      if (text) this.stream.appendText(`think-${this.turnSeq}`, "think", text);
      return;
    }

    if (type === "tool_call" || type === "tool_call_update") {
      const rawId = str(u.toolCallId) || `tc-${++this.turnSeq}`;
      const id = `tool-${rawId}`;
      const status = str(u.status);
      const state = status === "completed" ? "ok" : status === "failed" ? "error" : "run";
      const title = str(u.title) || str(u.kind) || "Tool";
      const rawIn = obj(u.rawInput);
      const cmd = str(rawIn?.CommandLine) || str(rawIn?.command);
      const file = str(rawIn?.Path) || str(rawIn?.path) || str(rawIn?.file_path) || undefined;
      const out = typeof u.rawOutput === "string" ? u.rawOutput : str(obj(u.rawOutput)?.output);
      const ids = isBoardCommand(cmd) ? extractBoardIds(cmd, out) : [];

      this.stream.upsert(
        id,
        () => ({
          id,
          at,
          kind: "tool",
          tool: str(u.kind) || title,
          text: cut(mask(file ? `${title} ${path.basename(file)}` : title), 180),
          state,
          ...(cmd || rawIn ? { detail: cutDetail(cmd || JSON.stringify(rawIn)) } : {}),
          ...(file ? { file } : {}),
          ...(out ? { out: shortOut(out) } : {}),
          ...(ids.length ? { ids } : {}),
        }),
        (it) => {
          if (status) it.state = state;
          if (state !== "run") it.ms = Math.max(0, Date.now() - Date.parse(it.at)) || undefined;
          if (out) it.out = shortOut(out);
          if (ids.length) it.ids = ids;
        },
      );
    }
  }

  async sendTurn(input: TurnInput): Promise<void> {
    if (!this.child || !this.acpSessionId) {
      if (!this.startOpts) throw new Error("Antigravity adapter not started");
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
    this.activeTurns++;
    this.callbacks.onStateChange();

    // Serialize `session/prompt` calls so rapid pin comments / follow-ups execute cleanly in order
    // without racing ACP or flipping state to "idle" while another turn is still running.
    this.promptQueue = this.promptQueue.then(async () => {
      if (this.closed || !this.acpSessionId) {
        this.activeTurns = Math.max(0, this.activeTurns - 1);
        return;
      }
      this.stream.state = "busy";
      this.stream.waitingFor = undefined;
      if (!this.stream.turnStartedAt) this.stream.turnStartedAt = new Date().toISOString();
      this.callbacks.onStateChange();
      try {
        const res = await this.request(
          "session/prompt",
          { sessionId: this.acpSessionId, prompt: [{ type: "text", text }] },
          30 * 60_000,
        );
        const usage = obj(obj(res._meta)?.turnUsage) ?? obj(obj(res._meta)?.usage) ?? obj(res.usage);
        if (usage) {
          this.stream.wroteTokens += Number(usage.outputTokens ?? usage.output_tokens) || 0;
          const total = Number(usage.inputTokens ?? usage.input_tokens) || 0;
          if (total) this.stream.contextTokens = total;
        }
        this.activeTurns = Math.max(0, this.activeTurns - 1);
        if (this.activeTurns === 0) {
          this.stream.finishRunning("ok");
          this.stream.state = "idle";
          this.stream.waitingFor = undefined;
        }
        this.callbacks.onStateChange();
      } catch (e) {
        const open = this.activeTurns > 0; // a stop by the person sets it to 0
        this.activeTurns = Math.max(0, this.activeTurns - 1);
        if (this.activeTurns === 0) {
          this.stream.finishRunning("error");
          this.stream.state = "idle";
          this.stream.waitingFor = undefined;
        }
        const id = `err-${++this.turnSeq}`;
        // With one more turn in the queue the agent goes on: that turn takes the state, the words stay in the talk.
        if (!this.closed && open) this.stream.stop((e as Error).message, { id });
        else if (!this.closed) this.stream.push({ id, at: new Date().toISOString(), kind: "note", text: cut(mask((e as Error).message), 1200) });
        this.callbacks.onStateChange();
      }
    });
  }

  async interrupt(opts?: { silent?: boolean; note?: string }): Promise<void> {
    if (this.acpSessionId) {
      this.sendRaw({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: this.acpSessionId } });
    }
    this.activeTurns = 0;
    this.stream.finishRunning("error");
    this.stream.state = "idle";
    this.stream.waitingFor = undefined;
    if (!opts?.silent) {
      this.stream.push({ id: `stop-${++this.turnSeq}`, at: new Date().toISOString(), kind: "note", text: opts?.note ?? "Stopped by you" });
    }
    this.callbacks.onStateChange();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.activeTurns = 0;
    const child = this.child;
    this.child = null;
    if (child) {
      try { child.stdin?.end(); } catch { /* ignore */ }
      killProcessGroup(child, "SIGTERM");
      setTimeout(() => killProcessGroup(child, "SIGKILL"), 2500).unref();
    }
    this.stream.state = "ended";
  }

  getState(): SessionState { return this.stream.state; }
  getWaitingFor(): string | undefined { return this.stream.waitingFor; }
  getStopped(): Stopped | undefined { return this.stream.stopped; }
  getLastAt(): string { return this.stream.lastAt; }
  getStream(since: number): StreamRead { return this.stream.read(since); }
  getTeam(): AgentRow[] { return [this.stream.teamRow("Antigravity")]; }
  getRateLimit(): RateLimitInfo | undefined { return this.rateLimit; }
}
