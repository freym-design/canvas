// Local subscription agent detection, guided OAuth login, and official vendor installers.
// Freym NEVER reads, copies, stores, or proxies vendor OAuth tokens: it spawns each vendor's
// unmodified local CLI (`claude`, `codex`, `agy`) and lets the CLI manage credentials natively.
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mask } from "./agent-stream.js";
import {
  AUTO_MODEL_ID,
  DEFAULT_PROVIDER_MODELS,
  resolveProviderPref,
  withSavedModelOption,
  type AgentModelOption,
} from "./agent-prefs.js";

export type ProviderId = "claude" | "codex" | "antigravity";

export const PROVIDERS: readonly ProviderId[] = ["claude", "codex", "antigravity"];

export type RateLimitInfo = {
  remainingPct?: number;
  resetsAt?: string;
  summary?: string;
};

export type LoginState = {
  inProgress: boolean;
  authUrl?: string;
  userCode?: string;
  needsCode?: boolean;
  error?: string;
  startedAt?: string;
};

export type InstallState = {
  inProgress: boolean;
  log: string[];
  error?: string;
  done?: boolean;
  startedAt?: string;
};

export type ProviderStatus = {
  id: ProviderId;
  label: string;
  installed: boolean;
  bin?: string;
  version?: string;
  auth: "signed_in" | "signed_out" | "unknown";
  plan?: string;
  rateLimit?: RateLimitInfo;
  models?: AgentModelOption[];
  selectedModel?: string;
  selectedEffort?: string;
  effortByModel?: Record<string, string>;
  login?: LoginState;
  install?: InstallState;
};

export const PROVIDER_LABELS: Record<ProviderId, string> = {
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
};

const ENV_BIN: Record<ProviderId, string> = {
  claude: "FREYM_CLAUDE_BIN",
  codex: "FREYM_CODEX_BIN",
  antigravity: "FREYM_AGY_BIN",
};

const BIN_NAME: Record<ProviderId, string> = {
  claude: "claude",
  codex: "codex",
  antigravity: "agy",
};

let cachedLoginPath: string | null | undefined;

/** Read the user's login-shell PATH once so Finder/Electron launches see nvm/fnm/homebrew/custom bins. */
function readLoginShellPath(): string {
  if (cachedLoginPath !== undefined) return cachedLoginPath ?? "";
  if (process.platform !== "darwin") {
    cachedLoginPath = "";
    return "";
  }
  const sh = process.env.SHELL && fs.existsSync(process.env.SHELL) ? process.env.SHELL : "/bin/zsh";
  try {
    const out = execFileSync(sh, ["-lc", 'printf %s "$PATH"'], {
      timeout: 2000,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    cachedLoginPath = out.trim();
  } catch {
    cachedLoginPath = "";
  }
  return cachedLoginPath;
}

/** Find newest versioned Node bin directories inside nvm / fnm if installed. */
function versionedNodeBins(home: string): string[] {
  const dirs: string[] = [];
  const scan = (base: string, tail: string[]) => {
    try {
      const entries = fs.readdirSync(base).sort().reverse();
      for (const name of entries.slice(0, 3)) {
        const candidate = path.join(base, name, ...tail);
        if (fs.existsSync(candidate)) dirs.push(candidate);
      }
    } catch {
      /* not installed */
    }
  };
  scan(path.join(home, ".nvm", "versions", "node"), ["bin"]);
  scan(path.join(home, "Library", "Application Support", "fnm", "node-versions"), ["installation", "bin"]);
  scan(path.join(home, ".fnm", "node-versions"), ["installation", "bin"]);
  return dirs;
}

/** Extra PATH directories so daemon/Electron processes find user-installed CLIs on macOS. */
export function augmentedPath(basePath = process.env.PATH ?? "", home = os.homedir()): string {
  const extras = [
    path.join(home, ".local", "bin"),
    path.join(home, ".claude", "local", "bin"),
    path.join(home, ".antigravity", "antigravity", "bin"),
    path.join(home, ".freym", "bin"),
    path.join(home, ".freym", "node", "bin"),
    path.join(home, ".bun", "bin"),
    path.join(home, ".npm-global", "bin"),
    path.join(home, ".volta", "bin"),
    path.join(home, ".local", "share", "mise", "shims"),
    path.join(home, ".asdf", "shims"),
    path.join(home, ".nodenv", "shims"),
    path.join(home, "Library", "pnpm"),
    path.join(home, ".yarn", "bin"),
    ...versionedNodeBins(home),
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/usr/local/bin",
    "/Applications/Antigravity.app/Contents/Resources/app/bin",
    ...readLoginShellPath().split(path.delimiter).filter(Boolean),
    "/usr/bin",
    "/bin",
  ];
  const parts = basePath.split(path.delimiter).filter(Boolean);
  const seen = new Set(parts);
  for (const dir of extras) {
    if (!seen.has(dir)) {
      parts.push(dir);
      seen.add(dir);
    }
  }
  return parts.join(path.delimiter);
}

/**
 * Scrubs agent-parent and API-key env vars inherited from whichever terminal/agent started `freym serve`,
 * so managed launches use the user's subscription plan cleanly and never trigger nested-session guards.
 */
export function cleanAgentEnv(extra: Record<string, string | undefined> = {}, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const keepKeys = base.FREYM_KEEP_API_KEYS === "1";
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    if (k === "CLAUDECODE" || (k.startsWith("CLAUDE_CODE_") && k !== "CLAUDE_CODE_OAUTH_TOKEN")) continue;
    if (k === "CODEX_THREAD_ID" || k === "CODEX_SESSION_ID" || k === "CODEX_SANDBOX") continue;
    if (k === "ANTIGRAVITY_AGENT" || k === "ANTIGRAVITY_CONVERSATION_ID" || k === "ANTIGRAVITY_TRAJECTORY_ID") continue;
    if (k === "GEMINI_CLI" || k === "GEMINI_SESSION_ID") continue;
    if (!keepKeys && (k === "ANTHROPIC_API_KEY" || k === "ANTHROPIC_AUTH_TOKEN" || k === "OPENAI_API_KEY")) continue;
    out[k] = v;
  }
  out.PATH = augmentedPath(out.PATH ?? "");
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete out[k];
    else out[k] = v;
  }
  return out;
}

