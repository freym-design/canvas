// The corner's one pill. Before, 9 parts and 6 lists in up to five pills, and one finished task counted
// three times (done, replies, new). One rule now: an item counts once, in the place of its next step.
//   ◌ 2   the agent works on it         comments in work, jobs from the terminal, agents (ui/Working.tsx)
//   ○ 1   it waits for an agent         and how to start one when no watch runs (ui/WaitingPanel.tsx)
//   |     a line: the agent's side, your side
//   ? 1   for you                       a question back: read it and answer there
//   ✓ 3   new                           answers and results that you have not looked at (ui/NewPanel.tsx)
//   ≡     everything in one window      (ui/EveryPanel.tsx)
//   Send 2                              what you wrote and did not send yet, on this page
//   ✓ 5 done                            only when none of the marks is there
// The pointer on a mark shows its list, to read; a press keeps the list, with its buttons. One list at a time; Esc or a
// press outside closes it. The marks have their words when there is room (ui/roomForWords.ts). A phone: marks only, no peek.
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Comment } from "./api";
import { firstLine } from "../src/working";
import { meterLabel, meterPct } from "../src/progress-model";
import { Checkmark, Dismiss } from "./icons";
import { EveryPanel, type Group } from "./EveryPanel";
import { Peek, type Line } from "./Lines";
import { NewPanel } from "./NewPanel";
import { Roll } from "./Roll";
import { useWords } from "./roomForWords";
import { WaitingPanel, type AgentChoice, type WaitItem } from "./WaitingPanel";
import { AskMark } from "./AskMark";
import { WorkingPanel, holder, partitionAgents, startOf, type Done, type WorkingProps } from "./Working";

const phone = () => window.matchMedia("(max-width: 720px)").matches;

export const Spinner = () => <span className="bd-spin" aria-hidden />;

/** An item of «New»: an answer with its results, or a result that no answer names (src/working.ts `newRows`). */
export type NewItem = { kind: "answer" | "result"; id: string; results: string[]; line: string; where: string; page: string; pageName: string; at: number };

/** Where a comment sits: its node's title («canvas», «removed», «task») and its page. */
export type Place = { where: string; page: string; pageName: string };

export type Queue = {
  /** The drafts of this page, in the order they were written. */
  items: Comment[];
  /** How many Send takes when the selection narrows it; null = all. */
  selected: number | null;
  sending: boolean;
  onSend: () => void;
  onShow: (c: Comment) => void;
  onDrop: (c: Comment) => void;
};

type Kind = "work" | "wait" | "asks" | "new" | "done";
type Open = Kind | "all";
const WORD: Record<Kind, string> = { work: "working", wait: "waiting", asks: "for you", new: "new", done: "done" };
const MARK: Record<Kind, ReactNode> = {
  work: <Spinner />,
  wait: <span className="bd-wait-dot" />,
  asks: <AskMark />,
  new: <Checkmark size={12} variant="outline" />,
  done: <Checkmark size={12} variant="outline" />,
};
/** Which word stays the longest when the room gets small: what needs you first. */
const STAY: Kind[] = ["asks", "new", "work", "wait", "done"];
/** The pointer rests this long on a mark before its list shows, and the list stays this long after it leaves (the way down to it). */
const PEEK_IN = 90;
const PEEK_OUT = 180;

const LinesIcon = () => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden>
    <path d="M4 6h16M4 12h11M4 18h6" />
  </svg>
);

/** Right-docked agent sidebar toggle icon. */
const SidebarIcon = ({ open }: { open: boolean }) => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <rect x="3" y="4" width="18" height="16" rx="3.5" />
    {open && <path d="M14.75 4h2.75A3.5 3.5 0 0 1 21 7.5v9a3.5 3.5 0 0 1-3.5 3.5h-2.75z" fill="currentColor" stroke="none" opacity="0.22" />}
    <path d="M14.75 4v16" />
  </svg>
);

