// Shared task completeness and live agent progress model (Node + browser).
// Keeps the wire shape tiny and honest: determinate progress (`done/total` or `pct`) exists only
// when an agent reports structured steps, a step ratio, a percentage, or subagent fan-out;
// otherwise the UI renders an indeterminate live activity state instead of a fake percentage.

export type PlanStepStatus = "pending" | "in_progress" | "done" | "skipped" | "failed";

export type PlanStep = {
  title: string;
  status: PlanStepStatus;
};

export type WorkProgress = {
  /** 0–100 integer percentage (explicit --pct or derived from steps / done / total). */
  pct?: number;
  /** Completed steps count. */
  done?: number;
  /** Total non-skipped steps count. */
  total?: number;
  /** Ordered checklist of steps when reported by the agent or CLI. */
  steps?: PlanStep[];
};

export type SubagentRun = {
  id: string;
  name: string;
  status: "running" | "done" | "failed";
  current?: string;
  done?: number;
  total?: number;
  pct?: number;
  /** Board node/comment/task ids touched by this subagent. */
  targets?: string[];
  /** Recently edited/written file paths (used to place this subagent's cursor on matching screens). */
  files?: string[];
  at: string;
};

export type AgentRuntime = "claude" | "codex" | "antigravity";

export type AgentRun = {
  id: string;
  runtime: AgentRuntime;
  surface?: "cli" | "desktop" | "ide";
  /** Display label, e.g. "Claude Code", "Codex", "Antigravity". */
  name: string;
  /** Task summary or first line of the latest user prompt. */
  title?: string;
  status: "running" | "idle" | "done";
  startedAt: string;
  at: string;
  /** Current active step title or friendly tool label ("Editing Working.tsx"). */
  current?: string;
  /** A tool call of it (or of a subagent) has not ended yet: quiet for up to AGENT_TOOL_MS is work, not idle. */
  tool?: boolean;
  done?: number;
  total?: number;
  pct?: number;
  steps?: PlanStep[];
  subagents?: SubagentRun[];
  /** Owning agent process PID when recorded by a hook, used to drop killed sessions immediately. */
  pid?: number;
  /** Board comment/task/job/node ids this session or its subagents explicitly touched. */
  targets?: string[];
  /** Recently edited/written file paths (used to show this agent's cursor over matching screens). */
  files?: string[];
  source: "hook" | "transcript";
};

/** Client-side freshness cap for a `running` AgentRun (slightly above server's 90 s active window). */
export const AGENT_FRESH_MS = 2 * 60_000;
/** The same for one whose tool call has not ended yet: a build or a test run writes nothing for minutes. */
export const AGENT_TOOL_MS = 10 * 60_000;

/** Whether an AgentRun is still actively running and not stale (guards against dropped SSE or tab sleep). */
export function isAgentRunning(a: Pick<AgentRun, "status" | "at" | "tool">, now = Date.now()): boolean {
  if (a.status !== "running") return false;
  const at = Date.parse(a.at);
  return Number.isFinite(at) && now - at <= (a.tool ? AGENT_TOOL_MS + 30_000 : AGENT_FRESH_MS);
}

/** A guard only. The counts come from the whole list. */
const MAX_STEPS = 1000;
/** How many steps are stored with a comment or a job and sent to the canvas. */
const SHOWN_STEPS = 16;
const MAX_STEP_TITLE = 120;

const collapse = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();

export function normalizeStepStatus(raw: unknown): PlanStepStatus {
  const s = typeof raw === "string" ? raw.trim().toLowerCase().replace(/[\s-]+/g, "_") : "";
  if (s === "done" || s === "completed" || s === "complete" || s === "finished" || s === "passed") return "done";
  if (s === "in_progress" || s === "running" || s === "active" || s === "working" || s === "current") return "in_progress";
  if (s === "skipped" || s === "skip" || s === "cancelled" || s === "canceled" || s === "deleted") return "skipped";
  if (s === "failed" || s === "error") return "failed";
  return "pending";
}

/** Normalizes a JSON array (or JSON-encoded string of an array) into clean PlanStep items. */
export function cleanSteps(raw: unknown): PlanStep[] | undefined {
  let list: unknown = raw;
  if (typeof list === "string") {
    const trimmed = list.trim();
    if (!trimmed) return undefined;
    try {
      list = JSON.parse(trimmed);
    } catch {
      return undefined;
    }
  }
  if (!Array.isArray(list)) return undefined;
  const out: PlanStep[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const rawTitle = obj.title ?? obj.content ?? obj.step ?? obj.subject ?? obj.activeForm ?? obj.text ?? obj.name;
    if (typeof rawTitle !== "string") continue;
    const title = collapse(rawTitle);
    if (!title) continue;
    const status = normalizeStepStatus(obj.status ?? obj.state);
    out.push({ title: title.length > MAX_STEP_TITLE ? title.slice(0, MAX_STEP_TITLE - 1) + "…" : title, status });
    if (out.length >= MAX_STEPS) break;
  }
  return out.length ? out : undefined;
}

/**
 * Parses compact human/agent plan shorthand or JSON:
 *   "✓ Read code | → Edit styles | Run tests"
 *   "[x] Read code; [~] Edit styles; [ ] Run tests"
 */
