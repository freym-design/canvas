// The thread of one pin (ui/pinModel.ts): your comments at that point, the agent's replies, one input.
// Enter sends a comment to the agent at once. ⌥Enter (or the small Queue button) keeps it in the
// queue ("in the queue") until you press "Send N comments" (one batch for the page). Pen marks you
// drew on the node go with the next comment. Shift+Enter is a new line; Esc closes. After a send or
// a queue the box closes (App.tsx onAdded) and the comment tool stays on: the next tap, the next pin.
// The box: one white box is the field; the text (two lines high, it grows
// to five) and its buttons are inside it: the pen left, the clock (queue) and Send right. A new pin
// (no comments yet) has no head: its × sits at the right end of the text line. The comment's
// drawing has a short grey note right of the pen.
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { agentMentionHits, leadingAgentMentionQuery, parseProviderMention, postComment, sendComment, type AddOp, type AgentMentionOption, type AgentProviderId, type AgentProviderStatus, type BoardNode, type Comment } from "./api";
import type { Stroke } from "./ink";
import { ArrowUndo, Checkmark, Clock, Delete, Dismiss, Send } from "./icons";
import { Loop } from "./icons/Loop";
import { Spinner } from "./Activity";
import { commentState, lastWord } from "./status";
import { meterLabel, meterPct } from "../src/progress-model";
import { keyLetter } from "./keys";
import { useNarrow } from "./PagePanel";
import { useDockedComment } from "./keyboard";
import { questionAt } from "../src/working";
import { AgentBrandIcon } from "./AgentBrandIcon";
import { agentDot } from "./agentFeed";
import { ProgressRing } from "./Working";
import { LinkedText } from "./LinkedText";
import { IconButton } from "./parts";

function ago(iso: string): string {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  if (s < 86400) return `${Math.floor(s / 3600)} h`;
  return new Date(iso).toLocaleDateString();
}

function span(ms: number): string {
  const m = Math.max(1, Math.round(ms / 60_000));
  if (m < 60) return `${m} min`;
  if (m < 48 * 60) return `${Math.round(m / 60)} h`;
  return `${Math.round(m / 1440)} days`;
}

/** "claude" → "Claude"; the agent signs its own replies (freym reply --by). */
const who = (by: string) => (by ? by[0].toUpperCase() + by.slice(1) : "Agent");
function meta(c: Comment): string {
  return c.draft ? "in the queue" : c.status === "open" ? "sent · waiting for the agent" : "done";
}

/** The state line of a sent comment: who has it now. */
function stateLine(c: Comment, now: number): { text: string; working: boolean } {
  const s = commentState(c, now);
  const who = c.agent ?? "the agent";
  if (s === "done") return { text: c.agent ? `done · ${c.agent}` : "done", working: false };
  // A question back, not an answer (the owner's own word to a guest leaves the comment open too).
  if (s === "asks") return { text: `${who} ${questionAt(c) === undefined ? "answered" : "asked"} · open`, working: false };
  // As the task rows say it: «‹agent› · ‹newest step›» (one line in the box, the full words on hover).
  if (s === "working") return { text: c.work ? `${who} · ${c.work.text}` : `accepted by ${who}`, working: true };
  const at = lastWord(c);
  if (c.workActive === false) return { text: "waiting for the agent", working: false };
  return { text: at ? `${who} got it · no update for ${span(now - Date.parse(at))}` : "sent · waiting for the agent", working: false };
}

/**
 * Where a new comment in this box goes: its node or page, its pin, the page's scroll then, and the page's
 * state taken when the pin went down (the fallback when the frame is gone at Send).
 */
export type CommentTarget = Pick<AddOp, "nodeId" | "page" | "pin" | "markScroll" | "state">;