function isExecutable(file: string): boolean {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveProviderBin(id: ProviderId, env: NodeJS.ProcessEnv = process.env): string | null {
  const override = env[ENV_BIN[id]];
  if (override) {
    if (override === "none" || override === "disabled") return null;
    if (override.includes(path.sep)) return isExecutable(override) ? override : null;
  }
  const name = override || BIN_NAME[id];
  for (const dir of augmentedPath(env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

function runCommand(bin: string, args: string[], timeoutMs = 4500, env = cleanAgentEnv()): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, env }, (err, stdout, stderr) => {
      const code = err && typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === "number"
        ? ((err as unknown as { code: number }).code)
        : err
          ? 1
          : 0;
      resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
    });
  });
}

function formatPlan(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const s = raw.trim().toLowerCase();
  if (s.startsWith("max")) return "Max";
  if (s === "prolite" || s === "pro_lite" || s === "pro") return "Pro";
  if (s === "plus") return "Plus";
  if (s === "team") return "Team";
  if (s === "enterprise") return "Enterprise";
  if (s === "free") return "Free";
  return raw.trim().slice(0, 24);
}

/** Probe Claude Code via `claude auth status --json` (never touches Keychain or token files). */
async function probeClaude(bin: string): Promise<Omit<ProviderStatus, "id" | "label" | "installed" | "bin">> {
  const timeout = 4500;
  const [ver, authRes] = await Promise.all([
    runCommand(bin, ["--version"], 3000),
    runCommand(bin, ["auth", "status", "--json"], timeout),
  ]);
  const version = ver.stdout.trim().split(/\s+/)[0] || undefined;
  try {
    const j = JSON.parse(authRes.stdout) as Record<string, unknown>;
    if (j.loggedIn === true) {
      const plan = formatPlan(j.subscriptionType ?? j.planTier) ?? (j.authMethod === "api_key" ? "API key" : undefined);
      return { version, auth: "signed_in", ...(plan ? { plan } : {}) };
    }
    if (j.loggedIn === false) return { version, auth: "signed_out" };
  } catch {
    /* older claude without --json */
    if (/logged\s*in|claude\.ai/i.test(authRes.stdout) && authRes.code === 0) return { version, auth: "signed_in" };
    if (/not\s+logged\s*in|signed\s*out/i.test(authRes.stdout + authRes.stderr)) return { version, auth: "signed_out" };
  }
  return { version, auth: "unknown" };
}