export function parsePlanInput(raw: string): PlanStep[] | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("[")) {
    const parsed = cleanSteps(trimmed);
    if (parsed) return parsed;
  }
  const sep = trimmed.includes("\n") ? /\r?\n+/ : trimmed.includes("|") ? /\s*\|\s*/ : /\s*;\s*/;
  const parts = trimmed.split(sep).map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return undefined;
  const out: PlanStep[] = [];
  for (const part of parts) {
    let status: PlanStepStatus = "pending";
    let title = part;
    const m = /^(?:(\[x\]|\[X\]|✓|✔|done:)|(\[~\]|\[-\]|→|>|\*|doing:|in_progress:|active:)|(\[!\]|✗|✘|failed:|error:)|(\[s\]|skip:|skipped:)|(\[\s*\]|○|pending:))\s*(.*)$/i.exec(part);
    if (m) {
      if (m[1]) status = "done";
      else if (m[2]) status = "in_progress";
      else if (m[3]) status = "failed";
      else if (m[4]) status = "skipped";
      else status = "pending";
      title = m[6] ?? "";
    }
    const clean = collapse(title);
    if (!clean) continue;
    out.push({ title: clean.length > MAX_STEP_TITLE ? clean.slice(0, MAX_STEP_TITLE - 1) + "…" : clean, status });
    if (out.length >= MAX_STEPS) break;
  }
  return out.length ? out : undefined;
}

/** Parses "3/5" or "3 of 5" into { done, total, pct }. */
export function parseStepRatio(raw: unknown): { done: number; total: number; pct: number } | undefined {
  if (typeof raw !== "string") return undefined;
  const m = /^\s*(\d+)\s*(?:\/|of)\s*(\d+)\s*$/i.exec(raw);
  if (!m) return undefined;
  const done = Number(m[1]);
  const total = Number(m[2]);
  if (!Number.isFinite(done) || !Number.isFinite(total) || total < 1 || done < 0 || done > total) return undefined;
  return { done, total, pct: Math.round((done / total) * 100) };
}

/** The part of a long list around the step at work (or the next one). Count the whole list first. */
export function shownSteps(steps: PlanStep[]): PlanStep[] {
  if (steps.length <= SHOWN_STEPS) return steps;
  let at = steps.findIndex((s) => s.status === "in_progress");
  if (at < 0) at = steps.findIndex((s) => s.status === "pending");
  if (at < 0) at = steps.length;
  const start = Math.max(0, Math.min(at - 5, steps.length - SHOWN_STEPS));
  return steps.slice(start, start + SHOWN_STEPS);
}

/** Summarizes a checklist into done/total/pct and the active step title. */
export function summarizeSteps(steps: readonly PlanStep[]): { done: number; total: number; pct: number; current?: string } {
  let done = 0;
  let active = 0;
  let current: string | undefined;
  for (const s of steps) {
    if (s.status === "skipped") continue;
    active++;
    if (s.status === "done") done++;
    else if (s.status === "in_progress" && !current) current = s.title;
  }
  const total = active || steps.length;
  const pct = total > 0 ? Math.max(0, Math.min(100, Math.round((done / total) * 100))) : 0;
  return { done, total, pct, ...(current ? { current } : {}) };
}

/** Computes a clean WorkProgress from any mix of --pct, --step, --steps/--plan, or numeric done/total. */
export function buildWorkProgress(opts: {
  pct?: number;
  step?: string;
  steps?: PlanStep[];
  done?: number;
  total?: number;
}): WorkProgress | undefined {
  const out: WorkProgress = {};
  if (opts.steps?.length) {
    const sum = summarizeSteps(opts.steps);
    out.steps = shownSteps(opts.steps);
    out.done = sum.done;
    out.total = sum.total;
    out.pct = sum.pct;
  }
  if (opts.step !== undefined) {
    const ratio = parseStepRatio(opts.step);
    if (ratio) {
      out.done = ratio.done;
      out.total = ratio.total;
      out.pct = ratio.pct;
    }
  }
  if (typeof opts.done === "number" && typeof opts.total === "number" && Number.isFinite(opts.done) && Number.isFinite(opts.total) && opts.total >= 1) {
    const done = Math.max(0, Math.min(Math.round(opts.done), Math.round(opts.total)));
    const total = Math.round(opts.total);
    out.done = done;
    out.total = total;
    out.pct = Math.round((done / total) * 100);
  }
  if (typeof opts.pct === "number" && Number.isFinite(opts.pct)) {
    out.pct = Math.max(0, Math.min(100, Math.round(opts.pct)));
  }
  if (out.pct === undefined && out.done === undefined && !out.steps?.length) return undefined;
  return out;
}

/** Numeric percentage (0–100) from any meter-like object, or undefined if indeterminate. */
export function meterPct(m: { pct?: number; done?: number; total?: number } | undefined): number | undefined {
  if (!m) return undefined;
  if (typeof m.pct === "number" && Number.isFinite(m.pct)) return Math.max(0, Math.min(100, Math.round(m.pct)));
  if (typeof m.done === "number" && typeof m.total === "number" && m.total > 0) return Math.max(0, Math.min(100, Math.round((m.done / m.total) * 100)));
  return undefined;
}

/** Short mono label for a determinate meter: "3/5" when step counts exist, else "60%". */
export function meterLabel(m: { pct?: number; done?: number; total?: number } | undefined): string | undefined {
  if (!m) return undefined;
  if (typeof m.done === "number" && typeof m.total === "number" && m.total > 0) return `${m.done}/${m.total}`;
  const pct = meterPct(m);
  return pct !== undefined ? `${pct}%` : undefined;
}
