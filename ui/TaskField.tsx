import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { agentMentionHits, isTaskPicture, leadingAgentMentionQuery, pastedFiles, remoteMode, type AgentMentionOption, type AgentPermissionMode, type AgentProviderId, type AgentProviderStatus, type Comment, type Job, type Step } from "./api";
import { isAgentRuntime, type BlockRow } from "../src/working";
import { Checkmark, ChevronRight, Clock, Dismiss, Send } from "./icons";
import { FileChip } from "./FileChip";
import { AskMark } from "./AskMark";
import { Loop } from "./icons/Loop";
import { useNarrow } from "./PagePanel";
import { StartAgent } from "./StartAgent";
import { AgentBrandIcon } from "./AgentBrandIcon";
import { agentDot } from "./agentFeed";
import type { Stopped } from "../src/agent-stream";
import { isProviderSignedIn, type AgentConnectionsController } from "./AgentSetup";
import { keyLetter } from "./keys";
import { IconButton } from "./parts";


export type TaskNode = { id: string; name: string };
/** Provided by AgentPanel when the currently visible managed branch is actively working, replacing the disabled Send button with Stop. */
export const AgentStopCtx = createContext<(() => void) | null>(null);
export type MentionNode = { id: string; name: string; picture?: string };
export type TaskRow = BlockRow<Comment, Job>;

/** The text's height before a resize: 5 lines (Mac 108 px, phone 118 px). */
const DEFAULT_H = { mac: 108, phone: 118 };
/** Rows shown before «+N earlier». */
const ROWS_FIRST = 3;
/** Mentions in the status line before «+N» (a phone: 1). */
const MENTIONS = { mac: 3, phone: 1 };
/** The @ list: at most this many nodes. */
const MENTION_MAX = 6;

const hKey = (project: string) => `board:task-h:${project}`;
function readH(project: string): number | null {
  try {
    const v = Number(localStorage.getItem(hKey(project)));
    return Number.isFinite(v) && v > 0 ? v : null;
  } catch {
    return null;
  }
}
function writeH(project: string, h: number | null) {
  try {
    if (h === null) localStorage.removeItem(hKey(project));
    else localStorage.setItem(hKey(project), String(Math.round(h)));
  } catch {
    /* a private window: the size lasts for this visit only */
  }
}

/** The @ before the caret: its query (letters after @, no space), or null. */
export const mentionQuery = (before: string): string | null => /(?:^|\s)@([^@\s]*)$/.exec(before)?.[1] ?? null;

/** The page's nodes for a query, best first: a name that starts with it, then one that holds it. */
export function mentionHits(nodes: MentionNode[], q: string): MentionNode[] {
  const k = q.toLowerCase();
  const scored = nodes
    .map((n) => ({ n, at: n.name.toLowerCase().indexOf(k) }))
    .filter((x) => x.at >= 0)
    .sort((a, b) => (a.at === 0) === (b.at === 0) ? a.n.name.localeCompare(b.n.name) : a.at === 0 ? -1 : 1);
  return scored.slice(0, MENTION_MAX).map((x) => x.n);
}

/** A name with the query's letters in bold. */
function Hit({ name, q }: { name: string; q: string }) {
  const at = q ? name.toLowerCase().indexOf(q.toLowerCase()) : -1;
  if (at < 0) return <>{name}</>;
  return (
    <>
      {name.slice(0, at)}
      <mark>{name.slice(at, at + q.length)}</mark>
      {name.slice(at + q.length)}
    </>
  );
}