/** Probe Codex via `codex app-server` JSON-RPC handshake (`account/read` + `account/rateLimits/read`), with fast `codex login status` fallback. */
async function probeCodex(bin: string): Promise<Omit<ProviderStatus, "id" | "label" | "installed" | "bin">> {
  const ver = await runCommand(bin, ["--version"], 3000);
  const version = ver.stdout.trim().replace(/^codex-cli\s+/i, "").split(/\s+/)[0] || undefined;
  const rpcTimeout = 4500;
  const rpcRes = await new Promise<Omit<ProviderStatus, "id" | "label" | "installed" | "bin">>((resolve) => {
    const child = spawn(bin, ["app-server"], { stdio: ["pipe", "pipe", "pipe"], env: cleanAgentEnv() });
    let buf = "";
    let account: Record<string, unknown> | null = null;
    let limits: Record<string, unknown> | null = null;
    let modelsRes: Record<string, unknown> | null = null;
    let modelsGrace: ReturnType<typeof setTimeout> | null = null;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (modelsGrace) clearTimeout(modelsGrace);
      try { child.kill("SIGTERM"); } catch { /* gone */ }
      let auth: ProviderStatus["auth"] = "unknown";
      let plan: string | undefined;
      let rateLimit: RateLimitInfo | undefined;
      if (account) {
        const acc = account.account as Record<string, unknown> | null | undefined;
        if (acc && typeof acc === "object") {
          auth = "signed_in";
          plan = formatPlan(acc.planType) ?? (acc.type === "apiKey" ? "API key" : undefined);
        } else {
          auth = "signed_out";
        }
      }
      const primary = (limits?.rateLimits as Record<string, unknown> | undefined)?.primary as Record<string, unknown> | undefined;
      if (primary && typeof primary.usedPercent === "number") {
        const remainingPct = Math.max(0, Math.min(100, Math.round(100 - primary.usedPercent)));
        const resetsAt = typeof primary.resetsAt === "number" ? new Date(primary.resetsAt * 1000).toISOString() : undefined;
        rateLimit = { remainingPct, ...(resetsAt ? { resetsAt } : {}), summary: `${remainingPct}% left` };
      }
      if (modelsRes?.data) {
        const parsed = parseCodexCatalog(modelsRes.data);
        if (parsed.models.length > 1) updateLiveCatalog("codex", parsed.models, parsed.defaultModelId);
      }
      resolve({ version, auth, ...(plan ? { plan } : {}), ...(rateLimit ? { rateLimit } : {}) });
    };
    const timer = setTimeout(finish, rpcTimeout);
    const send = (msg: Record<string, unknown>) => {
      try { child.stdin.write(JSON.stringify(msg) + "\n"); } catch { /* closed */ }
    };
    child.on("error", finish);
    child.on("exit", finish);
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg: Record<string, unknown>;
        try { msg = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
        if (msg.id === 1 && msg.result) {
          send({ jsonrpc: "2.0", method: "initialized", params: {} });
          send({ jsonrpc: "2.0", id: 2, method: "account/read", params: {} });
          send({ jsonrpc: "2.0", id: 3, method: "account/rateLimits/read", params: {} });
          send({ jsonrpc: "2.0", id: 4, method: "model/list", params: {} });
        } else if (msg.id === 2) {
          account = (msg.result as Record<string, unknown>) ?? {};
          if (!account.account || (limits !== null && modelsRes !== null)) finish();
          else if (limits !== null && !modelsGrace) {
            modelsGrace = setTimeout(finish, 250);
            modelsGrace.unref?.();
          }
        } else if (msg.id === 3) {
          limits = (msg.result as Record<string, unknown>) ?? {};
          if (account !== null && modelsRes !== null) finish();
          else if (account !== null && !modelsGrace) {
            modelsGrace = setTimeout(finish, 250);
            modelsGrace.unref?.();
          }
        } else if (msg.id === 4) {
          modelsRes = (msg.result as Record<string, unknown>) ?? {};
          if (account !== null && limits !== null) finish();
        }
      }
    });
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "freym", version: "0.6.2" } } });
  });
  if (rpcRes.auth !== "unknown") return rpcRes;
  const st = await runCommand(bin, ["login", "status"], 4000);
  const txt = `${st.stdout}\n${st.stderr}`;
  if (/logged\s*in/i.test(txt) && !/not\s+logged\s*in/i.test(txt) && st.code === 0) return { ...rpcRes, auth: "signed_in" };
  if (/not\s+logged\s*in|no\s+credentials|logged\s*out/i.test(txt)) return { ...rpcRes, auth: "signed_out" };
  return rpcRes;
}

/** Probe Google Antigravity (`agy`) via `--version` and `agy usage --json`. */
async function probeAntigravity(bin: string): Promise<Omit<ProviderStatus, "id" | "label" | "installed" | "bin">> {
  const [ver, usageRes] = await Promise.all([
    runCommand(bin, ["--version"], 3000),
    runCommand(bin, ["usage", "--json"], 5000),
  ]);
  const version = ver.stdout.trim().split(/\s+/)[0] || undefined;
  try {
    const j = JSON.parse(usageRes.stdout) as Record<string, unknown>;
    if (j.status === "SUCCESS") {
      let rateLimit: RateLimitInfo | undefined;
      const resp = typeof j.response === "string" ? j.response : "";
      const m = /Five Hour Limit Remaining\s+(\d+)%(?:\s+(\S+))?/i.exec(resp) ?? /Weekly Limit Remaining\s+(\d+)%(?:\s+(\S+))?/i.exec(resp);
      if (m) {
        const remainingPct = Number(m[1]);
        rateLimit = { remainingPct, ...(m[2] ? { resetsAt: m[2] } : {}), summary: `${remainingPct}% left` };
      }
      return { version, auth: "signed_in", plan: "Google", ...(rateLimit ? { rateLimit } : {}) };
    }
    const errText = JSON.stringify(j);
    if (/not\s+logged|unauth|sign\s*in|login/i.test(errText)) return { version, auth: "signed_out" };
  } catch {
    if (/not\s+logged|unauth|sign\s*in|login/i.test(usageRes.stdout + usageRes.stderr)) return { version, auth: "signed_out" };
  }
  return { version, auth: "unknown" };
}

// ---------------------------------------------------------------- cache + live login/install states

const CACHE_MS = 15_000;
const LOGIN_TIMEOUT_MS = 10 * 60_000;
let cached: { at: number; providers: ProviderStatus[] } | null = null;
let inflight: Promise<ProviderStatus[]> | null = null;
let cacheEpoch = 0;