export function CommentPanel({
  node,
  title,
  target,
  onAdded,
  style,
  comments,
  marks,
  markTime,
  markScroll,
  clearMarks,
  undoMark,
  inkOn = false,
  onInk,
  onClose,
  readOnly,
  freshState,
  providers,
  activeProvider,
}: {
  /** The node the pin is on (none: the empty canvas). */
  node?: BoardNode;
  title: string;
  target: CommentTarget;
  /** A comment was added: the thread is now that comment's pin. */
  /** `here`: the box still shows the place it was sent from (else another pin is open: it stays). */
  onAdded?: (c: Comment, here: boolean) => void;
  /** Next to the pin (none: the default place, and always on a phone). */
  style?: CSSProperties;
  comments: Comment[];
  marks: Stroke[];
  markTime?: number;
  /** Where the page was scrolled when the marks were drawn. */
  markScroll?: { x: number; y: number };
  clearMarks: () => void;
  /** ⌘Z in an empty box: take back the last stroke. */
  undoMark: () => void;
  /** The pen of this comment is on: strokes on the canvas go with it (the box's pen button). */
  inkOn?: boolean;
  /** The box's pen button: draw for this comment, or stop. None: no pen (a read-only copy). */
  onInk?: () => void;
  onClose: () => void;
  /** A read-only copy: the thread, no input. */
  readOnly?: boolean;
  /**
   * The state of the node's live page at Send: its address, the
   * clicks, the DOM. None or nothing back: the state taken when the pin went down (`target.state`).
   */
  freshState?: () => Promise<AddOp["state"]>;
  /** The agents for `@claude` / `@codex` / `@agy` autocomplete. */
  providers?: AgentProviderStatus[];
  /** Currently active managed provider (chosen tab + composer) to prefill `@claude ` / `@codex ` / `@agy `. */
  activeProvider?: AgentProviderId;
}) {
  /** A phone-size screen: the shortest words in the field. */
  const narrow = useNarrow();
  const docked = useDockedComment();
  const placement = docked ? undefined : style;
  const [undoError, setUndoError] = useState<{ id: string; text: string } | null>(null);
  const allAgentOptions = !readOnly ? agentMentionHits(providers, "") : [];
  const multiAgent = allAgentOptions.length > 0;
  const defaultChoiceId: AgentProviderId | null = multiAgent
    ? allAgentOptions.find((o) => o.id === activeProvider)?.id ??
      allAgentOptions.find((o) => o.ready)?.id ??
      allAgentOptions[0]?.id ??
      null
    : null;
  const [choiceId, setChoiceId] = useState<AgentProviderId | null>(defaultChoiceId);
  const [chipOpen, setChipOpen] = useState(false);
  const choice: AgentMentionOption | null =
    multiAgent && choiceId ? allAgentOptions.find((o) => o.id === choiceId) ?? null : null;
  const [text, setText] = useState("");
  const [caret, setCaret] = useState(0);
  const [mPick, setMPick] = useState(0);
  const [mClosed, setMClosed] = useState<string | null>(null);
  const [busy, setBusy] = useState<false | "send" | "queue">(false);
  const [error, setError] = useState("");
  const [lastQueue, setLastQueue] = useState(false);
  const [offline, setOffline] = useState(() => typeof navigator !== "undefined" && navigator.onLine === false);
  const mounted = useRef(true);
  const chipRef = useRef<HTMLButtonElement>(null);
  const composeRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    const on = () => setOffline(false);
    const off = () => setOffline(true);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
    };
  }, []);
  useEffect(() => {
    if (!chipOpen) return;
    const outside = (e: PointerEvent) => {
      if (composeRef.current && !composeRef.current.contains(e.target as Node)) setChipOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [chipOpen]);
  const prevDefaultRef = useRef(defaultChoiceId);
  useEffect(() => {
    if (prevDefaultRef.current !== defaultChoiceId) {
      prevDefaultRef.current = defaultChoiceId;
      if (!text) setChoiceId(defaultChoiceId);
    }
  }, [defaultChoiceId, text]);
  const input = useRef<HTMLTextAreaElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  // The field grows with its text (wrapped lines too), up to five lines; then it scrolls.
  const resizeInput = () => {
    const el = input.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  };
  useLayoutEffect(resizeInput, [text, readOnly]);
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    const chip = chipRef.current;
    el.style.textIndent = chip ? `${chip.offsetWidth + 7}px` : "0px";
    el.dataset.recipient = choice?.id ?? "";
    resizeInput();
  }, [choice?.id, choice?.label, multiAgent, readOnly]);
  useLayoutEffect(() => {
    const el = input.current;
    if (!el) return;
    let width = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      resizeInput();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [readOnly]);
  /** A new pin: no title row; the × goes into the box. A read-only thread keeps its head (no box). */
  const headless = comments.length === 0 && !readOnly;

  // Scrolling the source page changes markScroll, but does not open a different thread.
  const where = JSON.stringify([target.nodeId, target.page, target.pin]);
  useEffect(() => {
    const el = input.current;
    if (!el) return;
    el.focus({ preventScroll: true });
    el.setSelectionRange(el.value.length, el.value.length);
    setCaret(el.value.length);
  }, [where, readOnly]);
  useLayoutEffect(() => {
    following.current = true;
    setError("");
    setLastQueue(false);
    // The comment on its way belongs to the pin before: the box at the new place starts fresh with the active agent chip.
    if (sent.current !== null) {
      sent.current = null;
      setText("");
      setCaret(0);
      setChoiceId(defaultChoiceId);
      setChipOpen(false);
      clearMarks();
    } else if (!text) {
      setChoiceId(defaultChoiceId);
      setChipOpen(false);
    }
  }, [where]); // eslint-disable-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    if (following.current) list.current?.scrollTo({ top: list.current.scrollHeight });
  }, [comments, where]);
  useLayoutEffect(() => {
    const el = list.current;
    if (!el) return;
    // Keep the latest message visible as the keyboard or growing field reduces the history.
    // A reader who scrolled up stays where they were, including across live board updates.
    const observer = new ResizeObserver(() => {
      if (following.current) el.scrollTo({ top: el.scrollHeight });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [comments.length > 0]);

  // Another pin opened while a comment is on its way: `sent` = the words on their way, for as long as the box is at the place they were sent from.
  // A draft that is not sent yet keeps its words when its pin is put in another place.
  const sent = useRef<string | null>(null);
  /** The error is about a comment whose words are not in the box: it stays while the person types, with no Retry. */
  const [lost, setLost] = useState(false);
  const meaningfulText = text.replace(/^\s*@(?:claude|codex|agy|antigravity)\b[\s,:;-]*/i, "").trim();
  const canAdd = Boolean(meaningfulText || marks.length > 0) && !busy;
  /** queue: keep it for "Send N comments" (⌥Enter, Queue); else it goes to the agent now. */
  const submit = async (queue = false) => {
    if (!canAdd) return;
    setError("");
    setLastQueue(queue);
    setBusy(queue ? "queue" : "send");
    sent.current = text;
    /** It arrived. True: the box is still the one it was sent from, and it is reset for the next comment. */
    const arrived = () => {
      const here = sent.current !== null;
      sent.current = null;
      if (here) {
        setText("");
        setCaret(0);
        setChoiceId(defaultChoiceId);
        setChipOpen(false);
        clearMarks();
      }
      return here;
    };
    const failed = (why: string) => {
      const mine = sent.current !== null;
      sent.current = null;
      setLost(!mine);
      setError(mine || !text.trim() ? why : `«${text.trim()}»: ${why}`);
    };
    try {
      const scroll = marks.length ? markScroll : target.markScroll;
      const state = (freshState ? await freshState().catch(() => undefined) : undefined) ?? target.state;
      const targetProvider = choice?.id ?? parseProviderMention(text) ?? (!multiAgent && activeProvider ? activeProvider : undefined);
      const res = await postComment({
        op: "add",
        ...target,
        ...(state ? { state } : { state: undefined }),
        text: text.trim(),
        ...(queue ? {} : { send: true }),
        ...(targetProvider ? { targetProvider } : {}),
        ...(marks.length ? { marks, ...(markTime !== undefined ? { markTime } : {}) } : {}),
        ...(scroll ? { markScroll: scroll } : { markScroll: undefined }),
      });
      if (!mounted.current) return;
      if (res.ok) {
        const here = arrived();
        if (here) setError("");
        onAdded?.(res.comment, here);
      } else failed(res.error);
    } finally {
      if (mounted.current) setBusy(false);
    }
  };

  const beforeCaret = text.slice(0, caret);
  const mentionQ = !readOnly ? leadingAgentMentionQuery(beforeCaret) : null;
  const agentHits = agentMentionHits(providers, mentionQ);
  const menuHits = chipOpen ? allAgentOptions : agentHits;
  const mentionOpen = (chipOpen && allAgentOptions.length > 0) || (mentionQ !== null && agentHits.length > 0 && mClosed !== beforeCaret);
  useEffect(() => setMPick(0), [mentionQ, chipOpen]);
  const focusAt = (at: number) => {
    requestAnimationFrame(() => {
      const el = input.current;
      if (!el) return;
      el.focus({ preventScroll: true });
      el.setSelectionRange(at, at);
      setCaret(at);
    });
  };
  const pickAgentMention = (opt: AgentMentionOption) => {
    if (multiAgent) {
      const wasChip = chipOpen;
      const pos = wasChip ? (input.current?.selectionStart ?? text.length) : 0;
      const next = wasChip ? text : text.slice(caret).trimStart();
      setChoiceId(opt.id);
      setChipOpen(false);
      setMClosed(null);
      setText(next);
      focusAt(pos);
      return;
    }
    const start = beforeCaret.length - (mentionQ?.length ?? 0) - 1;
    const next = `${text.slice(0, start)}@${opt.handle} ${text.slice(caret)}`;
    setText(next);
    setMClosed(null);
    focusAt(start + opt.handle.length + 2);
  };

  return (
    // Keys typed here must not reach the canvas shortcuts (Delete, C, P, Shift+1).
    <div className={`bd-thread bd-panel${placement ? " at-pin" : ""}${headless ? " headless" : ""}`} style={placement} onKeyDown={(e) => e.stopPropagation()}>
      {!headless && (
        <div className="bd-thread-head">
          <span className="bd-thread-title">{title}</span>
          <IconButton title="Close (Esc)" label="Close" onClick={onClose}>
            <Dismiss size={16} />
          </IconButton>
        </div>
      )}

      {comments.length > 0 && (
        <div className="bd-thread-list" ref={list} onScroll={(e) => {
          const el = e.currentTarget;
          following.current = el.scrollHeight - el.clientHeight - el.scrollTop <= 24;
        }}>
          {comments.map((c) =>
            c.by !== "you" ? (
              <div key={c.id} className="bd-c note">
                <div className="bd-c-row">
                  <span className="bd-c-text">
                    <span className="bd-reply-by">{who(c.by)}</span>
                    <LinkedText text={c.text} />
                  </span>
                </div>
                <div className="bd-c-meta">note · {ago(c.at)}</div>
              </div>
            ) : (
              <div key={c.id} className={`bd-c${c.status === "done" ? " done" : ""}${c.draft ? " draft" : ""}`}>
                <div className="bd-c-row">
                  <span className="bd-c-text">
                    <LinkedText text={c.text} />
                  </span>
                  {readOnly ? null : c.draft ? (
                    // The trash shows when the row is hovered (always on a phone: no hover there).
                    <IconButton className="bd-c-rm" title="Remove (in the queue, not sent yet)" label="Remove" onClick={() => void sendComment({ op: "rm", id: c.id })}>
                      <Delete size={16} variant="outline" />
                    </IconButton>
                  ) : (
                    <IconButton
                      label={c.status === "open" ? "Mark as done" : "Reopen"}
                      onClick={() => {
                        setUndoError(null);
                        void sendComment({ op: c.status === "open" ? "close" : "reopen", id: c.id }).then((ok) => ok || setUndoError({ id: c.id, text: "Not changed: the board server did not take it. Try again." }));
                      }}
                    >
                      {c.status === "open" ? <Checkmark size={16} /> : <ArrowUndo size={16} />}
                    </IconButton>
                  )}
                </div>
                {(() => {
                  const st = c.draft ? { text: meta(c), working: false } : stateLine(c, Date.now());
                  if (st.working) {
                    const words = `${c.marks?.length ? "drawing · " : ""}${st.text}`;
                    const pct = meterPct(c.work);
                    const lbl = meterLabel(c.work);
                    return (
                      <div className="bd-c-meta working" title={`${words}${lbl ? ` (${lbl})` : ""} · ${ago(c.at)}`}>
                        <ProgressRing pct={pct} />
                        <span className="bd-c-meta-w">{words}</span>
                        <span className="bd-c-meta-t">
                          {lbl ? `· ${lbl} ` : ""}· {ago(c.at)}
                        </span>
                      </div>
                    );
                  }
                  return (
                    <>
                      <div className="bd-c-meta">
                        {c.marks?.length ? "drawing · " : ""}
                        {[st.text, ago(c.at)].filter(Boolean).join(" · ")}
                      </div>
                      {undoError?.id === c.id && <div className="bd-c-error in-card">{undoError.text}</div>}
                    </>
                  );
                })()}
                {c.replies.map((r, i) => (
                  <div key={i} className="bd-reply">
                    <span className="bd-reply-by">{who(r.by)}</span>
                    <span className="bd-reply-text"><LinkedText text={r.text} /></span>
                    <span className="bd-c-meta"> · {ago(r.at)}</span>
                  </div>
                ))}
              </div>
            ),
          )}
        </div>
      )}

      {readOnly ? null : (
        <>
      {error && (
        <div className="bd-c-error" role="alert">
          <span>{error}</span>
          {!busy && canAdd && !lost && (
            <button type="button" className="bd-c-retry" onMouseDown={(e) => e.preventDefault()} onClick={() => void submit(lastQueue)}>
              Retry
            </button>
          )}
        </div>
      )}
      <div ref={composeRef} className="bd-compose">
        {choice && (
          <button
            ref={chipRef}
            type="button"
            className="bd-c-recipient"
            aria-label={`Change agent: ${choice.label}`}
            title={`${choice.label} · Change agent`}
            aria-expanded={chipOpen}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              setChipOpen((v) => !v);
              input.current?.focus({ preventScroll: true });
            }}
          >
            <AgentBrandIcon id={choice.id} size={choice.id === "codex" ? 18 : 15} />
            <span>{choice.label}</span>
            <span
              className={`bd-ag-dot bd-c-status ${agentDot(choice).cls}`}
              title={agentDot(choice).words}
              aria-label={agentDot(choice).words}
            />
          </button>
        )}
        {mentionOpen && (
          <div className="bd-task-mentions bd-c-mentions" role="listbox" aria-label="Mention an AI agent">
            {menuHits.map((opt, i) => (
              <div
                key={opt.id}
                role="option"
                aria-selected={i === mPick}
                className={`bd-task-mrow bd-agent-mrow${i === mPick ? " on" : ""}`}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setMPick(i)}
                onClick={() => pickAgentMention(opt)}
              >
                <AgentBrandIcon id={opt.id} size={16} />
                <span className="bd-agent-mhandle">@{opt.handle}</span>
                <span
                  className={`bd-ag-dot bd-c-status ${agentDot(opt).cls}`}
                  title={agentDot(opt).words}
                  aria-label={agentDot(opt).words}
                />
                <span className="bd-task-msel">{opt.label}</span>
              </div>
            ))}
            {!narrow && <div className="bd-task-mhint">↑↓ to move · Enter to pick · Esc</div>}
          </div>
        )}
        <textarea
          ref={input}
          rows={1}
          aria-label="Comment"
          placeholder={
            marks.length
                ? "What should change here?"
                : node?.state === "pending" && node.agent === "you"
                  ? "The brief: what should the agent make here?"
                  : narrow
                    ? "Comment…"
                    : "Comment for the agent…"
          }
          value={text}
          onChange={(e) => {
            const val = e.target.value;
            if (chipOpen) setChipOpen(false);
            if (!readOnly && multiAgent) {
              const m = val.match(/^@(codex|claude|agy|antigravity)\s/i);
              if (m) {
                const name = m[1].toLowerCase();
                const found = allAgentOptions.find((o) => o.handle === name || o.id === name);
                if (found) {
                  setChoiceId(found.id);
                  setText(val.slice(m[0].length));
                  focusAt(0);
                  if (error && !lost) setError("");
                  return;
                }
              } else if (val.startsWith("@") && choiceId) {
                setChoiceId(null);
              }
            }
            setText(val);
            setCaret(e.target.selectionStart ?? val.length);
            if (sent.current !== null && !val.startsWith(sent.current)) sent.current = null;
            if (error && !lost) setError("");
          }}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
          onKeyDown={(e) => {
            // Enter can confirm a word on a mobile/IME keyboard. Safari also reports keyCode 229.
            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
            if (e.key === "Backspace" && choice && e.currentTarget.selectionStart === 0 && e.currentTarget.selectionEnd === 0) {
              e.preventDefault();
              setChoiceId(null);
              setChipOpen(false);
              setText("@" + text);
              focusAt(1);
              return;
            }
            if (mentionOpen) {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                setMPick((i) => (i + (e.key === "ArrowDown" ? 1 : menuHits.length - 1)) % menuHits.length);
                return;
              }
              if (e.key === "Enter" || e.key === "Tab") {
                e.preventDefault();
                pickAgentMention(menuHits[Math.min(mPick, menuHits.length - 1)]);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                if (chipOpen) setChipOpen(false);
                else setMClosed(beforeCaret);
                return;
              }
              if (chipOpen) setChipOpen(false);
            }
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              void submit(e.altKey);
            }
            // Esc ends the drawing first; a second Esc closes the box.
            if (e.key === "Escape") (inkOn && onInk ? onInk : onClose)();
            if ((e.metaKey || e.ctrlKey) && keyLetter(e) === "z" && !meaningfulText && marks.length) {
              e.preventDefault();
              undoMark();
            }
          }}
        />
        {headless && (
          <IconButton className="bd-compose-x" title="Close (Esc)" label="Close" onClick={onClose}>
            <Dismiss size={16} />
          </IconButton>
        )}
        {(
        <div className="bd-compose-bar">
          {onInk && (
            <IconButton
              on={inkOn}
              className={`bd-ink-btn${marks.length ? " has" : ""}`}
              title={inkOn ? "Stop drawing (Esc)" : "Draw for this comment: circle, point, sketch on the canvas"}
              label={inkOn ? "Stop drawing" : "Draw for this comment"}
              // The text box keeps the focus: draw, then type, then Enter.
              onMouseDown={(e) => e.preventDefault()}
              onClick={onInk}
            >
              <Loop size={16} />
            </IconButton>
          )}
          {busy ? (
            <span className="bd-compose-status" role="status">
              <Spinner />
              <span>{busy === "queue" ? "Saving…" : "Sending…"}</span>
            </span>
          ) : offline ? (
            <span className="bd-compose-status offline" role="status">
              Offline
            </span>
          ) : null}
          <span className="bd-compose-end">
            <IconButton
              className="bd-kb-hide"
              label="Hide keyboard"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => (document.activeElement as HTMLElement | null)?.blur?.()}
            >
              <svg width="16" height="16" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.125" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect x="2" y="2.5" width="14" height="8.5" rx="2" />
                <path d="M5.5 5.5h.5M8.75 5.5h.5M12 5.5h.5M6.5 8.25h5" />
                <path d="M6.75 13.75L9 16l2.25-2.25" />
              </svg>
            </IconButton>
            {(
              <IconButton
                className="bd-queue"
                title="Queue (⌥Enter): it waits for “Send” in the corner, with the others"
                label="Queue"
                disabled={!canAdd}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => void submit(true)}
              >
                <Clock size={16} variant="outline" />
              </IconButton>
            )}
            <button
              className="bd-send"
              title="Send to the agent (Enter)"
              aria-label="Send"
              disabled={!canAdd}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void submit()}
            >
              <Send size={14} variant="outline" animate="click" />
            </button>
          </span>
        </div>
        )}
      </div>
        </>
      )}
    </div>
  );
}
