// Persistent per-provider model and reasoning-effort preferences for Freym-launched agents.
// Stored outside the project in ~/.board/agent-prefs.json (mode 0600) so choices persist across
// all projects, app restarts and browser sessions.
// When no Freym preference has been saved for a provider/model yet, falls back to the user's
// existing terminal CLI config (~/.claude/settings.json or ~/.codex/config.toml) read-only.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { boardHome } from "./registry.js";
import type { ProviderId } from "./agent-detect.js";

export const AUTO_MODEL_ID = "auto";

export type AgentModelOption = {
  /** "auto" for the provider's Recommended model, or the vendor model alias/ID. */
  id: string;
  /** Short display label shown in the menu (e.g. "Recommended", "Opus 5.6", "GPT-6.3-Astra"). */
  label: string;
  /** Supported effort levels in display order; empty when the model does not support effort tuning. */
  efforts: string[];
  /** Native default effort for this model when neither Freym nor terminal config sets one. */
  defaultEffort?: string;
  /** Subtle hint shown beside "Recommended" (e.g. "Opus 5.6", "GPT-6.3-Astra", "Gemini Neon"). */
  recommendedLabel?: string;
};

export type SavedProviderPref = {
  model?: string;
  effortByModel?: Record<string, string>;
};

export type ResolvedProviderPref = {
  model: string;
  effort?: string;
  effortByModel: Record<string, string>;
};

type AgentPrefsFile = {
  providers: Partial<Record<ProviderId, SavedProviderPref>>;
};

const prefsFile = () => path.join(boardHome(), "agent-prefs.json");

const SAFE_TOKEN = /^[a-zA-Z0-9._:@/-]{1,96}$/;
const cleanToken = (v: unknown): string | undefined => {
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  return t && SAFE_TOKEN.test(t) ? t : undefined;
};