type ActiveLogin = {
  state: LoginState;
  child?: ChildProcess;
  timer?: ReturnType<typeof setTimeout>;
  cancel: () => void;
};
const activeLogins = new Map<ProviderId, ActiveLogin>();

function clearActiveLogin(id: ProviderId, killChild = true): void {
  const entry = activeLogins.get(id);
  if (!entry) return;
  if (entry.timer) clearTimeout(entry.timer);
  entry.state.inProgress = false;
  if (killChild) {
    try { entry.child?.kill("SIGTERM"); } catch { /* gone */ }
  }
  activeLogins.delete(id);
}

function armLoginTimeout(id: ProviderId, entry: ActiveLogin): void {
  const timer = setTimeout(() => {
    if (activeLogins.get(id) !== entry) return;
    entry.state.inProgress = false;
    entry.state.error = `${PROVIDER_LABELS[id]} sign-in timed out — try again`;
    try { entry.child?.kill("SIGTERM"); } catch { /* gone */ }
    // Keep the timed-out state in activeLogins so the next UI poll receives the error (clears on retry/cancel/signed_in).
    invalidateProviderCache();
  }, LOGIN_TIMEOUT_MS);
  timer.unref?.();
  entry.timer = timer;
}

export function hasActiveProviderLogins(): boolean {
  for (const entry of activeLogins.values()) {
    if (entry.state.inProgress) return true;
  }
  return false;
}

type ActiveInstall = {
  state: InstallState;
  child?: ChildProcess;
};
const activeInstalls = new Map<ProviderId, ActiveInstall>();

/** Live rate limits pushed from active adapters override probe cache immediately. */
const liveRateLimits = new Map<ProviderId, RateLimitInfo>();

// ---------------------------------------------------------------- model & effort catalog cache

const CATALOG_TTL_MS = 10 * 60_000;
type CatalogEntry = { at: number; models: AgentModelOption[]; defaultModelId?: string };
const catalogCache = new Map<ProviderId, CatalogEntry>();
const catalogProbes = new Map<ProviderId, ChildProcess>();

const asObj = (v: unknown): Record<string, unknown> | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const asStr = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** Parse Claude Code's `control_response.models` into clean Recommended + alias model options. */
export function parseClaudeCatalog(rawModels: unknown): AgentModelOption[] {
  if (!Array.isArray(rawModels)) return [];
  const entries = rawModels.map(asObj).filter((x): x is Record<string, unknown> => Boolean(x));
  if (!entries.length) return [];

  const toEfforts = (m: Record<string, unknown>): string[] => {
    if (m.supportsEffort === false) return [];
    const arr = Array.isArray(m.supportedEffortLevels) ? m.supportedEffortLevels : [];
    const out = arr.map((x) => asStr(x)).filter(Boolean);
    return out.length ? out : (m.supportsEffort ? ["low", "medium", "high"] : []);
  };

  const defEntry = entries.find((m) => asStr(m.value) === "default");
  const explicit = entries.filter((m) => asStr(m.value) && asStr(m.value) !== "default");
  // Prefer short family aliases (opus, fable, sonnet, haiku) so the picker stays crisp; fall back to top 6 if none.
  const aliases = explicit.filter((m) => !asStr(m.value).startsWith("claude-"));
  const chosen = aliases.length ? aliases : explicit.slice(0, 6);

  const recommendedEfforts = defEntry ? toEfforts(defEntry) : (chosen[0] ? toEfforts(chosen[0]) : ["low", "medium", "high", "xhigh", "max"]);
  const recommendedHint = asStr(chosen[0]?.displayName) || undefined;
  const out: AgentModelOption[] = [
    {
      id: AUTO_MODEL_ID,
      label: "Recommended",
      efforts: recommendedEfforts,
      defaultEffort: "high",
      ...(recommendedHint ? { recommendedLabel: recommendedHint } : {}),
    },
  ];
  for (const m of chosen) {
    const id = asStr(m.value);
    const label = asStr(m.displayName) || id;
    const efforts = toEfforts(m);
    out.push({ id, label, efforts, ...(efforts.length ? { defaultEffort: efforts.includes("high") ? "high" : efforts[0] } : {}) });
  }
  return out;
}

