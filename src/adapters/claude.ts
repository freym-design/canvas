// Claude Code managed adapter: runs unmodified `claude -p` with stream-json both ways.
// Keeps one warm process alive per project session so follow-up messages start in ~0.4 s.
// Default permission mode is "bypass" (--permission-mode bypassPermissions --allow-dangerously-skip-permissions);
// in "ask" mode, attaches a temporary PermissionRequest hook bridged back to the Freym sidebar.
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { changeOf, commandOutput, mask, type AgentRow, type SessionState, type Stopped, type StreamRead } from "../agent-stream.js";
import { parseClaudeCatalog, updateLiveCatalog, updateLiveRateLimit, type RateLimitInfo } from "../agent-detect.js";
import { AUTO_MODEL_ID } from "../agent-prefs.js";
import { nodeSpawnSpec } from "../node-exec.js";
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

function summarizeTool(name: string, input: Record<string, unknown>): string {
  const lower = name.toLowerCase();
  const desc = str(input.description).trim();
  if (lower === "bash" && desc) return desc;
  if (lower === "bash" && str(input.command)) return str(input.command).split("\n")[0].slice(0, 120);
  const file = path.basename(str(input.file_path) || str(input.path));
  if (lower === "read" && file) return `Read ${file}`;
  if ((lower === "edit" || lower === "multiedit") && file) return `Edit ${file}`;
  if (lower === "write" && file) return `Write ${file}`;
  if (lower === "grep" || lower === "glob") return `Search ${str(input.pattern).slice(0, 80)}`.trim();
  return name;
}

