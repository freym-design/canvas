import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { taskPicSrc, type AgentRun, type Comment, type Job, type PlanStep, type Step, type SubagentRun } from "./api";
import { Checkmark, ChevronRight, Dismiss, Send } from "./icons";
import { DONE_MAX, dayStart, isAgentRuntime, type DoneItem } from "../src/working";
import { isAgentRunning, meterLabel, meterPct } from "../src/progress-model";
import { LinkedText } from "./LinkedText";
import { FileChip } from "./FileChip";
import { AskMark } from "./AskMark";
import { since } from "./clip";

export type Done = DoneItem<Comment, Job>;
/** «Done today» shows this many until «Show all». */
const DONE_FIRST = 3;

export type WorkingProps = {
  /** Comments an agent works on now. */
  comments: Comment[];
  /** Comments where the agent asked back and waits for the user. */
  asks: Comment[];
  /** Jobs from the terminal with a word in the last 30 min. */
  jobs: Job[];
  /** Live local agents & subagents detected for this project (Claude Code, Codex, Antigravity). */
  agents?: AgentRun[];
  /** What finished today, newest first (src/working.ts `doneToday`). */
  done: Done[];
  now: number;
  /** The name of the page a comment is on. */
  pageName: (c: Comment) => string | undefined;
  /** Its node is still on the board (or it is on the canvas of a page that is): «Show on board» can show it. */
  onBoard: (c: Comment) => boolean;
  showComment: (c: Comment) => void;
  /** Answer a question back inline in the same thread (returns null on success, or an error string). */
  answerComment?: (c: Comment, text: string) => Promise<string | null>;
  /** Mark a comment's replies as read when its words show: a question expanded, a task's answer opened. */
  onReadComment?: (c: Comment) => void;
  /** Row id to expand and scroll into view (e.g. clicking a task from the Replies list). */
  focusRow?: string | null;
  /** Close a comment (a question back the user will not answer). */
  closeComment?: (c: Comment) => void;
  showJob: (j: Job) => void;
  cancelJob?: (j: Job) => void;
  /** Dismiss a stuck local agent row from the list until it emits newer activity (Mac canvas). */
  dismissAgent?: (a: AgentRun) => void;
  /** Opens the agent panel (ui/AgentPanel.tsx): it needs no running watch. */
  seeAgents?: () => void;
};

/** The one who has the comment: its holder (a subagent, a worker), else the lead (the watch's session). */
export const holder = (c: Comment) => (c.agent && c.agent !== "lead" ? c.agent : "the agent");

/** Age of the acceptance, not how long the user's comment waited before an agent took it. */
export const startOf = (c: Comment) => {
  if (c.acceptedAt) return Date.parse(c.acceptedAt) || 0;
  const sent = Date.parse(c.sentAt ?? c.at) || 0;
  const again = Date.parse(c.reopenedAt ?? "") || 0;
  return Math.max(sent, again);
};