/** Parse Codex `model/list` `data` array into Recommended + non-hidden model options. */
export function parseCodexCatalog(rawData: unknown): { models: AgentModelOption[]; defaultModelId?: string } {
  if (!Array.isArray(rawData)) return { models: [] };
  const items = rawData
    .map(asObj)
    .filter((x): x is Record<string, unknown> => x !== null && !x.hidden);
  if (!items.length) return { models: [] };

  const toEfforts = (m: Record<string, unknown>): string[] => {
    const arr = Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts : [];
    return arr
      .map((x) => (typeof x === "string" ? x.trim() : asStr(asObj(x)?.reasoningEffort)))
      .filter(Boolean);
  };

  const def = items.find((m) => m.isDefault === true) ?? items[0];
  const defId = asStr(def.id || def.model) || undefined;
  const defLabel = asStr(def.displayName) || defId;
  const defEfforts = toEfforts(def);
  const defDefaultEffort = asStr(def.defaultReasoningEffort) || (defEfforts.includes("medium") ? "medium" : defEfforts[0]);

  const out: AgentModelOption[] = [
    {
      id: AUTO_MODEL_ID,
      label: "Recommended",
      efforts: defEfforts.length ? defEfforts : ["low", "medium", "high", "xhigh", "max"],
      ...(defDefaultEffort ? { defaultEffort: defDefaultEffort } : {}),
      ...(defLabel ? { recommendedLabel: defLabel } : {}),
    },
  ];
  for (const m of items.slice(0, 10)) {
    const id = asStr(m.id || m.model);
    if (!id) continue;
    const label = asStr(m.displayName) || id;
    const efforts = toEfforts(m);
    const defaultEffort = asStr(m.defaultReasoningEffort) || (efforts.includes("medium") ? "medium" : efforts[0]);
    out.push({ id, label, efforts, ...(defaultEffort ? { defaultEffort } : {}) });
  }
  return { models: out, defaultModelId: defId };
}

/** Parse Antigravity ACP `session/new` `configOptions` + `models` into Recommended + model options with exact efforts. */
export function parseAntigravityCatalog(
  rawConfigOptions: unknown,
  rawModels: unknown,
): { models: AgentModelOption[]; defaultModelId?: string } {
  const configs = Array.isArray(rawConfigOptions) ? rawConfigOptions.map(asObj).filter((x): x is Record<string, unknown> => Boolean(x)) : [];
  const modelCfg = configs.find((c) => asStr(c.id) === "model" || asStr(c.category) === "model");
  const thoughtCfg = configs.find((c) => asStr(c.id) === "thought_level" || asStr(c.category) === "thought_level");
  const modelOpts = Array.isArray(modelCfg?.options) ? modelCfg!.options.map(asObj).filter((x): x is Record<string, unknown> => Boolean(x)) : [];
  if (!modelOpts.length) return { models: [] };

  const thoughtOrder = Array.isArray(thoughtCfg?.options)
    ? thoughtCfg!.options.map((o) => asStr(asObj(o)?.value)).filter(Boolean)
    : ["low", "medium", "high", "xhigh"];
  const defaultThought = asStr(thoughtCfg?.currentValue) || "high";
  const defaultModelId = asStr(modelCfg?.currentValue) || asStr(modelOpts[0]?.value) || undefined;

  // Derive per-model supported efforts from models.availableModels suffixes (e.g. gemini-4-neon-xhigh, claude-opus-5-5-high).
  const avail = Array.isArray(asObj(rawModels)?.availableModels)
    ? (asObj(rawModels)!.availableModels as unknown[]).map((x) => asStr(asObj(x)?.modelId)).filter(Boolean)
    : [];
  const effortsFor = (baseId: string): string[] => {
    if (!avail.length) return thoughtOrder;
    const prefix = `${baseId}-`;
    const found = new Set<string>();
    for (const full of avail) {
      if (full.startsWith(prefix)) {
        const suffix = full.slice(prefix.length);
        if (thoughtOrder.includes(suffix)) found.add(suffix);
      }
    }
    if (found.size > 0) return thoughtOrder.filter((e) => found.has(e));
    // Models listed verbatim without effort suffixes (e.g. Orchestrator) don't expose effort levels.
    if (avail.includes(baseId)) return [];
    return thoughtOrder;
  };

  const defEntry = modelOpts.find((o) => asStr(o.value) === defaultModelId) ?? modelOpts[0];
  const defEfforts = defaultModelId ? effortsFor(defaultModelId) : thoughtOrder;
  const out: AgentModelOption[] = [
    {
      id: AUTO_MODEL_ID,
      label: "Recommended",
      efforts: defEfforts,
      ...(defEfforts.length ? { defaultEffort: defEfforts.includes(defaultThought) ? defaultThought : defEfforts[0] } : {}),
      ...(asStr(defEntry?.name) ? { recommendedLabel: asStr(defEntry!.name) } : {}),
    },
  ];
  for (const o of modelOpts) {
    const id = asStr(o.value);
    if (!id) continue;
    const label = asStr(o.name) || id;
    const efforts = effortsFor(id);
    out.push({
      id,
      label,
      efforts,
      ...(efforts.length ? { defaultEffort: efforts.includes(defaultThought) ? defaultThought : efforts[0] } : {}),
    });
  }
  return { models: out, defaultModelId };
}

export function updateLiveCatalog(id: ProviderId, models: AgentModelOption[], defaultModelId?: string): void {
  if (!models.length) return;
  catalogCache.set(id, { at: Date.now(), models, defaultModelId });
}

export function getCachedCatalog(id: ProviderId): { models: AgentModelOption[]; defaultModelId?: string } {
  const hit = catalogCache.get(id);
  if (hit && hit.models.length) return { models: hit.models, defaultModelId: hit.defaultModelId };
  return { models: DEFAULT_PROVIDER_MODELS[id] };
}