export class ClaudeAdapter implements AgentAdapter {
  readonly provider = "claude" as const;
  private stream = new StreamBuffer();
  private child: ChildProcess | null = null;
  private startOpts: AdapterStartOpts | null = null;
  private settingsFile: string | null = null;
  private hookScriptFile: string | null = null;
  private buf = "";
  private turnSeq = 0;
  private activeMsgId = "";
  private activeTextId = "";
  private activeThinkId = "";
  /** The service's name for the error in the newest answer («rate_limit»); none after an answer without one. */
  private lastError = "";
  private callItemIds = new Map<string, string>();
  /** The commands that run now, by item: the session and the name of the file Claude Code writes their output to. */
  private printing = new Map<string, { sid: string; task: string }>();
  private rateLimit?: RateLimitInfo;
  private selectedModel?: string;
  private selectedEffort?: string;
  private vendorSessionId: string | null = null;
  private resumeUnverified = false;
  private pendingRetryTurn: TurnInput | null = null;
  private pendingFallbackContext?: string;
  private ctrlSeq = 0;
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
    return this.vendorSessionId ?? undefined;
  }

  exportSnapshot() {
    return this.stream.exportSnapshot();
  }

  async start(opts: AdapterStartOpts): Promise<void> {
    this.startOpts = opts;
    this.selectedModel = opts.model;
    this.selectedEffort = opts.effort;
    this.closed = false;
    if (opts.initialSnapshot) {
      this.stream.hydrate(opts.initialSnapshot);
      this.turnSeq = Math.max(this.turnSeq, this.stream.rev + 10);
    }
    this.vendorSessionId = opts.resumeSessionId ?? null;
    this.resumeUnverified = Boolean(this.vendorSessionId);
    this.pendingRetryTurn = null;
    this.pendingFallbackContext = undefined;
    this.spawnProcess(opts);
  }

  async configure(cfg: { model?: string; effort?: string }): Promise<void> {
    const nextModel = cfg.model ?? this.selectedModel;
    const nextEffort = cfg.effort ?? this.selectedEffort;
    const modelChanged = nextModel !== this.selectedModel;
    const effortChanged = nextEffort !== this.selectedEffort;
    this.selectedModel = nextModel;
    this.selectedEffort = nextEffort;
    if (this.startOpts) {
      this.startOpts = { ...this.startOpts, model: nextModel, effort: nextEffort };
    }
    if (!this.child || this.child.killed || !this.child.stdin?.writable) return;
    if (modelChanged) {
      const target = !nextModel || nextModel === AUTO_MODEL_ID ? "default" : nextModel;
      this.child.stdin.write(
        JSON.stringify({ type: "control_request", request_id: `cm-${++this.ctrlSeq}`, request: { subtype: "set_model", model: target } }) + "\n",
      );
    }
    if (effortChanged && nextEffort) {
      this.child.stdin.write(
        JSON.stringify({
          type: "control_request",
          request_id: `ce-${++this.ctrlSeq}`,
          request: { subtype: "apply_flag_settings", settings: { effortLevel: nextEffort } },
        }) + "\n",
      );
    }
  }

  private writeAskHookFiles(opts: AdapterStartOpts): string | null {
    if (!opts.serverPort || !opts.hookToken) return null;
    const base = path.join(os.tmpdir(), `freym-claude-hook-${process.pid}-${this.id.replace(/[^a-z0-9]/gi, "")}`);
    const script = `${base}.mjs`;
    const settings = `${base}.json`;
    const scriptBody = `import fs from "node:fs";
const input = fs.readFileSync(0, "utf8");
try {
  const res = await fetch("http://127.0.0.1:${opts.serverPort}/api/agents/internal/approval", {
    method: "POST",
    headers: { "content-type": "application/json", "x-freym-hook-token": ${JSON.stringify(opts.hookToken)} },
    body: input,
  });
  const j = await res.json();
  const behavior = j.decision === "allow" || j.decision === "allow_session" ? "allow" : "deny";
  const out = { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior, ...(behavior === "deny" && j.reason ? { message: j.reason } : {}) } } };
  process.stdout.write(JSON.stringify(out));
} catch {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: "Freym approval bridge unavailable" } } }));
}
`;
    fs.writeFileSync(script, scriptBody, { mode: 0o700 });
    const { execPath } = nodeSpawnSpec();
    const hookCmd = process.versions.electron
      ? `ELECTRON_RUN_AS_NODE=1 ${JSON.stringify(execPath)} ${JSON.stringify(script)}`
      : `${JSON.stringify(execPath)} ${JSON.stringify(script)}`;
    fs.writeFileSync(
      settings,
      JSON.stringify({
        hooks: {
          PermissionRequest: [{ matcher: "*", hooks: [{ type: "command", command: hookCmd, timeout: 300 }] }],
        },
      }),
      { mode: 0o600 },
    );
    this.hookScriptFile = script;
    this.settingsFile = settings;
    return settings;
  }

  private spawnProcess(opts: AdapterStartOpts): void {
    const args = [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      ...(this.vendorSessionId ? ["--resume", this.vendorSessionId] : []),
      "--append-system-prompt",
      opts.systemPrompt,
    ];
    if (this.selectedModel && this.selectedModel !== AUTO_MODEL_ID && this.selectedModel !== "default") {
      args.push("--model", this.selectedModel);
    }
    if (this.selectedEffort) {
      args.push("--effort", this.selectedEffort);
    }
    if (this.permissionMode === "bypass") {
      args.push("--permission-mode", "bypassPermissions", "--allow-dangerously-skip-permissions");
    } else {
      const settings = this.writeAskHookFiles(opts);
      if (settings) args.push("--settings", settings);
    }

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
        if (line) this.handleLine(line);
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      const text = mask(chunk.toString("utf8")).trim();
      if (this.resumeUnverified && /no conversation found|session.*not found|invalid session/i.test(text)) {
        this.callbacks.log(`claude resume unavailable (${this.vendorSessionId}); falling back to fresh session`);
        this.fallbackToFreshSession();
        return;
      }
      if (text && /error|unauth|login|rate.?limit/i.test(text)) {
        this.callbacks.log(`claude stderr: ${text.slice(0, 200)}`);
      }
    });

    child.on("error", (err) => {
      this.stream.finishRunning("error");
      this.stream.stop(`Claude Code failed to start: ${err.message}`, { id: `err-${++this.turnSeq}`, state: "ended" });
      this.callbacks.onStateChange();
    });

    child.on("exit", (code) => {
      if (this.child !== child) return;
      this.child = null;
      if (!this.closed && this.resumeUnverified && code && code !== 0 && this.pendingRetryTurn) {
        this.callbacks.log(`claude --resume exited (${code}); retrying with fresh session`);
        this.fallbackToFreshSession();
        return;
      }
      this.stream.finishRunning(code === 0 ? "ok" : "error");
      if (!this.closed && this.stream.working) {
        // In the middle of a turn, so not a stop by the person (that sets the state first). A signal gives no code.
        this.stream.stop(code ? `Claude Code exited (code ${code})` : "Claude Code exited before its work was done", { id: `exit-${++this.turnSeq}` });
      } else if (this.closed) {
        this.stream.state = "ended";
      }
      this.callbacks.onStateChange();
    });
  }

  private fallbackToFreshSession(): void {
    const retry = this.pendingRetryTurn;
    this.pendingRetryTurn = null;
    this.resumeUnverified = false;
    this.vendorSessionId = null;
    const old = this.child;
    this.child = null;
    if (old) killProcessGroup(old, "SIGTERM");
    if (!this.startOpts || this.closed) return;
    this.startOpts = { ...this.startOpts, resumeSessionId: undefined };
    this.pendingFallbackContext = this.startOpts.fallbackContext;
    this.spawnProcess(this.startOpts);
    const nextChild = this.child as ChildProcess | null;
    if (retry) {
      this.stream.state = "busy";
      const prefix = this.pendingFallbackContext ?? "";
      this.pendingFallbackContext = undefined;
      const payload = {
        type: "user",
        message: { role: "user", content: [{ type: "text", text: prefix + retry.text }] },
      };
      nextChild?.stdin?.write(JSON.stringify(payload) + "\n");
      this.callbacks.onStateChange();
    }
  }

  private handleLine(raw: string): void {
    let row: Record<string, unknown> | null;
    try {
      row = obj(JSON.parse(raw));
    } catch {
      return;
    }
    if (!row) return;
    const at = new Date().toISOString();

    const sid = str(row.session_id);
    if (sid && sid !== this.vendorSessionId && !(row.type === "result" && row.is_error && Number(row.num_turns ?? 0) === 0)) {
      this.vendorSessionId = sid;
      if (this.startOpts) this.startOpts = { ...this.startOpts, resumeSessionId: sid };
      this.callbacks.onSessionId?.(sid);
    }

    if (row.type === "control_response") {
      const outer = obj(row.response);
      const inner = obj(outer?.response) ?? outer;
      if (str(inner?.model)) this.stream.model = str(inner?.model);
      if (Array.isArray(inner?.models)) {
        const models = parseClaudeCatalog(inner!.models);
        if (models.length) updateLiveCatalog("claude", models);
      }
      return;
    }

    if (row.type === "system" && row.subtype === "init") {
      if (str(row.model)) this.stream.model = str(row.model);
      return;
    }

    // Stream-json has no output of a command before its end, but it names the command's task: `getStream` reads its file.
    if (row.type === "system" && row.subtype === "task_started") {
      const itemId = this.callItemIds.get(str(row.tool_use_id));
      if (itemId && this.stream.get(itemId)?.tool === "Bash") this.printing.set(itemId, { sid, task: str(row.task_id) });
      return;
    }

    if (row.type === "rate_limit_event") {
      const info = obj(row.rate_limit_info) ?? row;
      const pct = typeof info.remaining_percentage === "number"
        ? Math.round(info.remaining_percentage)
        : typeof info.utilization === "number"
          ? Math.max(0, Math.min(100, Math.round((1 - info.utilization) * 100)))
          : undefined;
      const resetsAt = str(info.resets_at) || (typeof info.resetsAt === "number" ? new Date(info.resetsAt * 1000).toISOString() : undefined);
      const rl: RateLimitInfo = {
        ...(pct !== undefined ? { remainingPct: pct, summary: `${pct}% left` } : {}),
        ...(resetsAt ? { resetsAt } : {}),
      };
      if (rl.summary || rl.resetsAt) {
        this.rateLimit = rl;
        updateLiveRateLimit("claude", rl);
        this.callbacks.onRateLimit(rl);
      }
      return;
    }

    if (row.type === "stream_event") {
      this.resumeUnverified = false;
      this.pendingRetryTurn = null;
      const ev = obj(row.event);
      if (!ev) return;
      if (ev.type === "message_start") {
        const m = obj(ev.message);
        this.activeMsgId = str(m?.id) || `m-${++this.turnSeq}`;
        this.activeTextId = "";
        this.activeThinkId = "";
        if (str(m?.model)) this.stream.model = str(m?.model);
      } else if (ev.type === "content_block_start") {
        const idx = Number(ev.index) || 0;
        const cb = obj(ev.content_block);
        if (cb?.type === "text") this.activeTextId = `${this.activeMsgId}.t${idx}`;
        else if (cb?.type === "thinking") this.activeThinkId = `${this.activeMsgId}.k${idx}`;
        else if (cb?.type === "tool_use") {
          const toolId = str(cb.id) || `${this.activeMsgId}.u${idx}`;
          const itemId = `tool-${toolId}`;
          this.callItemIds.set(toolId, itemId);
          this.stream.upsert(
            itemId,
            () => ({ id: itemId, at, kind: "tool", tool: str(cb.name), text: str(cb.name), state: "run" }),
            (it) => { it.tool = str(cb.name) || it.tool; },
          );
        }
      } else if (ev.type === "content_block_delta") {
        const delta = obj(ev.delta);
        if (delta?.type === "text_delta" && str(delta.text)) {
          const id = this.activeTextId || `${this.activeMsgId}.t0`;
          this.stream.appendText(id, "say", str(delta.text));
        } else if (delta?.type === "thinking_delta" && str(delta.thinking)) {
          const id = this.activeThinkId || `${this.activeMsgId}.k0`;
          this.stream.appendText(id, "think", str(delta.thinking));
        }
      }
      return;
    }

    if (row.type === "assistant") {
      this.resumeUnverified = false;
      this.pendingRetryTurn = null;
      this.lastError = str(row.error);
      const m = obj(row.message);
      const mid = str(m?.id) || this.activeMsgId || `a-${++this.turnSeq}`;
      if (str(m?.model)) this.stream.model = str(m?.model);
      const u = obj(m?.usage);
      if (u) {
        this.stream.wroteTokens += Number(u.output_tokens) || 0;
        const ctx = (Number(u.input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0);
        if (ctx) this.stream.contextTokens = ctx;
      }
      const content = Array.isArray(m?.content) ? m!.content : [];
      content.forEach((rawBlock, idx) => {
        const b = obj(rawBlock);
        if (!b) return;
        if (b.type === "text" && str(b.text).trim()) {
          const id = `${mid}.t${idx}`;
          const clean = cut(mask(str(b.text).trim()), 6000);
          this.stream.upsert(id, () => ({ id, at, kind: "say", text: clean }), (it) => { it.text = clean; });
        } else if (b.type === "thinking" && str(b.thinking).trim()) {
          const id = `${mid}.k${idx}`;
          const clean = cut(mask(str(b.thinking).trim()), 6000);
          this.stream.upsert(id, () => ({ id, at, kind: "think", text: clean }), (it) => { it.text = clean; });
        } else if (b.type === "tool_use") {
          const toolId = str(b.id) || `${mid}.u${idx}`;
          const itemId = this.callItemIds.get(toolId) ?? `tool-${toolId}`;
          this.callItemIds.set(toolId, itemId);
          const input = obj(b.input) ?? {};
          const name = str(b.name);
          const cmd = str(input.command);
          const file = str(input.file_path) || str(input.path) || undefined;
          const detail = cutDetail(cmd || file || str(input.query) || str(input.pattern) || JSON.stringify(input));
          const ids = isBoardCommand(cmd) ? extractBoardIds(cmd) : [];
          this.stream.upsert(
            itemId,
            () => ({
              id: itemId,
              at,
              kind: "tool",
              tool: name,
              text: cut(mask(summarizeTool(name, input)), 200),
              state: "run",
              ...(detail ? { detail } : {}),
              ...(file ? { file } : {}),
              ...(ids.length ? { ids } : {}),
            }),
            (it) => {
              it.tool = name;
              it.text = cut(mask(summarizeTool(name, input)), 200);
              if (detail) it.detail = detail;
              if (file) it.file = file;
              if (ids.length) it.ids = ids;
            },
          );
        }
      });
      return;
    }

    if (row.type === "user") {
      const m = obj(row.message);
      const results = (Array.isArray(m?.content) ? m!.content : []).map(obj).filter((b) => b?.type === "tool_result");
      for (const b of results) {
        if (!b) continue;
        const toolId = str(b.tool_use_id);
        const itemId = this.callItemIds.get(toolId);
        if (!itemId) continue;
        this.printing.delete(itemId);
        this.stream.clearLive(itemId);
        const outText = typeof b.content === "string"
          ? b.content
          : Array.isArray(b.content)
            ? b.content.map((x) => (obj(x)?.type === "text" ? str(obj(x)!.text) : "")).filter(Boolean).join("\n")
            : "";
        this.stream.upsert(
          itemId,
          () => ({ id: itemId, at, kind: "tool", text: "Tool", state: b.is_error ? "error" : "ok" }),
          (it) => {
            it.state = b.is_error ? "error" : "ok";
            it.ms = Math.max(0, Date.now() - Date.parse(it.at)) || undefined;
            if (outText.trim() && (b.is_error || !["Read", "Edit", "Write"].includes(it.tool ?? ""))) {
              it.out = shortOut(outText.trim());
            }
            // One row carries the result of one call: with two, whose change it is would be a guess.
            if (results.length === 1) Object.assign(it, changeOf(row.tool_use_result));
            if (it.tool === "Bash" && isBoardCommand(it.detail ?? "")) {
              const ids = extractBoardIds((it.ids ?? []).join(" "), outText);
              if (ids.length) it.ids = ids;
            }
          },
        );
      }
      return;
    }

    if (row.type === "result") {
      if (this.resumeUnverified && row.is_error && Number(row.num_turns ?? 0) === 0 && this.pendingRetryTurn) {
        this.callbacks.log("claude --resume returned immediate error; retrying with fresh session");
        this.fallbackToFreshSession();
        return;
      }
      this.resumeUnverified = false;
      this.pendingRetryTurn = null;
      this.stream.finishRunning(row.is_error ? "error" : "ok");
      const words = str(row.result) || (Array.isArray(row.errors) ? str(row.errors[0]) : "");
      if (row.is_error && this.stream.working) {
        this.stream.stop(words || "Claude Code stopped before its work was done", { code: this.lastError, id: `res-err-${++this.turnSeq}` });
      } else {
        // An error after a stop by the person: the words stand in the talk, but the agent is ready.
        this.stream.state = "idle";
        this.stream.waitingFor = undefined;
        if (row.is_error && words) this.stream.push({ id: `res-err-${++this.turnSeq}`, at, kind: "note", text: cut(mask(words), 1200) });
      }
      this.callbacks.onStateChange();
    }
  }

  async sendTurn(input: TurnInput): Promise<void> {
    if (!this.child || this.child.killed || !this.child.stdin?.writable) {
      if (!this.startOpts) throw new Error("Claude adapter not started");
      this.spawnProcess(this.startOpts);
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

    if (this.resumeUnverified) this.pendingRetryTurn = input;
    const prefix = this.pendingFallbackContext ?? "";
    this.pendingFallbackContext = undefined;
    const payload = {
      type: "user",
      message: {
        role: "user",
        content: [{ type: "text", text: prefix + input.text }],
      },
    };
    this.child?.stdin?.write(JSON.stringify(payload) + "\n");
    this.callbacks.onStateChange();
  }

  async interrupt(opts?: { silent?: boolean; note?: string }): Promise<void> {
    if (!this.child) return;
    killProcessGroup(this.child, "SIGINT");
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
    const child = this.child;
    this.child = null;
    if (child) {
      try { child.stdin?.end(); } catch { /* ignore */ }
      killProcessGroup(child, "SIGTERM");
      setTimeout(() => killProcessGroup(child, "SIGKILL"), 2500).unref();
    }
    for (const f of [this.settingsFile, this.hookScriptFile]) {
      if (f) try { fs.rmSync(f, { force: true }); } catch { /* ignore */ }
    }
    this.settingsFile = null;
    this.hookScriptFile = null;
    this.stream.state = "ended";
  }

  getState(): SessionState { return this.stream.state; }
  getWaitingFor(): string | undefined { return this.stream.waitingFor; }
  getStopped(): Stopped | undefined { return this.stream.stopped; }
  getLastAt(): string { return this.stream.lastAt; }
  getStream(since: number): StreamRead {
    for (const [itemId, { sid, task }] of this.printing) {
      if (this.stream.get(itemId)?.state === "run") this.stream.setLive(itemId, commandOutput(sid, task));
      else this.printing.delete(itemId);
    }
    return this.stream.read(since);
  }
  getTeam(): AgentRow[] { return [this.stream.teamRow("Claude Code")]; }
  getRateLimit(): RateLimitInfo | undefined { return this.rateLimit; }
}