/** A pasted or dropped file with its ×: a small picture, or the name of any other file (and of a picture this browser cannot draw). */
function Given({ file, n, onDrop }: { file: File; n: number; onDrop: () => void }) {
  const [src, setSrc] = useState("");
  const [bad, setBad] = useState(false);
  const picture = isTaskPicture(file) && !bad;
  useEffect(() => {
    const url = URL.createObjectURL(file);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return (
    <span className={`bd-task-pic${picture ? "" : " file"}`}>
      {!picture ? <FileChip name={file.name} bytes={file.size} /> : src && <img src={src} alt={`Picture ${n}`} onError={() => setBad(true)} />}
      <button aria-label={picture ? `Remove picture ${n}` : `Remove ${file.name}`} title="Remove" onMouseDown={(e) => e.preventDefault()} onClick={onDrop}>
        <Dismiss size={9} animate="none" />
      </button>
    </span>
  );
}

/** The steps of an unfolded row (not «sent»: the row is the sent words; not the answer: it follows). */
function stepLines(r: TaskRow): string[] {
  if (r.kind === "job") return (r.item as Job).lines.map((l) => l.text);
  const c = r.item as Comment;
  const out: string[] = [];
  const list: Step[] = c.steps?.length ? c.steps : [...(c.work ? [{ kind: "progress" as const, text: c.work.text, at: c.work.at }] : [])];
  for (const s of list) {
    if (s.kind === "picked") out.push(`picked by ${s.by && s.by !== "lead" ? s.by : r.who}`);
    else if (s.kind === "held") out.push(s.by && s.by !== "lead" ? `given to ${s.by}` : `taken by ${r.who}`);
    else if (s.kind === "progress" && s.text) out.push(s.text);
    else if (s.kind === "asked" && s.text) out.push(`asked: ${s.text}`);
  }
  return out.filter((t, i) => t !== out[i - 1]);
}

function answerOf(r: TaskRow): { by: string; text: string } | null {
  if (r.kind === "job") return null;
  const c = r.item as Comment;
  const last = [...c.replies].reverse().find((x) => x.by !== "you" && !x.by.startsWith("you "));
  if (!last) return null;
  return { by: isAgentRuntime(last.by) || last.by === "lead" ? r.who : last.by, text: last.text };
}

function RowIcon({ state }: { state: TaskRow["state"] }) {
  if (state === "done")
    return (
      <span className="bd-task-ic ok" aria-label="done">
        <Checkmark size={12} variant="outline" />
      </span>
    );
  if (state === "working") return <span className="bd-task-ic run bd-spin" aria-label="working" />;
  if (state === "asks") return <span className="bd-task-ic"><AskMark /></span>;
  return <span className={`bd-task-ic wait${state === "queued" ? " queued" : ""}`} aria-label={state === "queued" ? "queued" : "waiting"} />;
}

/** A comment's source mark: a small pin + its node's name; a job: «terminal». A task has none. */
function Source({ r }: { r: TaskRow }) {
  if (r.kind === "task") return null;
  return (
    <span className="bd-task-src">
      {r.kind === "comment" && (
        <svg width="9" height="11" viewBox="0 0 9 11" aria-hidden="true">
          <path d="M4.5 10.2C4.5 10.2 8.2 6.6 8.2 4.3A3.7 3.7 0 0 0 0.8 4.3C0.8 6.6 4.5 10.2 4.5 10.2Z" fill="none" stroke="currentColor" strokeWidth="1.1" />
        </svg>
      )}
      {r.where}
    </span>
  );
}

/** Short human label for an agent reasoning effort level. */
function effortLabel(level: string, compact = false): string {
  switch (level.toLowerCase()) {
    case "none": return "Off";
    case "low": return "Low";
    case "medium": return compact ? "Med" : "Medium";
    case "high": return "High";
    case "xhigh": return compact ? "XHigh" : "Extra high";
    case "max": return "Max";
    case "ultra": return "Ultra";
    case "persistent": return "Persistent";
    default: return level ? level[0].toUpperCase() + level.slice(1) : "";
  }
}

function shortProviderName(p: AgentProviderStatus): string {
  if (p.id === "claude") return "Claude";
  return p.label;
}

export function TaskField({
  project,
  text,
  setText,
  selected,
  pageNodes,
  agent,
  folder,
  rows,
  doneToday,
  showDone,
  onShowDone,
  unfold,
  onUnfold,
  penOn,
  strokes,
  onPen,
  onUndoStroke,
  pics,
  onPics,
  onFiles,
  onDropQueued,
  onSend,
  onMention,
  onMinimize,
  providers,
  selectedProvider,
  onSelectProvider,
  onAgentPrefs,
  onConnectProvider,
  permissionMode,
  onPermissionMode,
  watchLabel,
  watchWorking,
  connections,
  lockedTask,
}: {
  project: string;
  text: string;
  setText: (t: string) => void;
  /** The selected nodes of this page (the task names them). */
  selected: TaskNode[];
  /** The page's nodes for the @ list. */
  pageNodes: MentionNode[];
  /** A watch takes this page (true) or none does (false). */
  agent: boolean;
  /** The project's folder on the Mac, home as "~". */
  folder?: string;
  /** The block's rows (src/working.ts blockRows), the oldest first. */
  rows: TaskRow[];
  /** Ended today, before the last ~10 min: «+N done today». */
  doneToday: number;
  showDone: boolean;
  onShowDone: (on: boolean) => void;
  /** The unfolded row (its key), or none. */
  unfold: string | null;
  onUnfold: (row: TaskRow | null) => void;
  /** The field's pen draws on the canvas now. */
  penOn: boolean;
  /** Strokes of the task being written. */
  strokes: number;
  onPen: () => void;
  /** ⌘Z in the field: take back the last stroke. */
  onUndoStroke: () => void;
  /** Pictures and files given to this task (a drop comes through App.tsx, over the whole window); `onPics` gives the list with one less. */
  pics: File[];
  onPics: (next: File[]) => void;
  /** Files of a paste: they join the list. */
  onFiles: (files: File[]) => void;
  /** × on a queued task: it goes (as a comment's draft does). */
  onDropQueued: (id: string) => void;
  /** Send (or queue) the text, the selected nodes and the strokes. */
  onSend: (queue: boolean) => void;
  /** A node picked in the @ list joins the selection. */
  onMention: (id: string) => void;
  /** — in the corner: the field goes into its button in the toolbar (ui/genie.ts). */
  onMinimize?: () => void;
  /** Detected local subscription agents on this Mac (Claude Code, Codex, Antigravity). */
  providers?: AgentProviderStatus[];
  /** Currently selected provider ("external" = existing terminal watch). */
  selectedProvider?: AgentProviderId | "external";
  onSelectProvider?: (p: AgentProviderId | "external") => void;
  onAgentPrefs?: (p: AgentProviderId, patch: { model?: string; effort?: string }) => void;
  onConnectProvider?: (p: AgentProviderId, action: "login" | "install") => void;
  permissionMode?: AgentPermissionMode;
  onPermissionMode?: (m: AgentPermissionMode) => void;
  /** Detected agent & model running the active external `freym watch` (e.g. "Claude Code · Opus 5.5"). */
  watchLabel?: string;
  /** True when the external watch session is actively working on a turn. */
  watchWorking?: boolean;
  /** 02D guided agent setup controller. */
  connections?: AgentConnectionsController;
  /** When inside an isolated `+` task tab: locks sends and model/effort controls to that session's provider. */
  lockedTask?: { id: string; provider: AgentProviderId; title: string; stopped?: Stopped } | null;
}) {
  const stopActive = useContext(AgentStopCtx);
  const narrow = useNarrow();
  /** Little room for the status line: a phone, or the agent's sidebar (no «minimize» there). */
  const tight = narrow || !onMinimize;
  // No agent: the field stays
  // usable; a task sent now waits («○ N waiting») until a watch starts. Only the status line says it.
  const offline = !agent;
  const effectiveProvider: AgentProviderId | "external" | undefined = lockedTask ? lockedTask.provider : selectedProvider;
  const hasProviders = Boolean(providers && providers.length > 0 && onSelectProvider);
  const activeProv = providers?.find((p) => p.id === effectiveProvider);
  const useManaged = Boolean(providers && providers.length > 0 && effectiveProvider !== "external");
  const managedReady = Boolean(useManaged && activeProv?.installed && activeProv.auth === "signed_in");
  const effectiveOffline = useManaged ? !managedReady : offline;
  const input = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  // «Start one» beside «Agent offline» opens the ways to start an agent over the field. It closes when an agent or provider picker is ready.
  const [starting, setStarting] = useState(false);
  useEffect(() => {
    if (!effectiveOffline || hasProviders) setStarting(false);
  }, [effectiveOffline, hasProviders]);
  const [scrolled, setScrolled] = useState(false);
  const [all, setAll] = useState(false);
  const [taskH, setTaskH] = useState<number | null>(() => readH(project));
  const [caret, setCaret] = useState(0);
  const [mPick, setMPick] = useState(0);
  const [mClosed, setMClosed] = useState<string | null>(null);
  const [provOpen, setProvOpen] = useState(false);
  const [effortOpen, setEffortOpen] = useState(false);
  const [effortPopLeft, setEffortPopLeft] = useState<number | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const provPopRef = useRef<HTMLDivElement>(null);
  const provBtnRef = useRef<HTMLButtonElement>(null);
  const effortPopRef = useRef<HTMLDivElement>(null);
  const effortBtnRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!provOpen && !effortOpen) return;
    const down = (e: Event) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (
        provPopRef.current?.contains(target) ||
        provBtnRef.current?.contains(target) ||
        effortPopRef.current?.contains(target) ||
        effortBtnRef.current?.contains(target)
      ) {
        return;
      }
      setProvOpen(false);
      setEffortOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setProvOpen(false);
        setEffortOpen(false);
      }
    };
    const blur = () => {
      setProvOpen(false);
      setEffortOpen(false);
    };
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("keydown", key, true);
    window.addEventListener("blur", blur);
    return () => {
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("keydown", key, true);
      window.removeEventListener("blur", blur);
    };
  }, [provOpen, effortOpen]);
  const canSend = text.trim().length > 0 || strokes > 0 || pics.length > 0;

  // The text grows with its words up to five lines, then scrolls; a resized field keeps its height.
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    if (taskH) {
      el.style.height = `${taskH}px`;
      return;
    }
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [text, taskH, narrow]);
  // A phone: the keyboard closes while the pen draws (the canvas needs the room).
  useEffect(() => {
    if (penOn && narrow) input.current?.blur();
  }, [penOn, narrow]);
  // Fewer rows again: «+N earlier» folds back.
  useEffect(() => {
    if (rows.length <= ROWS_FIRST) setAll(false);
  }, [rows.length]);

  // ---- @ mentions (leading @claude/@codex/@agy agents on Board + page nodes)
  const before = text.slice(0, caret);
  const query = mentionQuery(before);
  const agentQ = lockedTask ? null : leadingAgentMentionQuery(before);
  const agentHits = useMemo(
    () => agentMentionHits(connections ? providers?.filter(isProviderSignedIn) : providers, agentQ),
    [providers, agentQ, connections],
  );
  const nodeHits = useMemo(() => (query === null ? [] : mentionHits(pageNodes, query)), [query, pageNodes]);
  const mentionItems = useMemo(
    () => [
      ...agentHits.map((opt) => ({ kind: "agent" as const, key: `agent:${opt.id}`, opt })),
      ...nodeHits.map((node) => ({ kind: "node" as const, key: node.id, node })),
    ],
    [agentHits, nodeHits],
  );
  const listOpen = (query !== null || agentQ !== null) && mentionItems.length > 0 && mClosed !== before;
  useEffect(() => setMPick(0), [query, agentQ]);
  const selectedIds = useMemo(() => new Set(selected.map((n) => n.id)), [selected]);
  const pickAgent = (opt: AgentMentionOption) => {
    const start = before.length - (agentQ?.length ?? 0) - 1;
    const next = `${text.slice(0, start)}@${opt.handle} ${text.slice(caret)}`;
    setText(next);
    const at = start + opt.handle.length + 2;
    requestAnimationFrame(() => {
      const el = input.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(at, at);
      setCaret(at);
    });
  };
  const pick = (n: MentionNode) => {
    const start = before.length - (query?.length ?? 0) - 1;
    const next = `${text.slice(0, start)}@${n.name} ${text.slice(caret)}`;
    setText(next);
    onMention(n.id);
    const at = start + n.name.length + 2;
    requestAnimationFrame(() => {
      const el = input.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(at, at);
      setCaret(at);
    });
  };

  const def = narrow ? DEFAULT_H.phone : DEFAULT_H.mac;
  const maxH = () => {
    const kb = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--kb")) || 0;
    return Math.max(def, Math.min(window.innerHeight * 0.6, window.innerHeight - kb - 50 - 120));
  };
  const grab = (e: ReactPointerEvent<HTMLSpanElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    const y0 = e.clientY;
    const h0 = taskH ?? Math.max(def, input.current?.offsetHeight ?? def);
    el.classList.add("show");
    const move = (ev: PointerEvent) => setTaskH(Math.round(Math.min(maxH(), Math.max(def, h0 + (y0 - ev.clientY)))));
    const up = (ev: PointerEvent) => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      el.classList.remove("show");
      const h = Math.round(Math.min(maxH(), Math.max(def, h0 + (y0 - ev.clientY))));
      // At the default: no stored size (the text grows and shrinks with its words again).
      const keep = h > def + 2 ? h : null;
      setTaskH(keep);
      writeH(project, keep);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };
  const resetH = () => {
    setTaskH(null);
    writeH(project, null);
  };

  const keys = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    // Enter can confirm a word on a mobile/IME keyboard. Safari also reports keyCode 229.
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    if (listOpen) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        setMPick((i) => (i + (e.key === "ArrowDown" ? 1 : mentionItems.length - 1)) % mentionItems.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        const chosen = mentionItems[Math.min(mPick, mentionItems.length - 1)];
        if (chosen.kind === "agent") pickAgent(chosen.opt);
        else pick(chosen.node);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setMClosed(before);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (canSend) onSend(lockedTask ? false : e.altKey);
      return;
    }
    // ⌘Z with no words (or the pen on): the last stroke first (SPEC §4), as in the comment box.
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && keyLetter(e) === "z" && strokes > 0 && (penOn || !text)) {
      e.preventDefault();
      onUndoStroke();
      return;
    }
    if (e.key === "Escape") {
      if (starting) setStarting(false);
      else if (penOn) onPen();
      else e.currentTarget.blur();
    }
  };

  // ---- the status line
  const mentionsMax = narrow ? MENTIONS.phone : MENTIONS.mac;
  const shownNames = selected.slice(0, mentionsMax);
  const more = selected.length - shownNames.length;
  const activeModels = activeProv?.models ?? [];
  const activeModelId = activeProv?.selectedModel || "auto";
  const activeModelOpt = activeModels.find((m) => m.id === activeModelId) ?? activeModels[0];
  const activeEfforts = activeModelOpt?.efforts ?? [];
  const activeEffort =
    activeProv?.selectedEffort && activeEfforts.includes(activeProv.selectedEffort)
      ? activeProv.selectedEffort
      : (activeModelOpt?.defaultEffort && activeEfforts.includes(activeModelOpt.defaultEffort) ? activeModelOpt.defaultEffort : activeEfforts[0]);
  const setupLeft = Boolean(useManaged && connections && connections.ready.length === 0);
  const showEffort = Boolean(useManaged && managedReady && !setupLeft && activeProv && activeEfforts.length > 0 && activeEffort && onAgentPrefs);
  useEffect(() => {
    if (!showEffort) setEffortOpen(false);
  }, [showEffort]);
  const provTitle =
    connections && connections.ready.length === 0
      ? "Connect an agent"
      : activeProv
        ? !activeProv.installed
          ? `${activeProv.label} · install`
          : activeProv.auth !== "signed_in"
            ? `${activeProv.label} · sign in`
            : activeModelId !== "auto" && activeModelOpt
              ? `${shortProviderName(activeProv)} · ${activeModelOpt.label}`
              : activeProv.label
        : "Connect an agent";
  const activeWorking = useManaged ? Boolean(activeProv?.working) : Boolean(watchWorking);
  // A limit or a crash: the dot is off, as on the agent's tab (11B). A task's field speaks of its own session.
  const activeStopped = lockedTask ? lockedTask.stopped : useManaged && !activeWorking ? activeProv?.stopped : undefined;
  const openEffortMenu = () => {
    setProvOpen(false);
    setEffortOpen((o) => {
      const next = !o;
      if (next && boxRef.current && effortBtnRef.current) {
        const br = boxRef.current.getBoundingClientRect();
        const er = effortBtnRef.current.getBoundingClientRect();
        const popW = 190;
        const left = Math.max(10, Math.min(br.width - popW - 10, er.left - br.left - 8));
        setEffortPopLeft(Math.round(left));
      }
      return next;
    });
  };
  const line = (
    <span className={`bd-task-line${effectiveOffline ? " off" : ""}`} role="status">
      <span className={`bd-task-dot${effectiveOffline || setupLeft ? "" : activeStopped ? " off" : " on"}${!effectiveOffline && !setupLeft && !activeStopped && activeWorking ? " working" : ""}`} title={activeStopped ? agentDot({ ready: true, stopped: activeStopped }).words : undefined} aria-hidden="true" />
      <span className="bd-task-words">
        {providers && providers.length > 0 && onSelectProvider ? (
          <>
            <button
              ref={provBtnRef}
              className="bd-task-lead bd-task-prov"
              aria-expanded={provOpen}
              title={
                activeModelOpt
                    ? `${activeProv?.label ?? "Agent"} · ${activeModelOpt.id === "auto" ? `Recommended${activeModelOpt.recommendedLabel ? ` (${activeModelOpt.recommendedLabel})` : ""}` : activeModelOpt.label}`
                    : "Running on your Mac · switch agent or model"
              }
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                if (connections && connections.ready.length === 0) {
                  connections.show(null);
                  return;
                }
                setEffortOpen(false);
                setProvOpen((o) => !o);
              }}
            >
              <span className="bd-task-prov-txt">
                {effectiveProvider === "external" && agent ? (watchLabel ? `${watchLabel} · watch` : "Terminal watch") : provTitle}
              </span>
              <span className={`bd-task-caret${provOpen ? " open" : ""}`} aria-hidden="true">
                <ChevronRight size={12} variant="outline" animate="none" />
              </span>
            </button>
            {showEffort && (
              <>
                <button
                  ref={effortBtnRef}
                  className="bd-task-lead bd-task-effort"
                  aria-expanded={effortOpen}
                  title={`Reasoning effort: ${effortLabel(activeEffort!, false)} (saved for ${activeModelOpt?.id === "auto" ? `${activeProv!.label} Recommended` : activeModelOpt?.label ?? activeProv!.label})`}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={openEffortMenu}
                >
                  {effortLabel(activeEffort!, true)}
                  <span className={`bd-task-caret${effortOpen ? " open" : ""}`} aria-hidden="true">
                    <ChevronRight size={12} variant="outline" animate="none" />
                  </span>
                </button>
              </>
            )}
          </>
        ) : offline ? (
          <span className="bd-task-lead" title={`No agent watches ${folder ?? "this project's folder"}: a task you send waits until one does.`}>
            {tight ? "Offline · " : "Agent offline · "}
            <button className="bd-task-offline" aria-expanded={starting} onMouseDown={(e) => e.preventDefault()} onClick={() => setStarting(!starting)}>
              {narrow ? "Start" : "Start one"}
            </button>
          </span>
        ) : (
          <span className="bd-task-lead">Agent on</span>
        )}
        {!providers?.length && offline && !selected.length && <span className="bd-task-hint">{tight ? "· you can send" : "· you can still send"}</span>}
        {selected.length > 0 ? (
          <span className="bd-task-names" title={selected.map((n) => `@${n.name}`).join("\n")}>
            {selected.length > 1 && `${selected.length} selected `}
            {shownNames.map((n, i) => (
              <span key={n.id} className="bd-task-mention">
                {i ? " " : ""}@{n.name.replaceAll(" · ", "\u2009·\u2009")}
              </span>
            ))}
            {more > 0 && <span className="bd-task-more">{` +${more}`}</span>}
          </span>
        ) : (
          !tight && !effectiveOffline && !lockedTask && <span className="bd-task-names">Whole page</span>
        )}
      </span>
    </span>
  );

  // ---- the rows
  // The unfolded row is always shown (a reply opened from the «replies» list may be the oldest).
  const firstShown = Math.max(0, rows.length - ROWS_FIRST);
  const unfoldAt = unfold ? rows.findIndex((r) => r.key === unfold) : -1;
  const hidden = all || (unfoldAt >= 0 && unfoldAt < firstShown) ? 0 : firstShown;
  const shown = rows.slice(hidden);
  // No agent: the rows still show when there are any (an answer that came before the watch ended).
  const showRows = rows.length > 0 || doneToday > 0;

  return (
    // The canvas's hotkeys (V, T, P …) do not fire while typing here.
    <div
      ref={boxRef}
      className={`bd-task bd-panel${taskH ? " tall" : ""}`}
      style={{ "--task-text-h": `${taskH ?? def}px` } as CSSProperties}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <span className="bd-task-grab" title="Drag to resize · double-click: default height" onPointerDown={grab} onDoubleClick={resetH} />
      {/* minimize: a bare line
          in the top right corner, as a Mac window's; the field goes into its toolbar button (A) */}
      {onMinimize && (
        <IconButton className="bd-task-min" title="Minimize to the toolbar (A)" label="Minimize the task field" onMouseDown={(e) => e.preventDefault()} onClick={onMinimize}>
          <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
            <path d="M2.5 6h7" />
          </svg>
        </IconButton>
      )}
      {starting && effectiveOffline && !hasProviders && !listOpen && (
        <div className="bd-task-start" role="region" aria-label="Start an agent">
          <IconButton
            className="bd-task-start-close"
            title="Hide"
            label="Hide start instructions"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setStarting(false)}
          >
            <Dismiss size={12} />
          </IconButton>
          <StartAgent folder={folder} />
        </div>
      )}
      {provOpen && providers && onSelectProvider && (
        <div ref={provPopRef} className="bd-prov-pop bd-panel" role="menu" aria-label={lockedTask ? "Task session model" : "Choose an AI agent"}>
          {lockedTask && activeProv ? (
            <div className="bd-prov-head">
              <AgentBrandIcon id={activeProv.id} size={14} />
              <span>Focused task · {activeProv.label}</span>
            </div>
          ) : (
            <>
              {(connections ? connections.ready : providers).map((p) => {
                const active = effectiveProvider === p.id;
                const ready = p.installed && p.auth === "signed_in";
                return (
                  <div key={p.id} className={`bd-prov-row${active ? " on" : ""}`}>
                    <button
                      role="menuitemradio"
                      aria-checked={active}
                      className="bd-prov-pick"
                      onClick={() => {
                        onSelectProvider(p.id);
                        setProvOpen(false);
                      }}
                    >
                      {connections ? (
                        <AgentBrandIcon id={p.id} size={16} />
                      ) : (
                        <span className={`bd-ag-dot ${agentDot({ ready, working: p.working, stopped: p.stopped }).cls}`} />
                      )}
                      <span className="bd-prov-name">{p.label}</span>
                      <span className="bd-prov-meta">
                        {p.install?.inProgress
                          ? "installing…"
                          : !p.installed
                            ? "not installed"
                            : p.auth === "signed_in"
                              ? [p.plan, p.rateLimit?.summary].filter(Boolean).join(" · ") || "ready"
                              : p.login?.inProgress
                                ? "signing in…"
                                : p.auth === "signed_out"
                                  ? "signed out"
                                  : "sign in"}
                      </span>
                      {active && <Checkmark size={12} variant="outline" />}
                    </button>
                    {!connections && !p.installed && !p.install?.inProgress && !remoteMode && onConnectProvider && (
                      <button className="bd-prov-act" onClick={() => (onSelectProvider(p.id), onConnectProvider(p.id, "install"), setProvOpen(false))}>
                        Install
                      </button>
                    )}
                    {!connections && p.installed && p.auth !== "signed_in" && onConnectProvider && (
                      <button className="bd-prov-act" onClick={() => (onSelectProvider(p.id), onConnectProvider(p.id, "login"), setProvOpen(false))}>
                        {p.login?.inProgress ? "Continue" : "Sign in"}
                      </button>
                    )}
                  </div>
                );
              })}
              {connections && (
                <div className="bd-prov-row">
                  <button
                    role="menuitem"
                    className="bd-prov-pick ac-menu"
                    onClick={() => {
                      setProvOpen(false);
                      connections.show(null);
                    }}
                  >
                    Manage agents
                  </button>
                </div>
              )}
              {agent && (
                <div className={`bd-prov-row${effectiveProvider === "external" ? " on" : ""}`}>
                  <button
                    role="menuitemradio"
                    aria-checked={effectiveProvider === "external"}
                    className="bd-prov-pick"
                    onClick={() => (onSelectProvider("external"), setProvOpen(false))}
                  >
                    <span className={`bd-ag-dot busy${watchWorking ? " working" : ""}`} />
                    <span className="bd-prov-name">Terminal watch</span>
                    <span className="bd-prov-meta">{watchLabel || "freym watch"}</span>
                    {effectiveProvider === "external" && <Checkmark size={12} variant="outline" />}
                  </button>
                </div>
              )}
            </>
          )}
          {useManaged && managedReady && activeProv && activeModels.length > 0 && onAgentPrefs && (
            <div className={`bd-prov-sec${lockedTask ? " flat" : ""}`} role="group" aria-label={`Model for ${activeProv.label}`}>
              <div className="bd-prov-sec-head">
                <span>Model</span>
                <span className="bd-prov-sec-sub">{activeProv.label}</span>
              </div>
              <div className="bd-prov-models">
                {activeModels.map((m) => {
                  const picked = activeModelId === m.id;
                  const meta = m.id === "auto" ? (m.recommendedLabel || "Auto") : undefined;
                  return (
                    <div key={m.id} className={`bd-prov-row${picked ? " on" : ""}`}>
                      <button
                        role="menuitemradio"
                        aria-checked={picked}
                        className="bd-prov-pick"
                        onClick={() => {
                          onAgentPrefs(activeProv.id, { model: m.id });
                          setProvOpen(false);
                        }}
                      >
                        <span className="bd-prov-name">{m.label}</span>
                        {meta && <span className="bd-prov-meta">{meta}</span>}
                        {picked && <Checkmark size={12} variant="outline" />}
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
          {onPermissionMode && (
            <div className="bd-prov-foot">
              <span>Permissions</span>
              <button
                className="bd-prov-mode"
                title="Allow without asking lets the agent edit files and run commands freely on this board; Ask prompts Allow/Deny in the sidebar."
                onClick={() => {
                  if (connections) {
                    setProvOpen(false);
                    connections.permissions();
                  } else {
                    onPermissionMode(permissionMode === "ask" ? "bypass" : "ask");
                  }
                }}
              >
                {permissionMode === "ask" ? "Ask in sidebar" : "Allow without asking"}
              </button>
            </div>
          )}
        </div>
      )}
      {effortOpen && showEffort && activeProv && onAgentPrefs && (
        <div
          ref={effortPopRef}
          className="bd-prov-pop bd-effort-pop bd-panel"
          style={effortPopLeft !== null ? { left: effortPopLeft } : undefined}
          role="menu"
          aria-label="Choose reasoning effort"
        >
          <div className="bd-prov-sec-head bd-effort-head">
            <span>Effort</span>
            <span className="bd-prov-sec-sub">
              {activeModelOpt?.id === "auto"
                ? (activeModelOpt.recommendedLabel || "Recommended")
                : (activeModelOpt?.label ?? activeProv.label)}
            </span>
          </div>
          {activeEfforts.map((level) => {
            const picked = activeEffort === level;
            return (
              <div key={level} className={`bd-prov-row${picked ? " on" : ""}`}>
                <button
                  role="menuitemradio"
                  aria-checked={picked}
                  className="bd-prov-pick"
                  onClick={() => {
                    onAgentPrefs(activeProv.id, { effort: level });
                    setEffortOpen(false);
                  }}
                >
                  <span className="bd-prov-name">{effortLabel(level, false)}</span>
                  {picked && <Checkmark size={12} variant="outline" />}
                </button>
              </div>
            );
          })}
        </div>
      )}
      {listOpen && (
        <div className="bd-task-mentions" role="listbox" aria-label="Mentions">
          {mentionItems.map((it, i) =>
            it.kind === "agent" ? (
              <div
                key={it.key}
                role="option"
                aria-selected={i === mPick}
                className={`bd-task-mrow bd-agent-mrow${i === mPick ? " on" : ""}`}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setMPick(i)}
                onClick={() => pickAgent(it.opt)}
              >
                <span className={`bd-ag-dot ${agentDot(it.opt).cls}`} />
                <span className="bd-agent-mhandle">@{it.opt.handle}</span>
                <span className="bd-task-msel">{it.opt.label}</span>
              </div>
            ) : (
              <div
                key={it.key}
                role="option"
                aria-selected={i === mPick}
                className={`bd-task-mrow${i === mPick ? " on" : ""}`}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setMPick(i)}
                onClick={() => pick(it.node)}
              >
                {it.node.picture ? <img src={it.node.picture} alt="" /> : <span className="bd-task-mpic" />}
                <span className="bd-task-mname">
                  <Hit name={it.node.name} q={query ?? ""} />
                </span>
                {selectedIds.has(it.node.id) && <span className="bd-task-msel">selected</span>}
              </div>
            ),
          )}
          {!narrow && <div className="bd-task-mhint">↑↓ to move · Enter to pick · Esc</div>}
        </div>
      )}
      {showRows && (
        <>
          <div className="bd-task-rows">
            {doneToday > 0 && (
              <button className="bd-task-earlier" onClick={() => onShowDone(!showDone)}>
                {showDone ? "hide the done ones" : `+${doneToday} done today`}
              </button>
            )}
            {hidden > 0 && (
              <button className="bd-task-earlier" onClick={() => setAll(true)}>
                +{hidden} earlier
              </button>
            )}
            {shown.map((r) => {
              const open = unfold === r.key;
              const steps = open ? stepLines(r) : [];
              const answer = open ? answerOf(r) : null;
              return (
                <div key={r.key} className="bd-task-item">
                  <div
                    className={`bd-task-trow${open ? " open" : ""}${r.state === "done" ? " done" : ""}`}
                    role="button"
                    tabIndex={0}
                    aria-expanded={open}
                    data-row={r.key}
                    onClick={() => onUnfold(open ? null : r)}
                    onKeyDown={(e) => {
                      if (e.key !== "Enter" && e.key !== " ") return;
                      e.preventDefault();
                      onUnfold(open ? null : r);
                    }}
                  >
                    <RowIcon state={r.state} />
                    <span className="bd-task-w">
                      <Source r={r} />
                      {r.words || "(the drawing)"}
                    </span>
                    <span className="bd-task-s" title={r.step}>{r.step}</span>
                    {r.state === "queued" && r.kind === "task" && !(r.item as Comment).id.startsWith("pending-") && (
                      <IconButton
                        className="bd-task-drop"
                        title="Take this task back (it was not sent)"
                        label="Take this task back"
                        onClick={(e) => {
                          e.stopPropagation();
                          onDropQueued((r.item as Comment).id);
                        }}
                      >
                        ×
                      </IconButton>
                    )}
                  </div>
                  {open && (steps.length > 0 || answer) && (
                    <div className="bd-task-thr">
                      {steps.map((s, i) => (
                        <span key={i} className="bd-task-step">
                          {s}
                        </span>
                      ))}
                      {answer && (
                        <div className="bd-task-reply">
                          <b>{answer.by}</b> {answer.text}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          <div className="bd-task-sep" />
        </>
      )}
      {pics.length > 0 && (
        <div className="bd-task-pics">
          {pics.map((f, i) => (
            <Given key={i} file={f} n={i + 1} onDrop={() => onPics(pics.filter((_, k) => k !== i))} />
          ))}
        </div>
      )}
        <textarea
          ref={input}
          rows={1}
          className={scrolled ? "scrolled" : undefined}
          aria-label={lockedTask ? `Message ${activeProv?.label ?? "the agent"}` : "Ask the agent"}
          placeholder={lockedTask ? `Message ${activeProv?.label ?? "the agent"}…` : "Ask the agent…"}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setCaret(e.target.selectionStart ?? e.target.value.length);
          }}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
          onPaste={(e) => {
            const got = pastedFiles(e.clipboardData);
            if (!got.length) return;
            e.preventDefault();
            onFiles(got);
          }}
          onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 0)}
          onKeyDown={keys}
        />
      {(
      <div className="bd-task-row">
        <IconButton
          on={penOn}
          className={`bd-ink-btn${strokes > 0 ? " has" : ""}`}
          title={penOn ? "Stop drawing (Esc)" : "Draw for this task: circle, point, sketch on the canvas"}
          label={penOn ? "Stop drawing" : "Draw for this task"}
          aria-pressed={penOn}
          onMouseDown={(e) => e.preventDefault()}
          onClick={onPen}
        >
          <Loop size={16} />
        </IconButton>
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            const picked = Array.from(e.target.files ?? []);
            if (picked.length) onFiles(picked);
            e.target.value = "";
          }}
        />
        <IconButton
          className={`bd-attach-btn${pics.length > 0 ? " has" : ""}`}
          label="Attach images or files"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => fileInput.current?.click()}
        >
          <svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.125" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M13.5 8.2L7.7 14a3.2 3.2 0 0 1-4.5-4.5l6.6-6.6a2.1 2.1 0 0 1 3 3l-6.4 6.4a1.1 1.1 0 0 1-1.55-1.55l5.7-5.7" />
          </svg>
        </IconButton>
        {line}
        <span className="bd-compose-end">
          <IconButton
            className="bd-kb-hide"
            label="Hide keyboard"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => (input.current ?? (document.activeElement as HTMLElement | null))?.blur?.()}
          >
            <svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.125" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="2" y="2.5" width="14" height="8.5" rx="2" />
              <path d="M5.5 5.5h.5M8.75 5.5h.5M12 5.5h.5M6.5 8.25h5" />
              <path d="M6.75 13.75L9 16l2.25-2.25" />
            </svg>
          </IconButton>
          {!lockedTask && (
            <IconButton
              className="bd-queue"
              title="Queue (⌥Enter): it waits for «Send» in the corner, with the comments"
              label="Queue"
              disabled={!canSend}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => onSend(true)}
            >
              <Clock size={16} variant="outline" />
            </IconButton>
          )}
          {!canSend && stopActive ? (
            <button
              className="bd-send stop"
              aria-label="Stop agent"
              title="Stop the current turn"
              onMouseDown={(e) => e.preventDefault()}
              onClick={stopActive}
            >
              <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                <rect x="1.25" y="1.25" width="7.5" height="7.5" rx="1.6" fill="currentColor" />
              </svg>
            </button>
          ) : (
            <button className="bd-send" aria-label="Send to the agent" title={offline ? "Send (Enter): it waits until an agent watches this project" : "Send (Enter)"} disabled={!canSend} onMouseDown={(e) => e.preventDefault()} onClick={() => onSend(false)}>
              <Send size={14} variant="outline" animate="click" />
            </button>
          )}
        </span>
      </div>
      )}
    </div>
  );
}