/** Background non-blocking catalog discovery for Claude Code and Antigravity (Codex is discovered inside probeCodex). */
function triggerCatalogProbe(id: ProviderId, bin?: string): void {
  if (!bin || id === "codex") return;
  const hit = catalogCache.get(id);
  if (hit && Date.now() - hit.at < CATALOG_TTL_MS) return;
  if (catalogProbes.has(id)) return;

  if (id === "claude") {
    const child = spawn(bin, ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"], {
      stdio: ["pipe", "pipe", "ignore"],
      env: cleanAgentEnv(),
    });
    catalogProbes.set(id, child);
    let buf = "";
    const done = () => {
      clearTimeout(timer);
      if (catalogProbes.get(id) === child) catalogProbes.delete(id);
      try { child.kill("SIGTERM"); } catch { /* gone */ }
    };
    const timer = setTimeout(done, 6000);
    timer.unref?.();
    child.on("error", done);
    child.on("exit", done);
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = asObj(JSON.parse(line));
          if (msg?.type === "control_response") {
            const resp = asObj(asObj(msg.response)?.response) ?? asObj(msg.response);
            const models = parseClaudeCatalog(resp?.models);
            if (models.length) updateLiveCatalog("claude", models);
            done();
            return;
          }
          if (msg?.type === "result") {
            done();
            return;
          }
        } catch { /* ignore */ }
      }
    });
    try {
      child.stdin.write(JSON.stringify({ type: "control_request", request_id: "cat1", request: { subtype: "initialize" } }) + "\n");
    } catch {
      done();
    }
    return;
  }

  if (id === "antigravity") {
    const child = spawn(bin, ["acp", "--stdio"], {
      stdio: ["pipe", "pipe", "ignore"],
      env: cleanAgentEnv(),
    });
    catalogProbes.set(id, child);
    let buf = "";
    const done = () => {
      clearTimeout(timer);
      if (catalogProbes.get(id) === child) catalogProbes.delete(id);
      try { child.kill("SIGTERM"); } catch { /* gone */ }
    };
    const timer = setTimeout(done, 8000);
    timer.unref?.();
    const send = (m: Record<string, unknown>) => {
      try { child.stdin.write(JSON.stringify(m) + "\n"); } catch { /* closed */ }
    };
    child.on("error", done);
    child.on("exit", done);
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = asObj(JSON.parse(line));
          if (msg?.id === 1 && msg.result) {
            send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd: os.homedir(), mcpServers: [] } });
          } else if (msg?.id === 2) {
            const res = asObj(msg.result);
            if (res) {
              const parsed = parseAntigravityCatalog(res.configOptions, res.models);
              if (parsed.models.length) updateLiveCatalog("antigravity", parsed.models, parsed.defaultModelId);
            }
            done();
            return;
          }
        } catch { /* ignore */ }
      }
    });
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: {} } });
  }
}

export function updateLiveRateLimit(id: ProviderId, info: RateLimitInfo): void {
  liveRateLimits.set(id, info);
}

export function invalidateProviderCache(): void {
  cacheEpoch++;
  cached = null;
  inflight = null;
}

function attachOverlays(list: ProviderStatus[]): ProviderStatus[] {
  return list.map((p) => {
    if (p.auth === "signed_in" && activeLogins.has(p.id)) {
      clearActiveLogin(p.id, true);
    }
    const login = p.auth === "signed_in" ? undefined : activeLogins.get(p.id)?.state;
    const install = activeInstalls.get(p.id)?.state;
    const rateLimit = liveRateLimits.get(p.id) ?? p.rateLimit;
    if (p.installed && p.auth === "signed_in") triggerCatalogProbe(p.id, p.bin);
    const models = withSavedModelOption(p.id, getCachedCatalog(p.id).models);
    const pref = resolveProviderPref(p.id, models);
    return {
      ...p,
      models,
      selectedModel: pref.model,
      ...(pref.effort ? { selectedEffort: pref.effort } : {}),
      effortByModel: pref.effortByModel,
      ...(rateLimit ? { rateLimit } : {}),
      ...(login ? { login: { ...login } } : {}),
      ...(install ? { install: { ...install, log: install.log.slice(-20) } } : {}),
    };
  });
}

export async function detectProviders(force = false): Promise<ProviderStatus[]> {
  if (!force && cached && Date.now() - cached.at < CACHE_MS) return attachOverlays(cached.providers);
  if (!force && inflight) return attachOverlays(await inflight);
  const epoch = cacheEpoch;
  const run = (async () => {
    const results = await Promise.all(
      PROVIDERS.map(async (id): Promise<ProviderStatus> => {
        const bin = resolveProviderBin(id);
        if (!bin) return { id, label: PROVIDER_LABELS[id], installed: false, auth: "signed_out" };
        try {
          const info =
            id === "claude" ? await probeClaude(bin) : id === "codex" ? await probeCodex(bin) : await probeAntigravity(bin);
          return { id, label: PROVIDER_LABELS[id], installed: true, bin, ...info };
        } catch {
          return { id, label: PROVIDER_LABELS[id], installed: true, bin, auth: "unknown" };
        }
      }),
    );
    if (epoch === cacheEpoch) cached = { at: Date.now(), providers: results };
    return results;
  })();
  inflight = run.finally(() => {
    if (inflight === run) inflight = null;
  });
  return attachOverlays(await run);
}