const two = (n: number) => String(n).padStart(2, "0");
/** HH:MM; the day in front only when it is more than 12 h ago (23:46 just after midnight stays 23:46). */
function clock(at: string, now: number): string {
  const d = new Date(at);
  const hm = `${two(d.getHours())}:${two(d.getMinutes())}`;
  return now - d.getTime() < 12 * 3_600_000 ? hm : `${d.getDate()} ${d.toLocaleString("en", { month: "short" })} ${hm}`;
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * A comment's steps. Comments from have none: they come from the facts it has
 * (sent, picked, the holder, the last progress line, the question). "Sent by you" is always first,
 * also when the last ten no longer hold it.
 */
export function stepsOf(c: Comment, asks: boolean): Step[] {
  let list: Step[];
  if (c.steps?.length) list = [...c.steps];
  else {
    list = [];
    if (c.pickedAt) list.push(c.agent && c.agent !== "lead" ? { kind: "held", by: c.agent, at: c.pickedAt } : { kind: "picked", by: holder(c), at: c.pickedAt });
    if (c.work) list.push({ kind: "progress", text: c.work.text, at: c.work.at });
    const q = asks ? [...c.replies].reverse().find((r) => r.by !== "fast" && r.by !== "you") : undefined;
    if (q) list.push({ kind: "asked", text: q.text, by: holder(c), at: q.at });
  }
  if (!list.some((s) => s.kind === "sent")) list.unshift({ kind: "sent", by: "you", at: c.sentAt ?? c.at });
  // The lead that takes a comment it printed itself (`hold --as lead`): one step, "Picked by lead".
  return list.filter((s, i) => !(s.kind === "held" && s.by === "lead" && list[i - 1]?.kind === "picked" && list[i - 1]?.by === "lead"));
}

function stepWords(s: Step, again: boolean): ReactNode {
  switch (s.kind) {
    case "sent":
      return s.text ? `You answered: "${s.text}"` : again ? "Sent again by you" : "Sent by you";
    case "picked":
      return (
        <>
          Picked by <b>{s.by && s.by !== "lead" ? s.by : "the agent"}</b>
        </>
      );
    case "held":
      return s.by === "lead" || !s.by ? (
        <>
          Taken by <b>the agent</b>
        </>
      ) : (
        <>
          Given to subagent <b>{s.by}</b>
        </>
      );
    case "progress":
      return `«${s.text ?? ""}»`;
    case "asked":
      return `Asked you: "${s.text ?? ""}"`;
    case "replied":
      return `Answered: "${s.text ?? ""}"`;
  }
}

function doneSteps(d: Extract<Done, { kind: "comment" }>): Step[] {
  const list = stepsOf(d.comment, false);
  if (list.some((s) => isAnswer(s, d))) return list;
  return [...list, { kind: "replied", text: oneLine(d.reply.text), by: d.who, at: d.reply.at }];
}

/** The step of the row's answer («asked»: a task the user closed under a question back). */
const isAnswer = (s: Step, d: Extract<Done, { kind: "comment" }>) => (s.kind === "replied" || s.kind === "asked") && s.at === d.reply.at;

/** An answer a step cannot hold (one line of 200, src/comments.ts STEP_TEXT): the open row shows it whole. */
const longAnswer = (text: string) => text.trim().length > 200 || text.trim().includes("\n");

type RowMeter = { pct?: number; done?: number; total?: number; steps?: PlanStep[]; subagents?: SubagentRun[] };

/**
 * Links detected AgentRuns to active comments/jobs when their `targets` mention a comment/task/job id,
 * so board rows show live progress rings/subagents without pulling unrelated external Orca/Terminal
 * sessions into the top-bar "working" counter.
 */
export function partitionAgents(comments: Comment[], jobs: Job[], agents: AgentRun[] = [], now = Date.now()): {
  byTarget: Map<string, AgentRun>;
  standalone: AgentRun[];
} {
  const commentIds = new Set(comments.map((c) => c.id));
  const jobIds = new Set(jobs.map((j) => j.id));
  const byTarget = new Map<string, AgentRun>();
  for (const a of agents) {
    const running = isAgentRunning(a, now);
    if (a.status === "running" && !running) continue;
    for (const id of a.targets ?? []) {
      if (commentIds.has(id) || jobIds.has(id)) {
        if (!byTarget.has(id)) byTarget.set(id, a);
      }
    }
  }
  return { byTarget, standalone: [] };
}

function mergeMeter(explicit: RowMeter | undefined, agent: AgentRun | undefined): RowMeter | undefined {
  const hasExplicit = explicit && (explicit.pct !== undefined || explicit.done !== undefined || explicit.steps?.length);
  if (hasExplicit) {
    return {
      ...explicit,
      ...(agent?.subagents?.length ? { subagents: agent.subagents } : {}),
    };
  }
  if (!agent) return undefined;
  if (agent.pct === undefined && agent.done === undefined && !agent.steps?.length && !agent.subagents?.length) return undefined;
  return {
    pct: agent.pct,
    done: agent.done,
    total: agent.total,
    steps: agent.steps,
    subagents: agent.subagents,
  };
}

/** 18×18 SVG progress ring (UX audit 05C): a coral arc on a grey track, a closed black circle at 100%. With no total
 * one open arc turns, as the one beside «working»: no track, so a grey circle always means a known percent. */
export function ProgressRing({ pct }: { pct?: number }) {
  const unknown = pct === undefined;
  const clamped = unknown ? 0 : Math.max(0, Math.min(100, pct));
  return (
    <svg
      className={`bd-wring${unknown ? " unknown" : ""}`}
      viewBox="0 0 20 20"
      role="progressbar"
      aria-label={unknown ? "Working" : "Task progress"}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={unknown ? undefined : clamped}
    >
      {!unknown && <circle className="bd-wring-track" cx="10" cy="10" r="7.5" strokeWidth="2.3" />}
      <circle
        className="bd-wring-arc"
        cx="10"
        cy="10"
        r="7.5"
        strokeWidth="2.3"
        pathLength={100}
        strokeDasharray={unknown ? "75 25" : "100"}
        strokeDashoffset={unknown ? 0 : 100 - clamped}
        style={{ opacity: !unknown && clamped === 0 ? 0 : 1 }}
      />
    </svg>
  );
}

function PlanChecklist({ steps }: { steps: PlanStep[] }) {
  return (
    <ul className="bd-plan" aria-label="Task steps">
      {steps.map((s, i) => (
        <li key={i} className={`bd-plan-item ${s.status}`}>
          <span className="bd-plan-mark" aria-hidden>
            {s.status === "done" ? <Checkmark size={12} variant="outline" /> : s.status === "skipped" ? "–" : s.status === "failed" ? "×" : null}
          </span>
          <span className="bd-plan-title">{s.title}</span>
        </li>
      ))}
    </ul>
  );
}

function SubagentList({ subagents }: { subagents: SubagentRun[] }) {
  return (
    <ul className="bd-subs" aria-label="Subagents">
      {subagents.map((sub) => {
        const pct = meterPct(sub);
        const lbl = meterLabel(sub);
        return (
          <li key={sub.id} className={`bd-sub ${sub.status}`}>
            <span className="bd-sub-mark">
              {sub.status === "done" ? <Checkmark size={12} variant="outline" /> : <span className="bd-spin" aria-hidden />}
            </span>
            <span className="bd-sub-name">{sub.name}</span>
            {sub.current && sub.status === "running" && <span className="bd-sub-cur">{sub.current}</span>}
            {pct !== undefined && (
              <span className="bd-sub-meter">
                <span className="bd-wbar mini" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
                  <span style={{ width: `${pct}%` }} />
                </span>
                {lbl && <span className="bd-wprog-num">{lbl}</span>}
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

function subagentSuffix(subagents: SubagentRun[] | undefined): string {
  if (!subagents?.length) return "";
  const done = subagents.filter((s) => s.status === "done").length;
  const total = subagents.length;
  return total === 1 ? (done === 1 ? "1 subagent done" : `subagent ${subagents[0].name}`) : `${done}/${total} subagents`;
}

function replyAuthor(by: string, c: Comment): string {
  if (by === "you") return "You";
  if (by.startsWith("you ")) return by;
  return isAgentRuntime(by) ? holder(c) : by;
}

/** The pictures and files the user gave a task; a picture that is not on this Mac (a board from git) shows nothing. */
export const taskPics = (c: Pick<Comment, "id" | "pictures" | "files">) =>
  c.pictures?.length || c.files?.length ? (
    <div className="bd-task-pics sent">
      {c.pictures?.map((n, i) => (
        <span key={n} className="bd-task-pic">
          <img src={taskPicSrc(c.id, n)} alt={`Picture ${i + 1}`} onError={(e) => e.currentTarget.parentElement?.remove()} />
        </span>
      ))}
      {c.files?.map((n) => <FileChip key={n} name={n.replace(/^f_[0-9a-f]{12}-/, "")} />)}
    </div>
  ) : undefined;

/** Compact inline reply composer inside an expanded «Waits for you» row (Enter sends, Shift+Enter newline). */
function AskReplyBox({
  who,
  draft,
  onDraft,
  onSend,
}: {
  who: string;
  draft: string;
  onDraft: (v: string) => void;
  onSend: (text: string) => Promise<string | null>;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const canSend = draft.trim().length > 0 && !busy;

  useEffect(() => {
    if (typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches) return;
    ref.current?.focus();
  }, []);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(110, Math.max(34, el.scrollHeight))}px`;
  }, [draft]);

  const submit = async () => {
    const text = draft.trim();
    if (!text || busy) return;
    setBusy(true);
    setError("");
    try {
      const err = await onSend(text);
      if (err) setError(err);
      else onDraft("");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="bd-wreply"
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
    >
      <div className="bd-wreply-box">
        <textarea
          ref={ref}
          rows={1}
          placeholder={`Reply to ${who}…`}
          aria-label={`Reply to ${who}`}
          value={draft}
          disabled={busy}
          onChange={(e) => {
            onDraft(e.target.value);
            if (error) setError("");
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void submit();
            }
          }}
        />
        <button
          type="button"
          className="bd-wreply-send"
          title="Send answer (Enter)"
          aria-label="Send answer"
          disabled={!canSend}
          onClick={() => void submit()}
        >
          {busy ? <span className="bd-spin" aria-hidden /> : <Send size={14} variant="outline" />}
        </button>
      </div>
      {error && (
        <div className="bd-wreply-err" role="alert">
          {error}
        </div>
      )}
    </div>
  );
}

type RowProps = {
  id: string;
  mark: ReactNode;
  task: string;
  who: string;
  line: string;
  start: number;
  steps: { words: ReactNode; at: string }[];
  /** Determinate completeness meter, checklist, and subagents when available. */
  meter?: RowMeter;
  /** The newest step is what happens now (a row in work): its time reads «now». */
  live: boolean;
  /** A finished row: a green check, the last step (the answer) green. */
  done?: boolean;
  open: boolean;
  toggle: () => void;
  /** Row click toggles expansion instead of jumping to the board (used for «Waits for you»). */
  expandOnClick?: boolean;
  show?: () => void;
  /** Subtle «Show on board» link inside the expanded card when row click expands inline. */
  showLink?: () => void;
  /** Full words shown first when the row is open (a question back: the comment and the question whole). */
  /** The pictures the user pasted into the task. */
  pics?: ReactNode;
  detail?: ReactNode;
  /** Inline reply box inside an expanded «Waits for you» row. */
  replyBox?: ReactNode;
  /** A question back: «Close» ends it without an answer (the comment closes). */
  close?: () => void;
  /** Optional inline × action (dismiss a stuck agent row or cancel a terminal job). */
  dismiss?: { label: string; onClick: () => void };
  now: number;
};

// A press on a regular row shows its comment; on «Waits for you», a press anywhere on the row expands it
// inline so you read the full question and can answer right away (with «Show on board» inside).
function Row({ id, mark, task, who, line, start, steps, meter, live, done, open, toggle, expandOnClick, show, showLink, pics, detail, replyBox, close, dismiss, now }: RowProps) {
  const press = expandOnClick ? toggle : (show ?? toggle);
  const key = (e: KeyboardEvent) => {
    if (e.target !== e.currentTarget || (e.key !== "Enter" && e.key !== " ")) return;
    e.preventDefault();
    press();
  };
  const subNote = subagentSuffix(meter?.subagents);
  const pct = meterPct(meter);
  const showPct = pct !== undefined && !done;
  return (
    <div className={`bd-wrow${open ? " open" : ""}${done ? " done" : ""}${live && !done ? " live" : ""}`} role="button" tabIndex={0} data-row={id} onClick={press} onKeyDown={key}>
      <span className="bd-wrow-mark">{mark}</span>
      <div className="bd-wrow-main">
        <div className={`bd-wrow-task${showPct ? " has-pct" : ""}`}>
          <span className="bd-wrow-task-text">{task}</span>
          {showPct && <span className="bd-wrow-pct">{pct}%</span>}
        </div>
        <div className="bd-wrow-line">
          <b>{who}</b>
          {line ? ` · ${line}` : ""}
          {subNote ? ` · ${subNote}` : ""}
        </div>
        {open && pics}
        {open && detail}
        {open && replyBox}
        {open && meter?.steps?.length ? <PlanChecklist steps={meter.steps} /> : null}
        {open && meter?.subagents?.length ? <SubagentList subagents={meter.subagents} /> : null}
        {open && steps.length > 0 && (
          <ol className="bd-steps">
            {steps.map((s, i) => {
              const newest = i === steps.length - 1;
              return (
                <li key={i} className={newest ? "now" : undefined}>
                  {s.words}
                  <span className="bd-step-at" title={newest && live ? clock(s.at, now) : undefined}>
                    {newest && live ? "now" : clock(s.at, now)}
                  </span>
                </li>
              );
            })}
          </ol>
        )}
        {open && (showLink || close) && (
          <div className="bd-wacts" onClick={(e) => e.stopPropagation()}>
            {showLink && (
              <button
                type="button"
                className="bd-wshow primary"
                onClick={(e) => {
                  e.stopPropagation();
                  showLink();
                }}
              >
                Show on board
              </button>
            )}
            {close && (
              <button
                type="button"
                className="bd-wshow"
                onClick={(e) => {
                  e.stopPropagation();
                  close();
                }}
              >
                Close without an answer
              </button>
            )}
          </div>
        )}
      </div>
      <span className="bd-wrow-time">{since(now - start)}</span>
      {dismiss && (
        <button
          className="bd-wrow-x"
          title={dismiss.label}
          aria-label={dismiss.label}
          onClick={(e) => {
            e.stopPropagation();
            dismiss.onClick();
          }}
        >
          <Dismiss size={12} animate="none" />
        </button>
      )}
      <button
        className="bd-wrow-chev"
        aria-label={open ? (expandOnClick ? "Collapse question" : "Hide the steps") : expandOnClick ? "Expand question" : "Show the steps"}
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation();
          toggle();
        }}
      >
        <ChevronRight size={12} animate="none" />
      </button>
    </div>
  );
}

export function WorkingPanel({ comments, asks, jobs, agents = [], done, now, pageName, onBoard, showComment, answerComment, onReadComment, focusRow, closeComment, showJob, cancelJob, dismissAgent, seeAgents }: WorkingProps) {
  const [open, setOpen] = useState<Set<string>>(() => new Set(focusRow ? [focusRow] : []));
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const panelRef = useRef<HTMLDivElement>(null);
  // «Show all N»: the rest of today's (at most DONE_MAX) in the same group.
  const [all, setAll] = useState(false);
  const [sure, setSure] = useState(false);
  const { byTarget } = partitionAgents(comments, jobs, agents, now);

  useEffect(() => {
    if (!focusRow) return;
    setOpen((prev) => {
      if (prev.has(focusRow)) return prev;
      const next = new Set(prev);
      next.add(focusRow);
      return next;
    });
    requestAnimationFrame(() => {
      panelRef.current?.querySelector(`[data-row="${CSS.escape(focusRow)}"]`)?.scrollIntoView({ block: "nearest" });
    });
    // Read now, not at the press on the list: its words are on screen.
    const shown = asks.find((c) => `c:${c.id}` === focusRow) ?? done.flatMap((d) => (d.kind === "comment" && d.id === focusRow ? [d.comment] : []))[0];
    if (shown) onReadComment?.(shown);
  }, [focusRow]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggle = (id: string, askComment?: Comment) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) {
        next.add(id);
        if (askComment) onReadComment?.(askComment);
      }
      return next;
    });

  const task = (c: Comment) => {
    const page = pageName(c);
    const words = oneLine(c.text);
    return `«${words.length > 160 ? words.slice(0, 159) + "…" : words}»${page ? ` · ${page}` : ""}`;
  };
  const stepList = (steps: Step[]) => steps.map((s, i) => ({ words: stepWords(s, s.kind === "sent" && steps.slice(0, i).some((x) => x.kind === "sent")), at: s.at }));

  const commentRow = (c: Comment, waits: boolean) => {
    const id = `c:${c.id}`;
    const steps = waits ? [] : stepsOf(c, false);
    const linked = waits ? undefined : byTarget.get(c.id);
    const meter = waits ? undefined : mergeMeter(c.work, linked);
    const nonFastReplies = waits ? c.replies.filter((r) => r.by !== "fast") : [];
    const question = waits ? [...nonFastReplies].reverse().find((r) => r.by !== "you" && !r.by.startsWith("you "))?.text : undefined;
    const statusLine = waits ? `asked you: «${oneLine(question ?? "")}»` : c.work ? oneLine(c.work.text) : linked?.current ? oneLine(linked.current) : "accepted";
    const pct = meterPct(meter);
    return (
      <Row
        key={id}
        id={id}
        mark={waits ? <AskMark /> : <ProgressRing pct={pct} />}
        task={task(c)}
        pics={taskPics(c)}
        who={holder(c)}
        line={statusLine}
        start={startOf(c)}
        steps={stepList(steps)}
        meter={meter}
        live={!waits}
        open={open.has(id)}
        toggle={() => toggle(id, waits ? c : undefined)}
        expandOnClick={waits}
        show={!waits && onBoard(c) ? () => showComment(c) : undefined}
        showLink={waits && onBoard(c) ? () => showComment(c) : undefined}
        detail={
          waits ? (
            <div className="bd-wdetail" onClick={(e) => e.stopPropagation()}>
              <div className="bd-wdetail-turn">
                <div className="bd-wdetail-head">
                  <b>You</b>
                  <span className="bd-wdetail-at">{clock(c.sentAt ?? c.at, now)}</span>
                </div>
                <div className="bd-wdetail-body">
                  <LinkedText text={c.text} />
                </div>
              </div>
              {nonFastReplies.map((r, i) => (
                <div key={i} className={`bd-wdetail-turn${i === nonFastReplies.length - 1 ? " latest" : ""}`}>
                  <div className="bd-wdetail-head">
                    <b>{replyAuthor(r.by, c)}</b>
                    <span className="bd-wdetail-at">{clock(r.at, now)}</span>
                  </div>
                  <div className="bd-wdetail-body">
                    <LinkedText text={r.text} />
                  </div>
                </div>
              ))}
            </div>
          ) : undefined
        }
        replyBox={
          waits && answerComment ? (
            <AskReplyBox
              who={holder(c)}
              draft={drafts[c.id] ?? ""}
              onDraft={(v) => setDrafts((prev) => ({ ...prev, [c.id]: v }))}
              onSend={async (text) => {
                const err = await answerComment(c, text);
                if (!err) {
                  setOpen((prev) => {
                    const next = new Set(prev);
                    next.delete(id);
                    return next;
                  });
                }
                return err;
              }}
            />
          ) : undefined
        }
        close={waits && closeComment ? () => closeComment(c) : undefined}
        now={now}
      />
    );
  };

  const jobSteps = (j: Job): { words: ReactNode; at: string }[] => [
    {
      words: (
        <>
          Started by <b>{j.by}</b>
        </>
      ),
      at: j.startedAt,
    },
    ...j.lines.map((l) => ({ words: `«${l.text}»`, at: l.at })),
  ];

  const doneRow = (d: Done) => {
    const mark = <Checkmark size={12} variant="outline" />;
    if (d.kind === "comment") {
      const c = d.comment;
      // A task's words show in its row only (no pin, no thread): a press opens the row too, and that reads it.
      const own = c.kind === "task" ? c : undefined;
      const long = longAnswer(d.reply.text);
      return (
        <Row
          key={d.id}
          id={d.id}
          mark={mark}
          task={task(c)}
          pics={taskPics(c)}
          who={d.who}
          line={d.line}
          start={d.at}
          detail={
            long ? (
              <div className="bd-wdetail" onClick={(e) => e.stopPropagation()}>
                <div className="bd-wdetail-turn">
                  <div className="bd-wdetail-head">
                    <b>{d.who}</b>
                    <span className="bd-wdetail-at">{clock(d.reply.at, now)}</span>
                  </div>
                  <div className="bd-wdetail-body">
                    <LinkedText text={d.reply.text.trim()} />
                  </div>
                </div>
              </div>
            ) : undefined
          }
          steps={stepList(doneSteps(d).filter((s) => !(long && isAnswer(s, d))))}
          live={false}
          done
          open={open.has(d.id)}
          toggle={() => toggle(d.id, own)}
          show={
            onBoard(c)
              ? () => {
                  if (own && !open.has(d.id)) toggle(d.id, own);
                  showComment(c);
                }
              : undefined
          }
          now={now}
        />
      );
    }
    const j = d.job;
    const steps = jobSteps(j);
    if (j.doneAt && !j.lines.some((l) => l.at === j.doneAt)) steps.push({ words: "Done", at: j.doneAt });
    return (
      <Row
        key={d.id}
        id={d.id}
        mark={mark}
        task={j.title}
        who={d.who}
        line={d.line}
        start={d.at}
        steps={steps}
        live={false}
        done
        open={open.has(d.id)}
        toggle={() => toggle(d.id)}
        show={j.page ? () => showJob(j) : undefined}
        now={now}
      />
    );
  };

  const jobRow = (j: Job) => {
    const id = `j:${j.id}`;
    const last = j.lines[j.lines.length - 1]?.text;
    const steps = jobSteps(j);
    const meter = mergeMeter(j.progress, byTarget.get(j.id));
    return (
      <Row
        key={id}
        id={id}
        mark={<ProgressRing pct={meterPct(meter)} />}
        task={j.title}
        who={j.by}
        line={last ?? "started"}
        start={Date.parse(j.startedAt) || now}
        steps={steps}
        meter={meter}
        live
        open={open.has(id)}
        toggle={() => toggle(id)}
        show={j.page ? () => showJob(j) : undefined}
        dismiss={cancelJob ? { label: "Cancel job", onClick: () => cancelJob(j) } : undefined}
        now={now}
      />
    );
  };

  return (
    <div ref={panelRef} className="bd-working bd-panel" role="region" aria-label="Who works on what now, what finished today">
      {asks.length > 0 && (
        <>
          <div className="bd-wsec">
            For you · {asks.length}
            {closeComment && (
              // «Clear all»: closes every open
              // question; a first press asks once, the second within 4 s does it.
              <button
                className={`bd-wsec-act${sure ? " sure" : ""}`}
                onClick={() => {
                  if (!sure) {
                    setSure(true);
                    setTimeout(() => setSure(false), 4000);
                    return;
                  }
                  setSure(false);
                  for (const c of asks) closeComment(c);
                }}
              >
                {sure ? `Close all ${asks.length}?` : "Clear all"}
              </button>
            )}
          </div>
          {asks.map((c) => commentRow(c, true))}
        </>
      )}
      {comments.length > 0 && (
        <>
          <div className="bd-wsec">
            From comments · {comments.length}
            {seeAgents && (
              <button className="bd-wsec-act" onClick={seeAgents}>
                See the work
              </button>
            )}
          </div>
          {comments.map((c) => commentRow(c, false))}
        </>
      )}
      {jobs.length > 0 && (
        <>
          <div className="bd-wsec">From the terminal · {jobs.length}</div>
          {jobs.map(jobRow)}
        </>
      )}
      {done.length > 0 && (
        <>
          <div className="bd-wsec">
            {done.some((d) => d.at < dayStart(now)) ? "Done" : "Done today"} · {done.length}
          </div>
          {done.filter((d, i) => i < (all ? DONE_MAX : DONE_FIRST) || d.id === focusRow).map(doneRow)}
          {done.length > DONE_FIRST && (
            <button className="bd-wmore" aria-expanded={all} onClick={() => setAll((a) => !a)}>
              {all ? "Show less" : done.length > DONE_MAX ? `Show the last ${DONE_MAX}` : `Show all ${done.length}`}
            </button>
          )}
        </>
      )}
    </div>
  );
}
