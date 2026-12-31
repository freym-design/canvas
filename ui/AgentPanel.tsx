// The agent panel. It stands at the right of the canvas and shows one Claude Code session as it works
// (src/agent-stream.ts reads the session's file): the agent's words in full, its calls folded to one line each time it
// speaks again, the pictures it looked at, the files it changed. A call that touched a node of this board has the node's
// name: a press shows the node, and «Follow» moves the canvas there by itself.
// Since the same evening it is a full sidebar: the canvas ends where
// it starts, a task field of its own is always in its foot, a command shows what it prints while it runs, and the line
// under the head («2 agents · 41k tokens · 12 min») opens the list of the agents, each with its own stream.
import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { AgentRow, SessionInfo, Stopped, StreamItem, StreamRead } from "../src/agent-stream";
import { Markdown } from "./markdown";
import { boardTarget, LinkContext } from "./LinkedText";
import { Checkmark, ChevronRight } from "./icons";
import { since } from "./clip";
import { agentMark, feedOf, nextShown, sentTasks, stabilizeTabOrder, stopWords, type Shown } from "./agentFeed";
import { taskPics } from "./Working";
import { AgentStopCtx } from "./TaskField";
import { AgentBrandIcon } from "./AgentBrandIcon";
import { AgentConnectedEmpty, AgentSetupView, isProviderSignedIn, noAgentConnected, setupError, type AgentConnectionsController } from "./AgentSetup";
import { type AgentPendingApproval, type AgentPermissionMode, type AgentProviderId, type AgentProviderStatus, type Comment } from "./api";
import { clampSide, keepSideWidth, setSide, sideWidth } from "./side";
import chatArt from "./art/chat.png";
import { Button, Chip, Tab } from "./parts";

const POLL_MS = 600;
const IDLE_POLL_MS = 2000;
const KEEP = 600;
const normPath = (p: string) => p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+/g, "/");
/** Rows of the work that goes on now; the earlier ones are behind «N before». */
const LIVE_ROWS = 4;

type Steps = { t: "steps"; key: string; items: StreamItem[] };
type Part = Steps | { t: "item"; key: string; item: StreamItem };

/** The calls between two words of the agent are one part. */
function partsOf(items: StreamItem[]): Part[] {
  const out: Part[] = [];
  for (const it of items) {
    const last = out[out.length - 1];
    if ((it.kind === "tool" && !it.ask) || it.kind === "think") {
      if (last?.t === "steps") last.items.push(it);
      else out.push({ t: "steps", key: it.id, items: [it] });
    } else out.push({ t: "item", key: it.id, item: it });
  }
  return out;
}