// ---------------------------------------------------------------- guided login

export async function startProviderLogin(id: ProviderId): Promise<LoginState> {
  const existing = activeLogins.get(id);
  if (existing?.state.inProgress) return { ...existing.state };
  const bin = resolveProviderBin(id);
  if (!bin) return { inProgress: false, error: `${PROVIDER_LABELS[id]} is not installed on this Mac` };

  // Avoid spawning a headless login prompt if this provider is already authenticated.
  try {
    const fresh = await detectProviders(true);
    if (fresh.find((p) => p.id === id)?.auth === "signed_in") {
      clearActiveLogin(id, true);
      return { inProgress: false };
    }
  } catch { /* fall through and start login */ }

  const state: LoginState = { inProgress: true, startedAt: new Date().toISOString() };
  if (id === "codex") {
    return new Promise((resolve) => {
      const child = spawn(bin, ["app-server"], { stdio: ["pipe", "pipe", "pipe"], env: cleanAgentEnv() });
      let buf = "";
      let loginId: string | undefined;
      let resolved = false;
      const cleanup = () => {
        try { child.kill("SIGTERM"); } catch { /* gone */ }
      };
      const entry: ActiveLogin = {
        state,
        child,
        cancel: () => {
          if (loginId) {
            try { child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 99, method: "account/login/cancel", params: { loginId } }) + "\n"); } catch { /* closed */ }
          }
          state.inProgress = false;
          state.error = "Cancelled";
          cleanup();
          activeLogins.delete(id);
        },
      };
      activeLogins.set(id, entry);
      armLoginTimeout(id, entry);
      const send = (m: Record<string, unknown>) => {
        try { child.stdin.write(JSON.stringify(m) + "\n"); } catch { /* closed */ }
      };
      const done = (err?: string) => {
        if (entry.timer) clearTimeout(entry.timer);
        state.inProgress = false;
        if (err) state.error = err;
        else {
          delete state.error;
          activeLogins.delete(id);
        }
        invalidateProviderCache();
        cleanup();
        if (!resolved) {
          resolved = true;
          resolve({ ...state });
        }
      };
      const urlTimer = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          resolve({ ...state });
        }
      }, 4500);
      child.on("error", (e) => {
        clearTimeout(urlTimer);
        done(e.message);
      });
      child.on("exit", (code) => {
        clearTimeout(urlTimer);
        if (state.inProgress) done(code === 0 ? undefined : "Codex sign-in closed before finishing");
      });
      child.stdout.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let msg: Record<string, unknown>;
          try { msg = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
          if (msg.id === 1 && msg.result) {
            send({ jsonrpc: "2.0", method: "initialized", params: {} });
            send({ jsonrpc: "2.0", id: 2, method: "account/login/start", params: { type: "chatgpt" } });
          } else if (msg.id === 2) {
            const res = (msg.result ?? {}) as Record<string, unknown>;
            if (typeof res.authUrl === "string") state.authUrl = res.authUrl;
            if (typeof res.loginId === "string") loginId = res.loginId;
            if (msg.error) {
              clearTimeout(urlTimer);
              done(String((msg.error as Record<string, unknown>).message ?? "Could not start Codex sign-in"));
            } else if (!resolved) {
              clearTimeout(urlTimer);
              resolved = true;
              resolve({ ...state });
            }
          } else if (msg.method === "account/login/completed" || (msg.method === "account/updated" && (msg.params as Record<string, unknown> | undefined)?.authMode)) {
            const p = (msg.params ?? {}) as Record<string, unknown>;
            if (p.error) done(String(p.error));
            else done();
          }
        }
      });
      send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "freym", version: "0.6.2" } } });
    });
  }

  // Claude (`claude auth login`) and Antigravity (`agy acp --login`) open the default browser directly
  const args = id === "claude" ? ["auth", "login"] : ["acp", "--login"];
  const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], env: cleanAgentEnv() });
  const entry: ActiveLogin = {
    state,
    child,
    cancel: () => {
      state.error = "Cancelled";
      clearActiveLogin(id, true);
    },
  };
  activeLogins.set(id, entry);
  armLoginTimeout(id, entry);

  const watchUrl = (chunk: Buffer) => {
    const s = chunk.toString("utf8").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
    const m = /https:\/\/[^\s"'<>]+/.exec(s);
    if (m && !state.authUrl) state.authUrl = m[0];
  };
  child.stdout?.on("data", watchUrl);
  child.stderr?.on("data", watchUrl);
  child.on("error", (e) => {
    if (entry.timer) clearTimeout(entry.timer);
    state.inProgress = false;
    state.error = e.message;
    invalidateProviderCache();
  });
  child.on("exit", (code) => {
    if (entry.timer) clearTimeout(entry.timer);
    state.inProgress = false;
    if (code !== 0 && !state.error) state.error = `${PROVIDER_LABELS[id]} sign-in exited with code ${code ?? "unknown"}`;
    else if (code === 0) {
      delete state.error;
      activeLogins.delete(id);
    }
    invalidateProviderCache();
  });

  // Wait briefly in case an auth URL prints immediately.
  for (let i = 0; i < 4 && state.inProgress && !state.authUrl; i++) {
    await new Promise((r) => setTimeout(r, 250));
  }
  return { ...state };
}