export function readAgentPrefsFile(): AgentPrefsFile {
  try {
    const raw = JSON.parse(fs.readFileSync(prefsFile(), "utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { providers: {} };
    const p = (raw as { providers?: unknown }).providers;
    if (!p || typeof p !== "object" || Array.isArray(p)) return { providers: {} };
    const out: Partial<Record<ProviderId, SavedProviderPref>> = {};
    for (const id of ["claude", "codex", "antigravity"] as const) {
      const rec = (p as Record<string, unknown>)[id];
      if (!rec || typeof rec !== "object" || Array.isArray(rec)) continue;
      const obj = rec as Record<string, unknown>;
      const model = cleanToken(obj.model);
      const effortByModel: Record<string, string> = {};
      if (obj.effortByModel && typeof obj.effortByModel === "object" && !Array.isArray(obj.effortByModel)) {
        for (const [k, v] of Object.entries(obj.effortByModel as Record<string, unknown>)) {
          const ck = cleanToken(k);
          const cv = cleanToken(v);
          if (ck && cv) effortByModel[ck] = cv;
        }
      }
      out[id] = { ...(model ? { model } : {}), ...(Object.keys(effortByModel).length ? { effortByModel } : {}) };
    }
    return { providers: out };
  } catch {
    return { providers: {} };
  }
}

function writeAgentPrefsFile(data: AgentPrefsFile): void {
  const dir = boardHome();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = prefsFile();
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
    throw e;
  }
}

// ---------------------------------------------------------------- read-only terminal CLI defaults (mtime-cached)

type TerminalHintCache<T> = { mtimeMs: number; value: T };
let claudeHintCache: TerminalHintCache<{ effort?: string; byModel: Record<string, string> }> | null = null;
let codexHintCache: TerminalHintCache<{ effort?: string }> | null = null;

function readClaudeTerminalHint(): { effort?: string; byModel: Record<string, string> } {
  const file = path.join(os.homedir(), ".claude", "settings.json");
  try {
    const st = fs.statSync(file);
    if (claudeHintCache && claudeHintCache.mtimeMs === st.mtimeMs) return claudeHintCache.value;
    const j = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
    const effort = cleanToken(j.effortLevel);
    const byModel: Record<string, string> = {};
    if (j.modelSettings && typeof j.modelSettings === "object" && !Array.isArray(j.modelSettings)) {
      for (const [k, v] of Object.entries(j.modelSettings as Record<string, unknown>)) {
        if (!v || typeof v !== "object" || Array.isArray(v)) continue;
        const lv = cleanToken((v as Record<string, unknown>).effortLevel);
        if (lv) byModel[k] = lv;
      }
    }
    const value = { ...(effort ? { effort } : {}), byModel };
    claudeHintCache = { mtimeMs: st.mtimeMs, value };
    return value;
  } catch {
    return { byModel: {} };
  }
}

function readCodexTerminalHint(): { effort?: string } {
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const file = path.join(codexHome, "config.toml");
  try {
    const st = fs.statSync(file);
    if (codexHintCache && codexHintCache.mtimeMs === st.mtimeMs) return codexHintCache.value;
    const txt = fs.readFileSync(file, "utf8");
    const m = /^\s*model_reasoning_effort\s*=\s*["']([^"']+)["']/m.exec(txt);
    const effort = cleanToken(m?.[1]);
    const value = effort ? { effort } : {};
    codexHintCache = { mtimeMs: st.mtimeMs, value };
    return value;
  } catch {
    return {};
  }
}

function terminalEffortFallback(provider: ProviderId, modelId: string): string | undefined {
  if (provider === "claude") {
    const hint = readClaudeTerminalHint();
    return hint.byModel[modelId] ?? hint.effort;
  }
  if (provider === "codex") {
    return readCodexTerminalHint().effort;
  }
  return undefined;
}

/** Pick the closest supported effort when a saved value is outside the chosen model's list. */
export function fitEffort(wanted: string | undefined, supported: readonly string[], fallback?: string): string | undefined {
  if (!supported.length) return undefined;
  if (wanted && supported.includes(wanted)) return wanted;
  // Nearest downward neighbor in the canonical effort ladder when e.g. switching from xhigh → max-is-high model.
  if (wanted) {
    const ladder = ["none", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
    const idx = ladder.indexOf(wanted.toLowerCase());
    if (idx >= 0) {
      for (let i = idx - 1; i >= 0; i--) {
        if (supported.includes(ladder[i])) return ladder[i];
      }
      for (let i = idx + 1; i < ladder.length; i++) {
        if (supported.includes(ladder[i])) return ladder[i];
      }
    }
  }
  if (fallback && supported.includes(fallback)) return fallback;
  if (supported.includes("high")) return "high";
  if (supported.includes("medium")) return "medium";
  return supported[0];
}

/** Default fallback catalogs used before live CLI catalog discovery finishes. */
export const DEFAULT_PROVIDER_MODELS: Record<ProviderId, AgentModelOption[]> = {
  claude: [
    { id: AUTO_MODEL_ID, label: "Recommended", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high" },
    { id: "opus", label: "Opus", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high" },
    { id: "sonnet", label: "Sonnet", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "high" },
    { id: "haiku", label: "Haiku", efforts: ["low", "medium", "high"], defaultEffort: "medium" },
  ],
  codex: [
    { id: AUTO_MODEL_ID, label: "Recommended", efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "medium" },
  ],
  antigravity: [
    { id: AUTO_MODEL_ID, label: "Recommended", efforts: ["low", "medium", "high", "xhigh"], defaultEffort: "high" },
  ],
};

/** Ensure the saved explicit model (if any) is always selectable even if it is an older pinned ID. */
export function withSavedModelOption(provider: ProviderId, catalog: AgentModelOption[]): AgentModelOption[] {
  const saved = readAgentPrefsFile().providers[provider]?.model;
  if (!saved || saved === AUTO_MODEL_ID || catalog.some((m) => m.id === saved)) return catalog;
  const fallbackEfforts = catalog[0]?.efforts ?? DEFAULT_PROVIDER_MODELS[provider][0]?.efforts ?? [];
  return [...catalog, { id: saved, label: saved, efforts: fallbackEfforts, defaultEffort: catalog[0]?.defaultEffort }];
}

/** Resolve the effective model and effort for a provider given its current model catalog. */
export function resolveProviderPref(provider: ProviderId, catalog?: AgentModelOption[]): ResolvedProviderPref {
  const models = catalog?.length ? catalog : DEFAULT_PROVIDER_MODELS[provider];
  const saved = readAgentPrefsFile().providers[provider];
  const effortByModel = { ...(saved?.effortByModel ?? {}) };
  const model = saved?.model && (saved.model === AUTO_MODEL_ID || models.some((m) => m.id === saved.model))
    ? saved.model
    : AUTO_MODEL_ID;
  const opt = models.find((m) => m.id === model) ?? models[0];
  const supported = opt?.efforts ?? [];
  const savedEffort = effortByModel[model];
  const candidate = savedEffort ?? terminalEffortFallback(provider, model) ?? opt?.defaultEffort;
  const effort = fitEffort(candidate, supported, opt?.defaultEffort);
  return { model, ...(effort ? { effort } : {}), effortByModel };
}

/** Persist a model and/or effort choice for a provider and return the newly resolved settings. */
export function saveProviderPref(
  provider: ProviderId,
  patch: { model?: string; effort?: string },
  catalog?: AgentModelOption[],
): ResolvedProviderPref {
  const models = catalog?.length ? catalog : DEFAULT_PROVIDER_MODELS[provider];
  const data = readAgentPrefsFile();
  const prev = data.providers[provider] ?? {};
  const effortByModel: Record<string, string> = { ...(prev.effortByModel ?? {}) };

  let nextModel = prev.model && (prev.model === AUTO_MODEL_ID || models.some((m) => m.id === prev.model))
    ? prev.model
    : AUTO_MODEL_ID;
  if (patch.model !== undefined) {
    const cleaned = cleanToken(patch.model);
    if (cleaned === AUTO_MODEL_ID || (cleaned && models.some((m) => m.id === cleaned))) {
      nextModel = cleaned;
    } else if (cleaned) {
      // Allow explicit model IDs even if the live catalog hasn't finished probing yet.
      nextModel = cleaned;
    }
  }

  const opt = models.find((m) => m.id === nextModel) ?? models[0];
  const supported = opt?.efforts ?? [];

  if (patch.effort !== undefined) {
    const cleaned = cleanToken(patch.effort);
    if (cleaned) {
      const fitted = supported.length ? fitEffort(cleaned, supported, opt?.defaultEffort) : cleaned;
      if (fitted) effortByModel[nextModel] = fitted;
    }
  }

  data.providers[provider] = {
    model: nextModel,
    ...(Object.keys(effortByModel).length ? { effortByModel } : {}),
  };
  writeAgentPrefsFile(data);

  const resolvedEffort = fitEffort(
    effortByModel[nextModel] ?? terminalEffortFallback(provider, nextModel) ?? opt?.defaultEffort,
    supported,
    opt?.defaultEffort,
  );
  return { model: nextModel, ...(resolvedEffort ? { effort: resolvedEffort } : {}), effortByModel };
}