export function Activity({
  panel,
  page,
  place,
  waiting,
  waitFree,
  waitChoice,
  waitAgentLabel,
  onStartWaitAgent,
  onSwitchWaitAgent,
  folder,
  news,
  answerOf,
  queue,
  agentSidebar,
  onShowWaiting,
  onShowNew,
  onSeenAll,
}: {
  /** Comments in work, agents, questions back, done today. */
  panel: WorkingProps;
  /** The open page: a row names its page only when it is another one. */
  page: string;
  place: (c: Comment) => Place;
  /** Comments sent that no agent has (or no word for 30 min), the newest first. */
  waiting: WaitItem[];
  /** No agent takes (some of) them now (no watch runs): the list says how to start one. */
  waitFree: boolean;
  /** The agents of this Mac when none is connected: the list offers them, and a press opens the setup of one. */
  waitChoice?: AgentChoice;
  /** Managed local agent label for one-click run from WaitingPanel. */
  waitAgentLabel?: string;
  /** Run waiting comments directly with the managed local agent. */
  onStartWaitAgent?: () => void;
  /** Open agent picker / setup sidebar (02C «Switch agent»). */
  onSwitchWaitAgent?: () => void;
  /** The project's folder on the Mac, home as "~". */
  folder?: string;
  /** What the agent finished and this viewer has not looked at, the newest first. */
  news: NewItem[];
  /** The done row of a task that has an answer, of any day (src/working.ts `answerRow`); none for a comment with a pin. */
  answerOf: (id: string) => Done | undefined;
  /** What is written and not sent in this project. */
  queue?: Queue;
  /** Desktop right-corner toggle for showing/hiding the Agent Sidebar. */
  agentSidebar?: { open: boolean; toggle: () => void };
  /** Show one waiting comment on the board (its page, a fit of its node or pin, a blink) and open its thread. */
  onShowWaiting: (id: string) => void;
  /** Show one new item on the board: an answer's thread, or the result alone. That is «seen», with its results. */
  onShowNew: (i: NewItem) => void;
  onSeenAll: () => void;
}) {
  const { byTarget } = partitionAgents(panel.comments, panel.jobs, panel.agents, panel.now);
  const drafts = queue?.items ?? [];
  const count: Record<Kind, number> = {
    work: panel.comments.length + panel.jobs.length,
    wait: waiting.length,
    asks: panel.asks.length,
    new: news.length,
    done: panel.done.length,
  };
  const [open, setOpen] = useState<Open | null>(null);
  const [newPinned, setNewPinned] = useState(false);
  const [peek, setPeek] = useState<Kind | null>(null);
  const [focusRow, setFocusRow] = useState<string | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const pill = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const agents = (["work", "wait"] as Kind[]).filter((k) => count[k]);
  const yours = (["asks", "new"] as Kind[]).filter((k) => count[k]);
  const marks: Kind[] = agents.length + yours.length ? [...agents, ...yours] : count.done && !drafts.length ? ["done"] : [];
  // A task's answer pressed in «New»: its row is in «done» while it is open, also when it is of an earlier day.
  const opened = open === "done" && focusRow ? answerOf(focusRow.slice(2)) : undefined;
  // The window with everything says no more than the one mark that is there: no three lines then.
  const every = marks.length + (drafts.length ? 2 : 0) + (count.done && marks[0] !== "done" ? 1 : 0) > 1;

  // The list goes with its last item.
  const gone = open === "all" ? !every : open === "done" ? !count.done && !opened : open !== null && !count[open];
  useEffect(() => {
    if (gone) setOpen(null);
  }, [gone]);
  useEffect(() => {
    if (open !== "new" && newPinned) setNewPinned(false);
  }, [open, newPinned]);
  useEffect(() => {
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  // Esc and a press outside close it — except when the user pinned «New» open to step through items rapidly.
  // Capture: the canvas (d3-zoom) stops a press on the empty canvas from reaching the window;
  // Esc closes only this (not the comment box or the tool).
  const shut = open ?? peek;
  const keepOpen = open === "new" && newPinned;
  useEffect(() => {
    if (!shut || keepOpen) return;
    const close = () => (setOpen(null), setPeek(null));
    const down = (e: Event) => !root.current?.contains(e.target as Node) && close();
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      close();
    };
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("keydown", key, true);
    };
  }, [shut, keepOpen]);
  useEffect(() => () => clearTimeout(timer.current), []);

  const words = useWords(pill, [...(open && open !== "all" ? [open] : []), ...STAY.filter((k) => k !== open)].filter((k) => marks.includes(k)).map((k) => [k, WORD[k]]));
  if (!marks.length && !drafts.length && !opened && !agentSidebar) return null;

  /** After `wait` ms: this mark's list (null = none). A pressed list stays alone. */
  const soon = (k: Kind | null, wait: number) => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setPeek(k), wait);
  };
  const press = (k: Open | null, row: string | null = null) => {
    clearTimeout(timer.current);
    setPeek(null);
    setFocusRow(row);
    setOpen(k);
  };
  /** The item shows on the board: a phone's list covers most of the screen, so it goes (unless pinned); a peek has done its work too. */
  const shown = () => {
    if (phone() && !keepOpen) setOpen(null);
    setPeek(null);
  };
  const away = (p: { page: string; pageName: string }) => (p.page !== page ? { away: p.pageName } : {});
  const at = (c: Comment) => {
    const p = place(c);
    return { where: p.where, ...away(p) };
  };
  const wordsOf = (c: Comment) => firstLine(c.text) || (c.files?.length ? "(a file)" : c.pictures?.length ? "(a picture)" : "(the drawing)");

  const showNew = (i: NewItem) => {
    onShowNew(i);
    // A task has no pin on the canvas: its row opens, with the words and the answer.
    if (i.kind === "answer" && answerOf(i.id)) return press("done", `c:${i.id}`);
    shown();
  };
  const lines: Record<Kind, () => Line[]> = {
    work: () => {
      const row = (id: string, text: string, who: string, m: Parameters<typeof meterLabel>[0], since: number, show?: () => void): Line => {
        const step = meterLabel(m);
        return { id, mark: MARK.work, text, where: step ? `${who} · ${step}` : who, at: since, show: show ? () => (show(), shown()) : () => press("work", id) };
      };
      return [
        ...panel.comments.map((c) => row(`c:${c.id}`, wordsOf(c), holder(c), meterPct(c.work) !== undefined ? c.work : byTarget.get(c.id), startOf(c), panel.onBoard(c) && c.kind !== "task" ? () => panel.showComment(c) : undefined)),
        ...panel.jobs.map((j) => row(`j:${j.id}`, j.title, j.by, j.progress ?? byTarget.get(j.id), Date.parse(j.startedAt) || panel.now)),
      ];
    },
    wait: () => waiting.map((i) => ({ id: i.id, mark: MARK.wait, text: i.line, where: i.where, ...away(i), at: i.at, show: () => (onShowWaiting(i.id), shown()) })),
    asks: () =>
      panel.asks.map((c) => {
        const q = [...c.replies].reverse().find((r) => r.by !== "you" && !r.by.startsWith("you "));
        // The words of the question; a press opens it whole, with the box for the answer.
        return { id: `c:${c.id}`, mark: MARK.asks, text: q ? firstLine(q.text) : wordsOf(c), ...at(c), at: Date.parse(q?.at ?? "") || startOf(c), show: () => press("asks", `c:${c.id}`) };
      }),
    new: () =>
      news.map((i) => {
        const n = i.kind === "answer" ? i.results.length : 0;
        return { id: `${i.kind}:${i.id}`, mark: MARK.new, text: i.line, where: [i.where, n ? `${n} result${n === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · "), ...away(i), at: i.at, show: () => showNew(i) };
      }),
    done: () =>
      panel.done.map((d) => {
        if (d.kind === "job") return { id: d.id, mark: MARK.done, text: d.job.title, where: d.who, at: d.at, show: () => press("done", d.id) };
        const c = d.comment;
        return { id: d.id, mark: MARK.done, text: wordsOf(c), ...at(c), at: d.at, show: c.kind !== "task" && panel.onBoard(c) ? () => (panel.showComment(c), shown()) : () => press("done", d.id) };
      }),
  };
  const queued = (): Line[] =>
    drafts.map((c) => {
      const p = place(c);
      return {
        id: c.id,
        text: wordsOf(c),
        ...(c.kind === "task" ? { full: c.text.trim() || wordsOf(c), ...away(p) } : { where: p.where, ...away(p) }),
        show: () => {
          queue!.onShow(c);
          if (c.kind !== "task") press(null);
        },
        tools: [{ label: `Take back: ${wordsOf(c)}`, title: "Take it back", icon: <Dismiss size={12} variant="outline" animate="none" />, run: () => queue!.onDrop(c) }],
      };
    });

  const group = (key: Kind, name: string, act?: Group["act"]): Group => ({ key, name, mark: MARK[key], count: count[key], lines: lines[key], act });
  const groups = (): Group[] =>
    [
      group("asks", "For you"),
      group("new", "New", { label: "Mark all as seen", run: onSeenAll }),
      group("work", "Working", panel.comments.length && panel.seeAgents ? { label: "See the work", run: () => (press(null), panel.seeAgents!()) } : undefined),
      group("wait", "Waiting", waitFree ? { label: "Start an agent", run: () => press("wait") } : undefined),
      { key: "queue", name: "Not sent", count: drafts.length, lines: queued },
      group("done", "Done today"),
    ].filter((g) => g.count > 0);

  const none = { comments: [], asks: [], jobs: [], agents: [], done: [] };
  const working = (part: Partial<WorkingProps>) => (
    <WorkingPanel
      {...panel}
      {...none}
      {...part}
      {...(panel.seeAgents ? { seeAgents: () => (press(null), panel.seeAgents!()) } : {})}
      focusRow={focusRow}
      showComment={(c) => {
        panel.showComment(c);
        // Not for a done task: its words are here.
        if (!(c.kind === "task" && c.status === "done")) shown();
      }}
      showJob={(j) => (panel.showJob(j), shown())}
    />
  );
  const list = (): ReactNode => {
    switch (open) {
      case "all":
        return <EveryPanel groups={groups()} />;
      case "work":
        return working({ comments: panel.comments, jobs: panel.jobs, agents: panel.agents });
      case "asks":
        return working({ asks: panel.asks });
      case "done":
        return working({ done: opened && !panel.done.some((d) => d.id === opened.id) ? [...panel.done, opened] : panel.done });
      case "wait":
        return (
          <WaitingPanel
            lines={lines.wait()}
            free={waitFree}
            folder={folder}
            choice={waitChoice && { ...waitChoice, pick: (id) => (press(null), waitChoice.pick(id)) }}
            agentLabel={waitAgentLabel}
            onStartAgent={onStartWaitAgent ? () => (press(null), onStartWaitAgent()) : undefined}
            onSwitchAgent={onSwitchWaitAgent ? () => (press(null), onSwitchWaitAgent()) : undefined}
          />
        );
      case "new":
        return <NewPanel lines={lines.new()} seenAll={onSeenAll} pinned={newPinned} onTogglePin={() => setNewPinned((p) => !p)} />;
    }
  };

  const mark = (k: Kind) => {
    const on = open === k;
    return (
      <button
        key={k}
        className={`bd-act ${k}${on || (peek === k && !open) ? " on" : ""}`}
        aria-label={`${count[k]} ${WORD[k]}`}
        aria-expanded={on}
        onClick={() => press(on ? null : k)}
        onPointerEnter={(e) => e.pointerType === "mouse" && !e.buttons && !open && soon(k, peek ? 0 : PEEK_IN)}
      >
        {MARK[k]}
        {count[k] > 999 ? <span>999+</span> : <Roll n={count[k]} />}
        {words.has(k) && <span className="bd-act-word">{WORD[k]}</span>}
      </button>
    );
  };
  return (
    <div ref={root} className="bd-pills" onPointerLeave={(e) => e.pointerType === "mouse" && soon(null, PEEK_OUT)} onPointerEnter={() => peek && clearTimeout(timer.current)}>
      {(marks.length > 0 || drafts.length > 0 || agentSidebar) && (
        <div ref={pill} className="bd-activity bd-panel">
          {(agents.length ? agents : marks.filter((k) => k === "done")).map(mark)}
          {agents.length > 0 && yours.length > 0 && <span className="bd-act-sep" />}
          {yours.map(mark)}
          {every && (
            <button className={`bd-act every${open === "all" ? " on" : ""}`} title="Everything in one window" aria-label="Everything in one window" aria-expanded={open === "all"} onClick={() => press(open === "all" ? null : "all")} onPointerEnter={() => soon(null, 0)}>
              <LinesIcon />
            </button>
          )}
          {agentSidebar && (
            <button
              className={`bd-act every sidebar${agentSidebar.open ? " on" : ""}`}
              title={agentSidebar.open ? "Hide agent sidebar" : "Show agent sidebar"}
              aria-label={agentSidebar.open ? "Hide agent sidebar" : "Show agent sidebar"}
              aria-pressed={agentSidebar.open}
              onClick={() => {
                press(null);
                agentSidebar.toggle();
              }}
              onPointerEnter={() => soon(null, 0)}
            >
              <SidebarIcon open={agentSidebar.open} />
            </button>
          )}
          {queue && drafts.length > 0 && (
            <button className="bd-act-send" disabled={queue.sending} onClick={queue.onSend} onPointerEnter={() => soon(null, 0)} title={`Send ${drafts.length === 1 ? "it" : "them"} to the agent, as one batch`}>
              {queue.sending ? (
                <>
                  <Spinner /> Sending…
                </>
              ) : queue.selected === null ? (
                <>
                  Send <Roll n={drafts.length} />
                </>
              ) : (
                `Send ${queue.selected} selected`
              )}
            </button>
          )}
        </div>
      )}
      {open ? (
        <div className="bd-working-at">{list()}</div>
      ) : (
        peek &&
        count[peek] > 0 && (
          <div className="bd-working-at">
            <Peek items={lines[peek]()} label={`${count[peek]} ${WORD[peek]}`} hint={peek === "wait" && waitFree ? "No agent takes these now." : undefined} />
          </div>
        )
      )}
    </div>
  );
}