function spell(ms: number): string {
  if (ms < 1000) return "";
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min${s % 60 && s < 600 ? ` ${s % 60} s` : ""}`;
}
const clock = (at: string) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
/** The time, with its day when that is not today: «10:29» of last week is not this morning. */
const when = (at: string) => {
  const d = new Date(at);
  return d.toDateString() === new Date().toDateString() ? clock(at) : `${d.toLocaleDateString("en-GB", { day: "numeric", month: "short" })}, ${clock(at)}`;
};
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

type Node = { id: string; title: string };

/** The nodes a call touched, by name: a press shows the node on the board. */
function Chips({ nodes, onNode, children }: { nodes: Node[]; onNode: (id: string) => void; children?: ReactNode }) {
  if (!nodes.length && (!children || (Array.isArray(children) && !children.length))) return null;
  return (
    <div className="bd-ag-chips">
      {nodes.map((n) => (
        <Chip key={n.id} title="Show it on the board" onClick={() => onNode(n.id)}>
          {n.title}
        </Chip>
      ))}
      {children}
    </div>
  );
}

const Row = memo(function Row({ it, live, now, nodes, onNode, onSub, src, printed }: { it: StreamItem; printed: Record<string, string>; live: boolean; now: number; nodes: Node[]; onNode: (id: string) => void; onSub: (id: string, name: string) => void; src: (pic: string) => string }) {
  const [open, setOpen] = useState(false);
  const more = Boolean(it.detail || it.out || it.diff || (it.kind === "think" && (it.text?.length ?? 0) > 60));
  const run = it.state === "run" && live;
  const ms = run ? now - Date.parse(it.at) : (it.ms ?? 0);
  return (
    <div className={`bd-ag-row${run ? " run" : ""}${it.state === "error" ? " bad" : ""}`}>
      <button className="bd-ag-line" aria-expanded={more ? open : undefined} disabled={!more} onClick={() => setOpen((o) => !o)}>
        <span className="bd-ag-mark" aria-hidden>{run ? <span className="bd-spin" /> : it.state === "error" ? "×" : null}</span>
        <span className="bd-ag-what">{it.kind === "think" ? it.text || "Thought" : it.text}</span>
        {(it.add !== undefined || it.del !== undefined) && (
          <span className="bd-ag-diffn">
            {it.add ? <i>+{it.add}</i> : null}
            {it.del ? <b>−{it.del}</b> : null}
          </span>
        )}
        <span className="bd-ag-ms">{it.state === "back" ? "in the background" : spell(ms)}</span>
      </button>
      <Chips nodes={nodes} onNode={onNode}>
        {it.sub && (
          <Chip title="Open the subagent's own work" onClick={() => onSub(it.sub!, it.text ?? "Subagent")}>
            Open its work
          </Chip>
        )}
      </Chips>
      {it.pics && <Pics pics={it.pics} src={src} />}
      {printed[it.id] && <pre className="bd-ag-term" aria-label="What the command prints">{printed[it.id]}</pre>}
      {open && (
        <div className="bd-ag-more">
          {it.kind === "think" ? <p>{it.text}</p> : it.detail && !it.diff && <pre>{it.detail}</pre>}
          {it.diff && (
            <pre className="diff">
              {it.diff.map((l, i) => (
                <span key={i} className={l[0] === "+" ? "add" : l[0] === "-" ? "del" : undefined}>
                  {l || " "}
                </span>
              ))}
            </pre>
          )}
          {it.out && <pre className="out">{it.out}</pre>}
        </div>
      )}
    </div>
  );
});

function Pics({ pics, src }: { pics: string[]; src: (pic: string) => string }) {
  const [big, setBig] = useState<string | null>(null);
  useEffect(() => {
    if (!big) return;
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      setBig(null);
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [big]);
  return (
    <div className="bd-ag-pics">
      {pics.map((p) => (
        <button key={p} title="Look at it" onClick={() => setBig(p)}>
          <img src={src(p)} alt="A picture the agent looked at" loading="lazy" />
        </button>
      ))}
      {big &&
        createPortal(
          <div className="bd-ag-big" role="dialog" aria-label="Picture" onClick={() => setBig(null)}>
            <img src={src(big)} alt="" />
          </div>,
          document.body,
        )}
    </div>
  );
}

const StepsPart = memo(function StepsPart({ part, live, now, nodesOf, ...row }: { part: Steps; live: boolean; now: number; nodesOf: (it: StreamItem) => Node[]; onNode: (id: string) => void; onSub: (id: string, name: string) => void; src: (pic: string) => string; printed: Record<string, string> }) {
  const [open, setOpen] = useState(false);
  const { items } = part;
  const rows = (list: StreamItem[]) => list.map((it) => <Row key={it.id} it={it} live={live} now={live ? now : 0} nodes={nodesOf(it)} {...row} />);
  if (live) {
    const from = open ? 0 : Math.max(0, items.length - LIVE_ROWS);
    return (
      <div className="bd-ag-steps live">
        {from > 0 && (
          <button className="bd-ag-sum" onClick={() => setOpen(true)}>
            {from} before
          </button>
        )}
        {rows(items.slice(from))}
      </div>
    );
  }
  const calls = items.filter((i) => i.kind === "tool");
  if (calls.length === 1) return <div className="bd-ag-steps">{rows(calls)}</div>;
  const end = Math.max(...items.map((i) => Date.parse(i.at) + (i.ms ?? 0)));
  const files = new Set(items.filter((i) => i.add !== undefined || i.del !== undefined).map((i) => i.file)).size;
  const bad = calls.filter((i) => i.state === "error").length;
  const words = [calls.length ? plural(calls.length, "step", "steps") : "Thought", files ? `${plural(files, "file", "files")} changed` : "", bad ? `${bad} failed` : "", spell(calls.length ? end - Date.parse(items[0].at) : items.reduce((n, i) => n + (i.ms ?? 0), 0))].filter(Boolean);
  const touched = [...new Map(items.flatMap(nodesOf).map((n) => [n.id, n])).values()].slice(0, 6);
  const pics = items.flatMap((i) => i.pics ?? []).slice(-4);
  const subs = items.filter((i) => i.sub);
  return (
    <div className="bd-ag-steps">
      <button className={`bd-ag-sum${open ? " open" : ""}`} aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {words.join(" · ")}
        <ChevronRight size={12} />
      </button>
      {open ? (
        rows(items)
      ) : (
        <>
          <Chips nodes={touched} onNode={row.onNode}>
            {subs.length > 0 &&
              subs.map((i) => (
                <Chip key={i.id} title="Open the subagent's own work" onClick={() => row.onSub(i.sub!, i.text ?? "Subagent")}>
                  {i.text}
                </Chip>
              ))}
          </Chips>
          {pics.length > 0 && <Pics pics={pics} src={row.src} />}
        </>
      )}
    </div>
  );
});

/** 41 200 → «41k». */
const tokens = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
/** «claude-opus-5-6» → «Opus 5.6». */
const modelName = (m?: string) => m?.replace(/^claude-/, "").replace(/-\d{8}$/, "").replace(/^([a-z])/, (c) => c.toUpperCase()).replace(/-(\d+)-(\d+)$/, " $1.$2").replace(/-/g, " ");
const ENDED_FIRST = 4;

/** Who works: the session and its subagents, what each does now, its tokens and its time. A press shows its stream. */
function Team({ team, now, shown, onPick }: { team: AgentRow[]; now: number; shown?: string; onPick: (a: AgentRow) => void }) {
  const [all, setAll] = useState(false);
  const works = team.filter((a, i) => i === 0 || a.state === "busy");
  const ended = team.filter((a, i) => i > 0 && a.state !== "busy");
  const row = (a: AgentRow) => {
    const ms = a.from ? (a.to ? Date.parse(a.to) : now) - Date.parse(a.from) : 0;
    return (
      <button
        key={a.sub ?? "main"}
        className={`bd-ag-agent${a.sub === shown ? " on" : ""}`}
        aria-pressed={a.sub === shown}
        title={[modelName(a.model), `it wrote ${tokens(a.wrote)} tokens`, a.context ? `${tokens(a.context)} in its context` : ""].filter(Boolean).join(" · ")}
        onClick={() => onPick(a)}
      >
        <span className="bd-ag-amark" aria-hidden>
          {a.state === "busy" ? <span className="bd-spin" /> : a.failed ? <i title="It stopped before its end">×</i> : a.sub ? <Checkmark size={12} variant="outline" /> : <span className={`bd-ag-dot ${a.state}`} />}
        </span>
        <span className="bd-ag-aname">{a.name}</span>
        <span className="bd-ag-anum">{tokens(a.wrote)}</span>
        <span className="bd-ag-atime">{a.sub || a.state === "busy" ? spell(ms) : ""}</span>
        {a.now && <span className="bd-ag-anow">{a.now}</span>}
      </button>
    );
  };
  return (
    <div className="bd-ag-team" role="region" aria-label="Agents">
      {works.map(row)}
      {ended.length > 0 && (
        <>
          <div className="bd-ag-tsec">Ended · {ended.length}</div>
          {(all ? ended : ended.slice(0, ENDED_FIRST)).map(row)}
          {ended.length > ENDED_FIRST && (
            <button className="bd-ag-sum" aria-expanded={all} onClick={() => setAll((x) => !x)}>
              {all ? "Show less" : `Show all ${ended.length}`}
            </button>
          )}
        </>
      )}
    </div>
  );
}

/** The sidebar's left edge: drag for its width, a double press for the first one. */
function Edge() {
  const grab = (e: React.PointerEvent<HTMLSpanElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    let w = sideWidth();
    const move = (ev: PointerEvent) => setSide((w = clampSide(window.innerWidth - ev.clientX)));
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      keepSideWidth(w);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };
  return <span className="bd-ag-edge" title="Drag for the width" onPointerDown={grab} onDoubleClick={() => (keepSideWidth(0), setSide(sideWidth()))} />;
}

const STATE: Record<SessionInfo["state"], string> = { busy: "Works", waiting: "Waits for you", idle: "Rests", ended: "Ended" };

const SENT = { draft: "not sent yet", sending: "sending", sent: "sent" };

export type AgentActionGate = {
  kind: "trust" | "login" | "install";
  provider: AgentProviderId;
  commentIds?: string[];
  error?: string;
};

const sessionProvider = (sid?: string | null): AgentProviderId | null => {
  if (!sid) return null;
  if (sid.startsWith("managed:claude:") || sid.startsWith("claude:")) return "claude";
  if (sid.startsWith("managed:codex:") || sid.startsWith("codex:")) return "codex";
  if (sid.startsWith("managed:antigravity:") || sid.startsWith("antigravity:")) return "antigravity";
  return null;
};

const isTaskSession = (s?: SessionInfo | null): boolean =>
  Boolean(s && (s.role === "task" || /^managed:[^:]+:task_/.test(s.id)));

const formatCompactEffort = (e?: string): string => {
  if (!e) return "";
  switch (e.toLowerCase()) {
    case "none": return "Off";
    case "low": return "Low";
    case "medium": return "Med";
    case "high": return "High";
    case "xhigh": return "XHigh";
    case "max": return "Max";
    case "ultra": return "Ultra";
    case "persistent": return "Persistent";
    default: return e[0].toUpperCase() + e.slice(1);
  }
};

export function AgentPanel({ nodes, comments, pending, page, commentNode, onNode, onClose, sheet, field, providers, selectedProvider, onSelectProvider, focusSession, watchLabel, trusted, permissionMode, approvals, actionGate, folder, connections, onTrust, onLogin, onCancelLogin, onSubmitLoginCode, onInstall, onApprove, onStop, onDismissGate, onActiveTaskSession, onNewTaskSession, onCloseSession }: {
  nodes: { id: string; title?: string; src?: string }[];
  /** The board's comments and the tasks this tab just sent: the person's words stand in the feed at once (ui/agentFeed.ts). */
  comments: Comment[];
  pending: Parameters<typeof sentTasks>[1];
  page: string;
  /** The node a comment is on. */
  commentNode: (id: string) => string | undefined;
  onNode: (id: string) => void;
  onClose?: () => void;
  /** Narrow / mobile / iOS viewport: renders as a full-screen bottom sheet over the canvas. */
  sheet?: boolean;
  /** The task field: it stands in the panel's foot while the panel is open. */
  field: ReactNode;
  providers?: AgentProviderStatus[];
  selectedProvider?: AgentProviderId | "external";
  onSelectProvider?: (p: AgentProviderId | "external") => void;
  /** Immediately focus a newly dispatched branch session tab (e.g. Claude → Codex handoff). */
  focusSession?: { id: string; seq: number } | null;
  watchLabel?: string;
  trusted?: boolean;
  permissionMode?: AgentPermissionMode;
  approvals?: AgentPendingApproval[];
  actionGate?: AgentActionGate | null;
  folder?: string;
  connections?: AgentConnectionsController;
  onTrust?: (mode: AgentPermissionMode) => void;
  onLogin?: (provider: AgentProviderId) => void;
  onCancelLogin?: (provider: AgentProviderId) => void;
  onSubmitLoginCode?: (provider: AgentProviderId, code: string) => void;
  onInstall?: (provider: AgentProviderId) => void;
  onApprove?: (approvalId: string, decision: "allow" | "allow_session" | "deny") => void;
  onStop?: (sessionId: string) => void;
  onDismissGate?: () => void;
  /** Notifies App when the user is viewing an isolated `+` task tab (vs null for the Board tab). */
  onActiveTaskSession?: (session: { id: string; provider: AgentProviderId; title: string; stopped?: Stopped } | null) => void;
  /** Creates a brand-new isolated task session from the `+` button in the tab bar. */
  onNewTaskSession?: (provider: AgentProviderId) => void;
  /** Permanently closes a managed session when the user closes its tab. */
  onCloseSession?: (sessionId: string) => void;
}) {
  const [sessions, setSessions] = useState<SessionInfo[] | null>(null);
  const [shown, setShown] = useState<Shown | null>(null);
  const [manualPick, setManualPick] = useState(false);
  const [closedTabs, setClosedTabs] = useState<Record<string, string>>({});
  const [confirmClose, setConfirmClose] = useState<{ id: string; label: string; managed: boolean; pinned?: boolean } | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const addBtnRef = useRef<HTMLButtonElement>(null);
  const addPopRef = useRef<HTMLDivElement>(null);
  const [streamKick, setStreamKick] = useState(0);
  const [loginCode, setLoginCode] = useState("");
  const [visit] = useState(Date.now);
  const [sub, setSub] = useState<{ id: string; name: string } | null>(null);
  const [items, setItems] = useState<StreamItem[]>([]);
  const [state, setState] = useState<{ state: SessionInfo["state"]; waitingFor?: string; stopped?: Stopped } | null>(null);
  const [now, setNow] = useState(Date.now());
  const [printed, setPrinted] = useState<Record<string, string>>({});
  const [team, setTeam] = useState<AgentRow[]>([]);
  const [list, setList] = useState(false);
  const id = shown?.id ?? null;
  const session = sessions?.find((s) => s.id === id);
  const world = useContext(LinkContext);

  const sessionsSig = useRef("");
  const fetchSessions = useCallback(() => {
    if (document.hidden) return;
    void fetch("/api/agents/sessions")
      .then((r) => r.json())
      .then((j: { sessions?: SessionInfo[] }) => {
        const next = j.sessions ?? [];
        const sig = JSON.stringify(next);
        if (sig === sessionsSig.current) return;
        sessionsSig.current = sig;
        setSessions(next);
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    fetchSessions();
    const t = setInterval(fetchSessions, 5000);
    return () => clearInterval(t);
  }, [fetchSessions]);

  // The agents and their tokens: each 2.5 s while the list is open, else each 6 s for the line under the head.
  const teamSig = useRef("");
  useEffect(() => {
    if (!id) return;
    let on = true;
    teamSig.current = "";
    const ask = () =>
      !document.hidden &&
      void fetch(`/api/agents/team?id=${encodeURIComponent(id)}`)
        .then((r) => r.json())
        .then((j: { team?: AgentRow[] }) => {
          if (!on || !j.team) return;
          const sig = JSON.stringify(j.team);
          if (sig === teamSig.current) return;
          teamSig.current = sig;
          setTeam(j.team);
        })
        .catch(() => undefined);
    ask();
    const t = setInterval(ask, list ? 2500 : 6000);
    return () => ((on = false), clearInterval(t));
  }, [id, list]);

  const query = id ? `id=${encodeURIComponent(id)}${sub ? `&sub=${sub.id}` : ""}` : "";
  const streamKickRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!query) {
      streamKickRef.current = null;
      return;
    }
    let on = true;
    let rev = 0;
    let lastNowAt = 0;
    let lastState: SessionInfo["state"] | undefined;
    let timer: ReturnType<typeof setTimeout>;
    setItems([]);
    setLow(true);
    const ask = async () => {
      let delay = IDLE_POLL_MS;
      if (!document.hidden) {
        try {
          const r = await fetch(`/api/agents/stream?${query}&since=${rev}`);
          const j = (await r.json()) as StreamRead & { ok: boolean };
          if (!on) return;
          if (j.ok) {
            rev = j.rev;
            lastState = j.state;
            if (j.state === "busy") delay = POLL_MS;
            setState((s) => (s?.state === j.state && s.waitingFor === j.waitingFor && s.stopped?.text === j.stopped?.text ? s : { state: j.state, waitingFor: j.waitingFor, stopped: j.stopped }));
            const ts = Date.now();
            if ((j.state === "busy" && ts - lastNowAt >= 1000) || j.items.length > 0 || j.reset) {
              lastNowAt = ts;
              setNow(ts);
            }
            setPrinted((p) => (JSON.stringify(p) === JSON.stringify(j.live ?? {}) ? p : (j.live ?? {})));
            if (j.reset) setItems(j.items);
            else if (j.items.length)
              setItems((cur) => {
                const at = new Map(cur.map((x, i) => [x.id, i]));
                const next = [...cur];
                for (const it of j.items) at.has(it.id) ? (next[at.get(it.id)!] = it) : next.push(it);
                return next.slice(-KEEP);
              });
          }
        } catch {
          /* the server starts again: the next try reads on */
          if (lastState === "busy") delay = POLL_MS;
        }
      }
      if (on) timer = setTimeout(ask, delay);
    };
    streamKickRef.current = () => {
      clearTimeout(timer);
      void ask();
    };
    void ask();
    return () => {
      on = false;
      clearTimeout(timer);
      streamKickRef.current = null;
    };
  }, [query]);
  useEffect(() => {
    if (streamKick > 0) streamKickRef.current?.();
  }, [streamKick]);
  useEffect(() => {
    if (!addOpen) return;
    const down = (e: Event) => {
      const target = e.target as globalThis.Node | null;
      if (!target) return;
      if (addPopRef.current?.contains(target) || addBtnRef.current?.contains(target)) return;
      setAddOpen(false);
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && setAddOpen(false);
    const blur = () => setAddOpen(false);
    document.addEventListener("pointerdown", down, true);
    document.addEventListener("keydown", key, true);
    window.addEventListener("blur", blur);
    return () => {
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("keydown", key, true);
      window.removeEventListener("blur", blur);
    };
  }, [addOpen]);

  // Pre-index board nodes once per board change so resolving hundreds of stream items is O(1) instead of O(items × nodes).
  const nodeIndex = useMemo(() => {
    const byId = new Map<string, Node>();
    const bySrc = new Map<string, string[]>();
    const byBase = new Map<string, string[]>();
    const entries: { id: string; norm: string; suffix: string }[] = [];
    for (const n of nodes) {
      byId.set(n.id, { id: n.id, title: n.title?.split("\n")[0].trim() || n.src?.split("/").pop() || "A node" });
      if (!n.src) continue;
      const src = normPath(n.src);
      if (!src) continue;
      const exact = bySrc.get(src);
      if (exact) exact.push(n.id);
      else bySrc.set(src, [n.id]);
      const base = src.split("/").pop() ?? "";
      if (base) {
        const b = byBase.get(base);
        if (b) b.push(n.id);
        else byBase.set(base, [n.id]);
      }
      entries.push({ id: n.id, norm: src, suffix: `/${src}` });
    }
    const fileCache = new Map<string, string[]>();
    const matchFile = (rawFile: string): string[] => {
      const hit = fileCache.get(rawFile);
      if (hit) return hit;
      const f = normPath(rawFile);
      if (!f) return [];
      const out: string[] = [];
      const exact = bySrc.get(f);
      if (exact) out.push(...exact);
      if (out.length < 3) {
        for (const e of entries) {
          if (e.norm !== f && (f.endsWith(e.suffix) || e.norm.endsWith(`/${f}`))) {
            out.push(e.id);
            if (out.length >= 3) break;
          }
        }
      }
      if (!out.length && !f.includes("/")) {
        const hits = byBase.get(f);
        if (hits && hits.length === 1) out.push(hits[0]);
      }
      const res = out.slice(0, 3);
      fileCache.set(rawFile, res);
      return res;
    };
    return { byId, matchFile };
  }, [nodes]);

  const nodesOf = useCallback(
    (it: StreamItem): Node[] => {
      const ids = (it.ids ?? []).map((x) => (x.startsWith("n_") ? x : commentNode(x)));
      if (it.file) ids.push(...nodeIndex.matchFile(it.file));
      if (!ids.length) return [];
      const seen = new Set<string>();
      const out: Node[] = [];
      for (const x of ids) {
        if (!x || seen.has(x)) continue;
        seen.add(x);
        const n = nodeIndex.byId.get(x);
        if (n) out.push(n);
      }
      return out;
    },
    [nodeIndex, commentNode],
  );

  // The newest words stay in view, until the person scrolls up.
  const body = useRef<HTMLDivElement>(null);
  const [low, setLow] = useState(true);
  const lowRef = useRef(low);
  lowRef.current = low;
  const down = useCallback(() => {
    if (lowRef.current && body.current) body.current.scrollTop = body.current.scrollHeight;
  }, []);
  useLayoutEffect(down, [items, state, low, down]);
  const words = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!words.current || !body.current) return;
    const ro = new ResizeObserver(down);
    ro.observe(words.current);
    ro.observe(body.current);
    return () => ro.disconnect();
  }, [down]);

  const show = useCallback((s: Shown | null) => {
    setShown(s);
    setSub(null);
    setLow(true);
    setTeam([]);
    try {
      if (s?.id) localStorage.setItem("freym.activeAgentTab", s.id);
      else localStorage.removeItem("freym.activeAgentTab");
    } catch {
      /* ignore storage errors */
    }
  }, []);

  // When the user switches the agent provider in the bottom picker, switch the panel header/stream
  // to that provider's latest session (or its clean new branch tab) without snapping back to watch.
  const lastFocusSeq = useRef(0);
  const pendingFocusId = useRef<string | null>(null);
  const prevProvider = useRef(selectedProvider);
  useEffect(() => {
    if (prevProvider.current === selectedProvider) return;
    prevProvider.current = selectedProvider;
    if (focusSession && focusSession.seq !== lastFocusSeq.current) return;
    pendingFocusId.current = null;
    setManualPick(true);
    if (!sessions || !selectedProvider) return;
    const visible = sessions.filter((s) => {
      const closedAt = closedTabs[s.id];
      return !(closedAt && Date.parse(s.at) <= Date.parse(closedAt) && s.id !== pendingFocusId.current);
    });
    if (selectedProvider === "external") {
      const ext = visible.filter((s) => !s.id.startsWith("managed:"));
      show(ext.length ? nextShown(null, ext) : nextShown(null, visible));
      return;
    }
    const match = visible.filter((s) => !isTaskSession(s) && sessionProvider(s.id) === selectedProvider);
    show(match.length ? { id: nextShown(null, match)!.id, over: visible.map((x) => x.id), live: true } : null);
    if (!match.length) {
      setItems([]);
      setState(null);
    }
  }, [selectedProvider, focusSession, sessions, show, closedTabs]);

  // Immediately focus the newly dispatched branch or `+` task tab and hold focus while `/api/agents/sessions` catches up.
  useEffect(() => {
    if (!focusSession || focusSession.seq === lastFocusSeq.current) return;
    lastFocusSeq.current = focusSession.seq;
    pendingFocusId.current = focusSession.id;
    setClosedTabs((prev) => {
      if (!(focusSession.id in prev)) return prev;
      const next = { ...prev };
      delete next[focusSession.id];
      return next;
    });
    setManualPick(true);
    if (shown?.id === focusSession.id) {
      setStreamKick((n) => n + 1);
    } else {
      show({ id: focusSession.id, over: sessions?.map((x) => x.id) ?? [], live: true });
    }
    fetchSessions();
  }, [focusSession, sessions, show, fetchSessions, shown?.id]);

  // Notify App whether the currently visible tab is an isolated `+` task session or the Board lane.
  const activeTaskInfo = useMemo(() => {
    const activeSid = session?.id ?? (pendingFocusId.current && pendingFocusId.current === id ? pendingFocusId.current : null);
    if (!activeSid) return null;
    const isTask = session ? isTaskSession(session) : /^managed:[^:]+:task_/.test(activeSid);
    if (!isTask) return null;
    const prov = sessionProvider(activeSid);
    if (!prov) return null;
    const stopped = state ? state.stopped : session?.stopped;
    return { id: activeSid, provider: prov, title: session?.title || "Task", ...(stopped ? { stopped } : {}) };
  }, [session, id, state]);
  const lastReportedTask = useRef<string>("");
  useEffect(() => {
    if (!onActiveTaskSession) return;
    const sig = activeTaskInfo ? `${activeTaskInfo.id}:${activeTaskInfo.provider}:${activeTaskInfo.title}:${activeTaskInfo.stopped?.text ?? ""}` : "";
    if (sig === lastReportedTask.current) return;
    lastReportedTask.current = sig;
    onActiveTaskSession(activeTaskInfo);
  }, [activeTaskInfo, onActiveTaskSession]);

  const reads = !low || Boolean(sub && session && session.state !== "ended");
  const restoredSavedTab = useRef(false);
  useEffect(() => {
    if (!sessions || reads) return;
    if (pendingFocusId.current) {
      if (sessions.some((s) => s.id === pendingFocusId.current)) {
        pendingFocusId.current = null;
      } else {
        return; // wait for the newly dispatched session to appear in `/api/agents/sessions`
      }
    }
    const visible = sessions.filter((s) => {
      const closedAt = closedTabs[s.id];
      return !(closedAt && Date.parse(s.at) <= Date.parse(closedAt) && s.id !== pendingFocusId.current);
    });
    if (!restoredSavedTab.current && !manualPick && shown === null) {
      restoredSavedTab.current = true;
      let savedId: string | null = null;
      try {
        savedId = localStorage.getItem("freym.activeAgentTab");
      } catch {
        savedId = null;
      }
      if (savedId) {
        const hit = visible.find((s) => s.id === savedId);
        if (hit) {
          setManualPick(true);
          show({ id: hit.id, over: visible.map((x) => x.id), live: hit.state !== "ended" });
          return;
        }
      }
    }
    if (manualPick) {
      if (shown === null && selectedProvider && selectedProvider !== "external") {
        // User is on the Board tab before its session has started (or after clearing it):
        // attach as soon as a fresh Board session appears.
        const match = visible.filter((s) => !isTaskSession(s) && sessionProvider(s.id) === selectedProvider);
        if (match.length) show({ id: nextShown(null, match)!.id, over: visible.map((x) => x.id), live: true });
        return;
      }
      if (shown && visible.some((s) => s.id === shown.id)) return;
      if (shown === null) return;
    }
    if (selectedProvider && selectedProvider !== "external") {
      const match = visible.filter((s) => !isTaskSession(s) && sessionProvider(s.id) === selectedProvider);
      if (!match.length) return;
      const next = nextShown(shown && match.some((s) => s.id === shown.id) ? shown : null, match);
      if (next && next.id !== shown?.id) show(next);
      return;
    }
    const next = nextShown(shown, visible);
    if (next && next.id !== shown?.id) show(next);
  }, [sessions, shown, reads, show, selectedProvider, manualPick, closedTabs]);

  const activeIsTask = Boolean(activeTaskInfo);
  const newChat = activeIsTask && items.length === 0; // a question in place of the feed and of «No agent works · 0 tokens»
  const viewSessionId = id ?? (selectedProvider && selectedProvider !== "external" ? `managed:${selectedProvider}:new` : "");
  const sent = useMemo(() => sentTasks(comments, pending, page), [comments, pending, page]);
  const feed = useMemo(
    () => (sub || activeIsTask ? { items, foot: [] } : feedOf(items, sent, { id: viewSessionId, ended: session?.state === "ended", visit })),
    [items, sent, sub, activeIsTask, viewSessionId, session?.state, visit],
  );
  // What was just sent is what the person looks at (Board lane only — never yank away from an isolated task tab).
  const newest = pending[pending.length - 1]?.key;
  useEffect(() => {
    if (newest && !activeIsTask) setSub(null), setLow(true);
  }, [newest, activeIsTask]);
  useLayoutEffect(down, [feed.foot, down]);
  /** A comment in the person's own words, whole: the watch prints one line with the place of its pin. */
  const wordsOf = useMemo(() => new Map(comments.map((c) => [c.id, c])), [comments]);
  const parts = useMemo(() => partsOf(feed.items), [feed.items]);
  const works = state?.state === "busy";
  const src = useCallback((pic: string) => `/api/agents/picture?${query}&pic=${pic}`, [query]);
  const openSub = useCallback((x: string, name: string) => (setSub({ id: x, name }), setLow(true)), []);
  const lastAt = items[items.length - 1]?.at;
  const quiet = lastAt ? now - Date.parse(lastAt) : 0;
  const choose = (s: SessionInfo) => {
    setManualPick(true);
    show({ id: s.id, over: sessions?.map((x) => x.id) ?? [], live: s.state !== "ended" });
    // Switching to an isolated `+` task tab must NEVER alter the Board lane's default provider.
    if (onSelectProvider && !isTaskSession(s)) {
      const sp = sessionProvider(s.id);
      const target: AgentProviderId | "external" = !s.id.startsWith("managed:") && s.watch ? "external" : (sp ?? "external");
      prevProvider.current = target;
      onSelectProvider(target);
    }
  };
  const selectedLabel =
    selectedProvider === "external"
      ? (watchLabel ? `${watchLabel} · watch` : "Terminal watch")
      : (providers?.find((p) => p.id === selectedProvider)?.label ?? "Claude Code");

  // Build tab list in a strictly stable order — switching tabs never jumps the active tab to position #1:
  //   - Each live session keeps its own stable session-ID key (`s.id`) in `tabOrderRef`.
  //   - The initial Board anchor stays labeled "Board" (pinned, non-closable) while secondary board branches,
  //     external `freym watch` sessions, and `+` task tabs keep their exact slots when clicked.
  const tabOrderRef = useRef<string[]>([]);
  const boardAnchorRef = useRef<string | null>(null);
  const tabs = useMemo(() => {
    type TabEntry = {
      key: string;
      label: string;
      title: string;
      state: SessionInfo["state"] | "new";
      pinned?: boolean;
      task?: boolean;
      prov?: AgentProviderId | null;
      session?: SessionInfo;
    };
    const list = (sessions ?? []).filter((s) => {
      const closedAt = closedTabs[s.id];
      return !(closedAt && Date.parse(s.at) <= Date.parse(closedAt) && s.id !== pendingFocusId.current);
    });
    const managedMode = Boolean(providers && providers.length > 0 && selectedProvider);
    if (!managedMode) {
      // Legacy / external-only mode (e.g. external `freym watch` without managed providers).
      const out: TabEntry[] = [];
      for (const s of list.slice(0, 5)) {
        const sp = sessionProvider(s.id);
        const label = !s.id.startsWith("managed:") && s.watch
          ? (watchLabel ? watchLabel.split(" · ")[0] + " · watch" : "Watch")
          : (s.title || (sp ? (sp === "claude" ? "Claude Code" : sp === "codex" ? "Codex" : "Antigravity") : "Claude Code"));
        out.push({ key: s.id, label, title: s.title ?? label, state: s.state, prov: sp, session: s });
      }
      const stable = stabilizeTabOrder(tabOrderRef.current, out);
      tabOrderRef.current = stable.order;
      return stable.tabs;
    }

    const boardSessions = list.filter((s) => s.id.startsWith("managed:") && !isTaskSession(s));
    const watchSessions = list.filter((s) => !s.id.startsWith("managed:") && s.watch);
    const taskSessions = list
      .filter((s) => isTaskSession(s))
      .sort((a, b) => Date.parse(a.createdAt ?? a.at) - Date.parse(b.createdAt ?? b.at));
    const prevOrderSet = new Set(tabOrderRef.current);

    // Selected provider's Board session (if it exists yet).
    const primaryBoardSession =
      selectedProvider === "external"
        ? watchSessions[0]
        : (boardSessions.find((s) => sessionProvider(s.id) === selectedProvider) ?? undefined);
    const primaryProv: AgentProviderId | null =
      selectedProvider && selectedProvider !== "external"
        ? selectedProvider
        : (primaryBoardSession ? sessionProvider(primaryBoardSession.id) : null);

    // Keep the first Board anchor stable across tab clicks so labels & slots never flip-flop.
    const existingAnchor =
      boardAnchorRef.current &&
      (boardSessions.some((s) => s.id === boardAnchorRef.current) || watchSessions.some((s) => s.id === boardAnchorRef.current))
        ? boardAnchorRef.current
        : null;
    const anchorId = existingAnchor ?? primaryBoardSession?.id ?? boardSessions[0]?.id ?? watchSessions[0]?.id ?? null;
    boardAnchorRef.current = anchorId;

    const allTabs: TabEntry[] = [];
    const seen = new Set<string>();
    const pushSession = (s: SessionInfo, entry: TabEntry) => {
      if (seen.has(s.id)) return;
      seen.add(s.id);
      allTabs.push(entry);
    };

    const providerShort = (sp: AgentProviderId | null) => {
      if (!sp) return "Agent";
      const lbl = providers?.find((p) => p.id === sp)?.label ?? sp;
      return lbl === "Claude Code" ? "Claude" : lbl;
    };

    // 1. Anchor Board session first (on initial load it lands at index 0; afterwards `stabilizeTabOrder` preserves its slot).
    if (anchorId) {
      const anchorBoard = boardSessions.find((s) => s.id === anchorId);
      const anchorWatch = !anchorBoard ? watchSessions.find((s) => s.id === anchorId) : undefined;
      if (anchorBoard) {
        const sp = sessionProvider(anchorBoard.id);
        const pLbl = sp ? (providers?.find((p) => p.id === sp)?.label ?? sp) : selectedLabel;
        pushSession(anchorBoard, {
          key: anchorBoard.id,
          label: "Board",
          title: `Board comments · ${pLbl}`,
          state: anchorBoard.state,
          pinned: true,
          prov: sp,
          session: anchorBoard,
        });
      } else if (anchorWatch) {
        const sp = sessionProvider(anchorWatch.id);
        pushSession(anchorWatch, {
          key: anchorWatch.id,
          label: "Watch",
          title: watchLabel ? `${watchLabel} · watch` : "Terminal watch",
          state: anchorWatch.state,
          pinned: true,
          prov: sp,
          session: anchorWatch,
        });
      }
    }

    // 2. If the selected provider has no live Board session yet, include its placeholder tab (`new:<provider>`),
    //    which `stabilizeTabOrder` upgrades in place when its real `managed:<provider>:*` session starts.
    if (!primaryBoardSession) {
      const placeholderKey = selectedProvider && selectedProvider !== "external" ? `new:${selectedProvider}` : "new:board";
      const hasAnyBoard = allTabs.length > 0;
      allTabs.push({
        key: placeholderKey,
        label: hasAnyBoard && primaryProv ? `Board · ${providerShort(primaryProv)}` : "Board",
        title: `Board comments · ${selectedLabel}`,
        state: "new",
        pinned: !hasAnyBoard,
        prov: primaryProv,
      });
    }

    // 3. Other board provider branches (never drop a tab already in the bar just because another tab was clicked).
    for (const s of boardSessions) {
      if (seen.has(s.id)) continue;
      if (s.state === "ended" && s.id !== id && s.id !== primaryBoardSession?.id && !prevOrderSet.has(s.id)) continue;
      const sp = sessionProvider(s.id);
      const pName = sp ? (providers?.find((p) => p.id === sp)?.label ?? sp) : "Agent";
      pushSession(s, {
        key: s.id,
        label: `Board · ${providerShort(sp)}`,
        title: `Board comments · ${pName}`,
        state: s.state,
        prov: sp,
        session: s,
      });
    }

    // 4. External `freym watch` sessions.
    for (const s of watchSessions) {
      if (seen.has(s.id)) continue;
      const sp = sessionProvider(s.id);
      pushSession(s, {
        key: s.id,
        label: "Watch",
        title: watchLabel ? `${watchLabel} · watch` : "Terminal watch",
        state: s.state,
        prov: sp,
        session: s,
      });
    }

    // 5. User `+` task tabs.
    for (const s of taskSessions) {
      if (seen.has(s.id)) continue;
      const sp = sessionProvider(s.id);
      const fallbackName = sp ? (providers?.find((p) => p.id === sp)?.label ?? sp) : "Task";
      const label = s.title || fallbackName;
      pushSession(s, {
        key: s.id,
        label,
        title: `${label} (${fallbackName})`,
        state: s.state,
        task: true,
        prov: sp,
        session: s,
      });
    }

    const stable = stabilizeTabOrder(tabOrderRef.current, allTabs);
    tabOrderRef.current = stable.order;
    return stable.tabs;
  }, [sessions, id, selectedProvider, selectedLabel, providers, watchLabel, closedTabs]);

  // More tabs than room: the row scrolls, and the open tab is always in view.
  const tabRow = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const row = tabRow.current;
    const on = row?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!row || !on) return;
    const end = on.offsetLeft + on.offsetWidth;
    if (on.offsetLeft < row.scrollLeft) row.scrollLeft = on.offsetLeft;
    else if (end > row.scrollLeft + row.clientWidth) row.scrollLeft = end - row.clientWidth;
  }, [id, sub, tabs.length]);

  const dismissTab = (tabId: string, closeOnServer = false, stayEmpty = false) => {
    const target = sessions?.find((s) => s.id === tabId);
    setClosedTabs((prev) => ({ ...prev, [tabId]: target?.at ?? new Date().toISOString() }));
    setConfirmClose((cur) => (cur?.id === tabId ? null : cur));
    if (closeOnServer && onCloseSession && tabId.startsWith("managed:")) {
      onCloseSession(tabId);
    }
    if (id === tabId) {
      if (stayEmpty) {
        pendingFocusId.current = null;
        setManualPick(true);
        show(null);
        setItems([]);
        setState(null);
        return;
      }
      const boardTab = tabs.find((t) => t.pinned && t.session?.id !== tabId);
      if (boardTab?.session) choose(boardTab.session);
      else if (boardTab) {
        pendingFocusId.current = null;
        setManualPick(true);
        show(null);
        setItems([]);
        setState(null);
      } else {
        const fallback = tabs.find((t) => t.session && t.session.id !== tabId)?.session;
        if (fallback) choose(fallback);
        else {
          pendingFocusId.current = null;
          setManualPick(true);
          show(null);
          setItems([]);
          setState(null);
        }
      }
    }
  };
  const requestCloseTab = (tab: (typeof tabs)[number], liveState: SessionInfo["state"] | "new") => {
    if (!tab.session) {
      if (tab.pinned) return;
      const fallback = tabs.find((t) => t.session)?.session;
      if (fallback) choose(fallback);
      return;
    }
    if (liveState === "busy") {
      setConfirmClose({ id: tab.session.id, label: tab.label, managed: tab.session.id.startsWith("managed:"), pinned: tab.pinned });
      return;
    }
    const isManaged = tab.session.id.startsWith("managed:");
    dismissTab(tab.session.id, Boolean(tab.task || tab.pinned || (isManaged && tabs.length <= 1)), Boolean(tab.pinned));
  };
  const stopActive = works && id?.startsWith("managed:") && onStop ? () => onStop(id) : null;

  // In mobile/iOS full-screen Chat sheet, navigating to a node or page closes Chat so the user lands on the board.
  const goBoard = useCallback(
    (to: { node?: string; page?: string }) => {
      if (!world) return;
      if (sheet) {
        onClose?.();
        requestAnimationFrame(() => world.go(to));
      } else {
        world.go(to);
      }
    },
    [world, sheet, onClose],
  );
  const goNode = useCallback(
    (nodeId: string) => {
      if (sheet) {
        onClose?.();
        requestAnimationFrame(() => onNode(nodeId));
      } else {
        onNode(nodeId);
      }
    },
    [sheet, onClose, onNode],
  );
  const panelWorld = useMemo(() => (world ? { ...world, go: goBoard } : null), [world, goBoard]);
  const transcriptNodes = useMemo(
    () =>
      parts.map((p, i) => {
        if (p.t === "steps") {
          const isLive = works && i === parts.length - 1;
          return <StepsPart key={p.key} part={p} live={isLive} now={isLive ? now : 0} nodesOf={nodesOf} onNode={goNode} onSub={openSub} src={src} printed={printed} />;
        }
        const it = p.item;
        if (it.ask)
          return (
            <div key={p.key} className={`bd-ag-ask${it.state === "run" ? " open" : ""}`}>
              {it.ask.map((a) => (
                <div key={a.q}>
                  <p>{a.q}</p>
                  {it.state === "run" && a.options.length > 0 && <ul>{a.options.map((o) => <li key={o}>{o}</li>)}</ul>}
                </div>
              ))}
              <small>{it.state === "run" ? "It waits for your answer in the terminal" : it.out ? it.out.replace(/\s+/g, " ").slice(0, 240) : "Answered"}</small>
            </div>
          );
        if (it.kind === "you") {
          const own = it.board ? wordsOf.get(it.ids?.[0] ?? "") : undefined;
          const text = own?.text ?? it.text;
          return (
            <div key={p.key} className={`bd-ag-you${sub ? " task" : ""}`}>
              <small>
                {sub ? "The task from the main agent" : it.board ? "You on the board" : "You"} · {when(it.at)}
              </small>
              {text && <p>{text}</p>}
              {own && taskPics(own)}
              {it.pics && <Pics pics={it.pics} src={src} />}
              <Chips nodes={nodesOf(it)} onNode={goNode} />
            </div>
          );
        }
        if (it.kind === "note") {
          const [head, ...rest] = (it.text ?? "").split("\n");
          return (
            <div key={p.key} className="bd-ag-note">
              <p>{rest.length ? rest.join("\n") : head}</p>
              <Chips nodes={nodesOf(it)} onNode={goNode} />
            </div>
          );
        }
        return (
          <div key={p.key} className="bd-ag-say">
            <Markdown text={it.text ?? ""} />
          </div>
        );
      }),
    // Only re-build transcript elements when transcript data or live tick actually changes — never on composer keystrokes or unrelated Canvas renders.
    [parts, works, works ? now : 0, nodesOf, goNode, openSub, src, printed, wordsOf, sub],
  );

  const nothing = Boolean(sessions && !session && !activeIsTask && !feed.foot.length && !actionGate);
  // 02D: with no agent connected the panel opens on the choice of one. Once for each opening, so the way back works.
  const offered = useRef(false);
  useEffect(() => {
    if (offered.current || !nothing || !connections || !providers || !noAgentConnected(providers)) return;
    offered.current = true;
    connections.show(null);
  }, [nothing, connections, providers]);

  const busy = team.filter((a) => a.state === "busy");
  const main = team[0];
  const sum = team.reduce((n, a) => n + a.wrote, 0);
  const turn = main?.state === "busy" && main.from ? spell(now - Date.parse(main.from)) : "";

  return (
    <LinkContext.Provider value={panelWorld}>
    <aside
      className={`bd-ag${sheet ? " sheet" : ""}`}
      aria-label="What the agent does"
      onKeyDown={(e) => e.stopPropagation()}
      // A link of the agent to a node or page of this board shows it on the canvas (and closes the mobile chat sheet).
      onClickCapture={(e) => {
        const a = (e.target as HTMLElement).closest?.("a[href]") as HTMLAnchorElement | null;
        const to = a && !e.metaKey && !e.ctrlKey && !e.shiftKey ? boardTarget(a.href) : null;
        if (!to || !panelWorld) return;
        const hasNode = Boolean(to.node && panelWorld.nodes.some((n) => n.id === to.node));
        const hasPage = Boolean(to.page && panelWorld.pages.some((p) => p.id === to.page));
        if (!hasNode && !hasPage) return;
        e.preventDefault();
        e.stopPropagation();
        panelWorld.go(hasNode ? { node: to.node } : { page: to.page });
      }}
    >
      {!sheet && <Edge />}
      {sheet && <span className="bd-ag-handle" aria-hidden="true" />}
      {connections && connections.screen !== "chat" ? (
        <AgentSetupView controller={connections} folder={folder} onClose={onClose} onSubmitLoginCode={onSubmitLoginCode} />
      ) : (
      <>
      <header className="bd-ag-head">
        {sub ? (
          <button className="bd-ag-title" onClick={() => setSub(null)} title="Back to the main agent">
            <span className="bd-ag-back"><ChevronRight size={14} /></span>
            <span>{sub.name}</span>
          </button>
        ) : (
          <div
            className="bd-ag-tabs"
            role="tablist"
            aria-label="Agent sessions"
            ref={tabRow}
            // The row has no scroll bar: the wheel of a plain mouse moves it too.
            onWheel={(e) => {
              if (!e.deltaX) e.currentTarget.scrollLeft += e.deltaY;
            }}
          >
            {tabs.map((tab) => {
              const active = tab.session ? tab.session.id === id : (!session && !pendingFocusId.current);
              const liveState = active && state ? state.state : tab.state;
              const stopped = active && state ? state.stopped : tab.session?.stopped;
              const canClose = Boolean(tab.session) || (!tab.pinned && tabs.length > 1);
              const tabProv = tab.prov ?? sessionProvider(tab.session?.id);
              const provReady = tabProv ? Boolean(providers?.find((p) => p.id === tabProv && isProviderSignedIn(p))) : true;
              const { mark, words } = agentMark({ state: liveState, stopped, ready: provReady });
              return (
                <Tab
                  key={tab.key}
                  on={active}
                  aria-label={`${tab.label}. ${words}`}
                  className={`${active ? "bd-ag-title" : ""}${tab.pinned ? " pinned" : ""}`.trim()}
                  title={`${tab.title} · ${words}`}
                  onClick={() => {
                    if (tab.session) choose(tab.session);
                    else {
                      pendingFocusId.current = null;
                      setManualPick(true);
                      show(null);
                      setItems([]);
                      setState(null);
                    }
                  }}
                >
                  {tabProv && <AgentBrandIcon id={tabProv} size={tabProv === "codex" ? 16 : 13} />}
                  <span>{tab.label}</span>
                  <i className={mark === "spin" ? "bd-spin" : `bd-ag-dot ${mark}`} aria-hidden="true" />
                  {canClose && (
                    <i
                      className="bd-ag-tab-x"
                      role="button"
                      tabIndex={-1}
                      aria-label={
                        tab.pinned
                          ? (liveState === "busy" ? `Stop ${tab.label} and clear chat` : `Clear ${tab.label} chat`)
                          : (liveState === "busy" ? `Stop and close ${tab.label}` : `Close ${tab.label} tab`)
                      }
                      title={
                        tab.pinned
                          ? (liveState === "busy" ? `Stop ${tab.label} and clear chat` : "Clear chat")
                          : (liveState === "busy" ? `Stop ${tab.label} and close tab` : "Close tab")
                      }
                      onClick={(e) => {
                        e.stopPropagation();
                        requestCloseTab(tab, liveState);
                      }}
                    >
                      <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                        <path d="M2.2 2.2l5.6 5.6M7.8 2.2L2.2 7.8" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
                      </svg>
                    </i>
                  )}
                </Tab>
              );
            })}
          </div>
        )}
        {!sub && onNewTaskSession && providers && providers.some(isProviderSignedIn) && (
          <button
            ref={addBtnRef}
            className={`bd-ag-add${addOpen ? " open" : ""}`}
            aria-label="New task session"
            aria-expanded={addOpen}
            title="New focused task session (isolated from board comments)"
            onClick={() => setAddOpen((o) => !o)}
          >
            <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
              <path d="M7 2.25v9.5M2.25 7h9.5" fill="none" stroke="currentColor" strokeWidth="0.875" strokeLinecap="round" />
            </svg>
          </button>
        )}
        {addOpen && onNewTaskSession && providers && (
          <div ref={addPopRef} className="bd-ag-add-pop bd-panel" role="menu" aria-label="New task session">
            <div className="bd-ag-add-head">
              <b>New task session</b>
              <span>Isolated from board comments</span>
            </div>
            {providers.filter(isProviderSignedIn).map((p) => {
              const modOpt = p.models?.find((m) => m.id === (p.selectedModel || "auto"));
              const modHint = p.selectedModel && p.selectedModel !== "auto" && modOpt ? modOpt.label : undefined;
              const effHint = formatCompactEffort(p.selectedEffort);
              const meta = [modHint, effHint].filter(Boolean).join(" · ");
              return (
                <button
                  key={p.id}
                  role="menuitem"
                  className="bd-prov-pick"
                  onClick={() => {
                    setAddOpen(false);
                    onNewTaskSession(p.id);
                  }}
                >
                  <AgentBrandIcon id={p.id} size={16} />
                  <span className="bd-prov-name">{p.label}</span>
                  {meta && <span className="bd-prov-meta">{meta}</span>}
                </button>
              );
            })}
          </div>
        )}
        {!sub && connections && (
          <button
            type="button"
            className="bd-ag-add ac-manage"
            onClick={() => connections.show(null)}
            title="Agent settings"
            aria-label="Agent settings"
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1" strokeLinecap="round" aria-hidden="true">
              <path d="M1.75 5H8m3.5 0h2.75m-12.5 6H4m3.5 0h6.75" />
              <circle cx="9.75" cy="5" r="1.75" />
              <circle cx="5.75" cy="11" r="1.75" />
            </svg>
          </button>
        )}
        {sheet && onClose && (
          <button className="bd-ag-done" title="Back to canvas" aria-label="Close the agent sheet" onClick={onClose}>
            Done
          </button>
        )}
      </header>
      {confirmClose && (
        <div className="bd-ag-confirm" role="alertdialog" aria-label="Confirm stop agent">
          <span className="bd-ag-confirm-text">
            {confirmClose.pinned
              ? `Stop ${confirmClose.label} and clear this chat?`
              : confirmClose.managed
                ? `Stop ${confirmClose.label} and close this tab?`
                : `Close ${confirmClose.label} tab? (watch stays running in terminal)`}
          </span>
          <div className="bd-ag-confirm-acts">
            <Button
              tone="danger"
              onClick={() => {
                if (confirmClose.managed && onStop) onStop(confirmClose.id);
                dismissTab(confirmClose.id, true, Boolean(confirmClose.pinned));
              }}
            >
              {confirmClose.pinned ? "Stop & clear" : confirmClose.managed ? "Stop & close" : "Close tab"}
            </Button>
            <Button tone="quiet" onClick={() => setConfirmClose(null)}>Cancel</Button>
          </div>
        </div>
      )}
      {main && !(newChat && !list && !busy.length && main.state !== "waiting") && (
        <button className={`bd-ag-who${list ? " open" : ""}`} aria-expanded={list} title="The agents, their tokens and time" onClick={() => setList((x) => !x)}>
          {busy.length ? <span className="bd-spin" aria-hidden /> : <span className={`bd-ag-dot ${main.state}`} />}
          <b>{busy.length ? `${plural(busy.length, "agent works", "agents work")}` : main.state === "waiting" ? "Waits for you" : "No agent works"}</b>
          <span>{turn}</span>
          <span className="all" title="Written by all agents of this session">{tokens(sum)} tokens</span>
          <ChevronRight size={12} />
        </button>
      )}
      {list && <Team team={team} now={now} shown={sub?.id} onPick={(a) => (setSub(a.sub ? { id: a.sub, name: a.name } : null), setLow(true))} />}
      <div
        className="bd-ag-body"
        ref={body}
        onScroll={(e) => {
          const el = e.currentTarget;
          setLow(el.scrollHeight - el.scrollTop - el.clientHeight < 60);
        }}
      >
        <div className="bd-ag-list" ref={words}>
        {newChat && !actionGate && (
          <div className="bd-ag-task-empty">
            <img src={chatArt} alt="" draggable={false} />
            <h2>What would you like to work on?</h2>
            <p>This is a separate chat. Comments on the board stay in the Board tab.</p>
          </div>
        )}
        {nothing && (
          connections?.current && isProviderSignedIn(connections.current) && trusted ? (
            <AgentConnectedEmpty
              provider={connections.current}
              permMode={permissionMode ?? "bypass"}
              onDraft={connections.draft}
              onFirstGone={connections.first === connections.current.id ? connections.firstGone : undefined}
            />
          ) : (
          <p className="bd-ag-none">
            {`No ${selectedLabel} session running yet. Write a task below to start ${selectedLabel} directly from freym.`}
          </p>
          )
        )}
        {transcriptNodes}
        {state && items.length > 0 && (
          <div className={`bd-ag-state ${state.state}`} role="status">
            {works ? <span className="bd-spin" aria-hidden /> : <span className={`bd-ag-dot ${state.state}`} />}
            {state.stopped ? stopWords(state.stopped) : STATE[state.state]}
            {/* An agent that Freym runs has no terminal: its request has its buttons in this panel. */}
            {state.state === "waiting" && !id?.startsWith("managed:") ? " in the terminal" : ""}
            {state.waitingFor ? ` · ${state.waitingFor}` : works && quiet > 4000 ? ` · ${spell(quiet)}` : !works && lastAt ? ` · ${when(lastAt)}` : ""}
          </div>
        )}
        {feed.foot.map((s) => (
          <div key={s.key} className="bd-ag-you">
            <small>
              You on the board · {when(s.at)} · {SENT[s.state]}
            </small>
            <p>{s.text}</p>
            {s.id && taskPics({ id: s.id, pictures: s.pictures, files: s.files })}
            <Chips nodes={nodesOf({ id: s.key, rev: 0, at: s.at, kind: "you", ids: s.nodes })} onNode={goNode} />
          </div>
        ))}
        </div>
      </div>
      {!low && (
        <button className="bd-ag-now" onClick={() => setLow(true)}>
          To the newest
        </button>
      )}
      {(actionGate || (approvals && approvals.length > 0)) && (
        <div className="bd-ag-dock">
          {actionGate && (() => {
            const prov = providers?.find((p) => p.id === actionGate.provider);
            const label = prov?.label ?? actionGate.provider;
            if (actionGate.kind === "trust" && !trusted) {
              return (
                <div className="bd-ag-card" role="region" aria-label="Trust this folder">
                  <b>Trust {folder || "this folder"}?</b>
                  <p>
                    {onTrust
                      ? `${label} will run inside this folder with bypass permissions (edits and commands run without asking). You can switch to interactive approvals anytime in the agent picker.`
                      : `Trust this folder first to run ${label}.`}
                  </p>
                  <div className="bd-ag-actions">
                    {onTrust && <Button
                    tone="primary" onClick={() => onTrust("bypass")}>Trust &amp; run</Button>}
                    {onTrust && <Button
                    onClick={() => onTrust("ask")}>Trust with Ask mode</Button>}
                    {onDismissGate && <Button tone="quiet" onClick={onDismissGate}>{onTrust ? "Cancel" : "Close"}</Button>}
                  </div>
                </div>
              );
            }
            if (actionGate.kind === "login") {
              const login = prov?.login;
              return (
                <div className="bd-ag-card" role="region" aria-label={`Sign in to ${label}`}>
                  <b>Sign in to {label}</b>
                  <p>
                    {onLogin
                      ? `Use your existing subscription. Freym never sees your password or tokens — sign-in happens directly with ${label}.`
                      : `Sign in to ${label} first, then send tasks.`}
                  </p>
                  {login?.userCode && (
                    <div className="bd-ag-code-box">
                      <span>Device code</span>
                      <code className="bd-ag-code">{login.userCode}</code>
                    </div>
                  )}
                  {login?.error && <p className="bd-ag-err">{setupError(login.error)}</p>}
                  <div className="bd-ag-actions">
                    {onLogin && login?.authUrl ? (
                      <Button tone="primary" href={login.authUrl} target="_blank" rel="noreferrer">Open sign-in page</Button>
                    ) : onLogin && !login?.inProgress ? (
                      <Button tone="primary" onClick={() => onLogin(actionGate.provider)}>Sign in to {label}</Button>
                    ) : null}
                    {onLogin && login?.inProgress && (
                      <span className="bd-ag-wait"><span className="bd-spin" aria-hidden /> Waiting for sign-in…</span>
                    )}
                    {onLogin && login?.inProgress && onCancelLogin && (
                      <Button tone="quiet" onClick={() => onCancelLogin(actionGate.provider)}>Cancel</Button>
                    )}
                    {(!onLogin || !login?.inProgress) && onDismissGate && (
                      <Button tone="quiet" onClick={onDismissGate}>Dismiss</Button>
                    )}
                  </div>
                  {onSubmitLoginCode && (login?.needsCode || actionGate.provider === "claude") && (
                    <form
                      className="bd-ag-code-form"
                      onSubmit={(e) => {
                        e.preventDefault();
                        const v = loginCode.trim();
                        if (!v) return;
                        onSubmitLoginCode(actionGate.provider, v);
                        setLoginCode("");
                      }}
                    >
                      <input
                        type="text"
                        className="bd-ag-code-in"
                        placeholder={actionGate.provider === "claude" ? "Paste sign-in code or claude setup-token…" : "Paste sign-in code…"}
                        value={loginCode}
                        onChange={(e) => setLoginCode(e.target.value)}
                        autoComplete="off"
                        spellCheck={false}
                      />
                      <Button type="submit" disabled={!loginCode.trim()}>Submit</Button>
                    </form>
                  )}
                </div>
              );
            }
            if (actionGate.kind === "install") {
              const inst = prov?.install;
              return (
                <div className="bd-ag-card" role="region" aria-label={`Install ${label}`}>
                  <b>Install {label}</b>
                  <p>
                    {onInstall
                      ? `${label} was not found on this Mac. Install the official CLI to run it directly from freym.`
                      : `${label} is not installed yet.`}
                  </p>
                  {inst?.log?.length ? <pre className="bd-ag-term">{inst.log.slice(-8).join("\n")}</pre> : null}
                  {inst?.error && <p className="bd-ag-err">{setupError(inst.error)}</p>}
                  <div className="bd-ag-actions">
                    {onInstall && !inst?.inProgress && !inst?.done && (
                      <Button tone="primary" onClick={() => onInstall(actionGate.provider)}>Install {label}</Button>
                    )}
                    {onInstall && inst?.inProgress && <span className="bd-ag-wait"><span className="bd-spin" aria-hidden /> Installing…</span>}
                    {onDismissGate && <Button tone="quiet" onClick={onDismissGate}>Close</Button>}
                  </div>
                </div>
              );
            }
            return null;
          })()}
          {(approvals ?? []).map((ap) => (
            <div key={ap.id} className="bd-ag-card approval" role="region" aria-label="Approval requested">
              <b>{ap.summary}</b>
              {ap.detail && <pre className="bd-ag-term">{ap.detail.slice(0, 600)}</pre>}
              <div className="bd-ag-actions">
                <Button tone="primary" onClick={() => onApprove?.(ap.id, "allow")}>Allow</Button>
                {ap.allowSession && (
                  <Button onClick={() => onApprove?.(ap.id, "allow_session")}>Always for session</Button>
                )}
                <Button tone="quiet" onClick={() => onApprove?.(ap.id, "deny")}>Deny</Button>
              </div>
            </div>
          ))}
        </div>
      )}
      <AgentStopCtx.Provider value={stopActive}>{field}</AgentStopCtx.Provider>
      </>
      )}
    </aside>
    </LinkContext.Provider>
  );
}