export function cancelProviderLogin(id: ProviderId): void {
  activeLogins.get(id)?.cancel();
}

// ---------------------------------------------------------------- guided official vendor install

const CODEX_INSTALL_SCRIPT = [
  "set -e",
  'if [ "$(uname -s)" = "Darwin" ]; then',
  '  ARCH="$(uname -m)"',
  '  if [ "$ARCH" = "arm64" ]; then TARGET="aarch64-apple-darwin"; else TARGET="x86_64-apple-darwin"; fi',
  '  TMP="$(mktemp -d)"',
  '  trap \'rm -rf "$TMP"\' EXIT',
  '  URL="https://github.com/openai/codex/releases/latest/download/codex-${TARGET}.tar.gz"',
  '  echo "Downloading official Codex binary ($TARGET)..."',
  '  if curl -fsSL "$URL" -o "$TMP/codex.tar.gz" && tar -xzf "$TMP/codex.tar.gz" -C "$TMP"; then',
  '    BIN="$TMP/codex-${TARGET}"',
  '    [ -f "$BIN" ] || BIN="$(find "$TMP" -maxdepth 2 -type f -name "codex*" | head -n 1)"',
  '    if [ -n "$BIN" ] && [ -f "$BIN" ]; then',
  '      mkdir -p "$HOME/.local/bin"',
  '      mv "$BIN" "$HOME/.local/bin/codex"',
  '      chmod +x "$HOME/.local/bin/codex"',
  '      xattr -d com.apple.quarantine "$HOME/.local/bin/codex" 2>/dev/null || true',
  '      "$HOME/.local/bin/codex" --version',
  '      exit 0',
  '    fi',
  '  fi',
  'fi',
  'if command -v brew >/dev/null 2>&1; then',
  '  echo "Installing Codex via Homebrew..."',
  '  brew install --cask codex && exit 0',
  'fi',
  'if command -v npm >/dev/null 2>&1; then',
  '  echo "Installing Codex via npm..."',
  '  npm install -g @openai/codex || npm install -g --prefix "$HOME/.npm-global" @openai/codex',
  '  exit 0',
  'fi',
  'echo "Could not download Codex binary and neither Homebrew nor npm was found." >&2',
  'exit 1',
].join("\n");

const INSTALL_COMMANDS: Record<ProviderId, { cmd: string; args: string[]; url: string }> = {
  claude: { cmd: "/bin/bash", args: ["-c", "curl -fsSL https://claude.ai/install.sh | bash"], url: "https://claude.ai/code" },
  codex: { cmd: "/bin/sh", args: ["-c", CODEX_INSTALL_SCRIPT], url: "https://developers.openai.com/codex" },
  antigravity: { cmd: "/bin/bash", args: ["-c", "curl -fsSL https://antigravity.google/install.sh | bash"], url: "https://antigravity.google" },
};

export function startProviderInstall(id: ProviderId): InstallState {
  const existing = activeInstalls.get(id);
  if (existing?.state.inProgress) return { ...existing.state, log: existing.state.log.slice(-20) };

  const spec = INSTALL_COMMANDS[id];
  const state: InstallState = { inProgress: true, log: [`Installing ${PROVIDER_LABELS[id]}…`], startedAt: new Date().toISOString() };
  const child = spawn(spec.cmd, spec.args, { stdio: ["ignore", "pipe", "pipe"], env: cleanAgentEnv() });
  activeInstalls.set(id, { state, child });

  const append = (chunk: Buffer) => {
    const lines = chunk.toString("utf8").split(/\r?\n/).map((l) => mask(l.trim())).filter(Boolean);
    for (const l of lines) {
      state.log.push(l.slice(0, 200));
      if (state.log.length > 60) state.log.shift();
    }
  };
  child.stdout.on("data", append);
  child.stderr.on("data", append);
  child.on("error", (e) => {
    state.inProgress = false;
    state.error = e.message;
    invalidateProviderCache();
  });
  child.on("exit", (code) => {
    state.inProgress = false;
    if (code === 0) {
      state.done = true;
      state.log.push(`${PROVIDER_LABELS[id]} installed.`);
    } else {
      state.error = `Install failed (exit ${code ?? "?"}). You can also install from ${spec.url}`;
    }
    invalidateProviderCache();
  });

  return { ...state, log: state.log.slice(-20) };
}

export function stopAllDetectProcesses(): void {
  for (const [, l] of activeLogins) {
    try { l.child?.kill("SIGTERM"); } catch { /* gone */ }
  }
  activeLogins.clear();
  for (const [, inst] of activeInstalls) {
    try { inst.child?.kill("SIGTERM"); } catch { /* gone */ }
  }
  activeInstalls.clear();
  for (const [, child] of catalogProbes) {
    try { child.kill("SIGTERM"); } catch { /* gone */ }
  }
  catalogProbes.clear();
}
