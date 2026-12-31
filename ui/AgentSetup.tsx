import { useEffect, useRef, useState } from "react";
import { ArrowClockwise, Checkmark, ChevronRight, Terminal } from "./icons";
import { StartAgent } from "./StartAgent";
import { AgentBrandIcon } from "./AgentBrandIcon";
import { AgentConnects } from "./AgentConnects";
import { SIDE_WINDOW } from "./side";
import datacenterConnect from "./art/datacenter-connect.png";
import datacenterLinked from "./art/datacenter-linked.png";
import {
  installAgentProvider,
  loginAgentProvider,
  trustAgentProject,
  type AgentPermissionMode,
  type AgentProviderId,
  type AgentProviderStatus,
} from "./api";
import { Button } from "./parts";

const ACCOUNTS: Record<AgentProviderId, { name: string; plan: string; app: string }> = {
  claude: { name: "Claude", plan: "Claude Pro, Max or another Claude plan", app: "Claude Desktop" },
  codex: { name: "ChatGPT", plan: "ChatGPT Free or any ChatGPT plan", app: "ChatGPT or Codex" },
  antigravity: { name: "Google", plan: "Free for personal Google accounts", app: "Antigravity" },
};

/** The plan that an agent needs, in the words of the setup (their source: agent-accounts.md of 02D). */
export const agentPlan = (id: AgentProviderId): string => ACCOUNTS[id].plan;

export const isProviderSignedIn = (p: AgentProviderStatus) => p.installed && p.auth === "signed_in";

export function formatProviderPlan(p: AgentProviderStatus): string {
  const acc = ACCOUNTS[p.id];
  if (p.plan && p.plan !== acc.name && p.plan !== "Google") return `${acc.name} ${p.plan}`;
  return `${acc.name} account`;
}

/** The design's words for the two errors that it shows (02D). The server's text (src/agent-detect.ts) has an exit code and a link
 *  in it. Each other error keeps its own text: the design has no words for it. */
export const setupError = (error: string): string =>
  error.startsWith("Install failed (exit")
    ? "The download failed. Check your connection and try again."
    : error.includes("sign-in timed out")
      ? "Sign-in expired. Start again in a new browser tab."
      : error;

export const noAgentConnected = (providers: AgentProviderStatus[]) =>
  providers.length > 0 && providers.every((p) => !p.installed || p.auth === "signed_out");

const CLOSED = "board:agent-setup-closed";

export type SetupScreen = "list" | "chat" | AgentProviderId;

export type AgentConnectionsController = {
  screen: SetupScreen;
  ready: AgentProviderStatus[];
  providers: AgentProviderStatus[];
  trusted: boolean;
  permMode: AgentPermissionMode;
  editing: boolean;
  checking: boolean;
  notice: string;
  current: AgentProviderStatus | undefined;
  /** The first agent that this Mac connects, while its animation stands in the panel (02E). */
  first: AgentProviderId | null;
  firstGone: () => void;
  show: (id: SetupScreen | null) => void;
  chat: (id: AgentProviderId) => void;
  check: () => Promise<void>;
  connect: (p: AgentProviderStatus, action: "install" | "login" | "cancel" | "view") => Promise<void>;
  allow: (id: AgentProviderId, mode: AgentPermissionMode) => Promise<void>;
  permissions: () => void;
  draft: (text: string) => void;
};

function openUrlExternally(url: string) {
  const desk = (window as unknown as { freymDesktop?: { openExternal?: (u: string) => Promise<boolean> } }).freymDesktop;
  if (desk?.openExternal) void desk.openExternal(url);
  else window.open(url, "_blank", "noopener,noreferrer");
}

export function useAgentConnections(opts: {
  providers: AgentProviderStatus[];
  trusted: boolean;
  refreshProviders: (force?: boolean) => Promise<{ providers: AgentProviderStatus[]; trusted: boolean } | null>;
  chooseProvider: (id: AgentProviderId) => void;
  selectedProvider: AgentProviderId | "external";
  setProjectTrusted: (v: boolean) => void;
  setPermMode: (m: AgentPermissionMode) => void;
  permMode: AgentPermissionMode;
  openAgent: (open: boolean) => void;
  agentOpen: boolean;
  setSideText: (fn: (old: string) => string) => void;
  /** What the panel shows. The canvas has it: a setup has no task field (App.tsx `inPanel`). */
  screen: SetupScreen;
  setScreen: (s: SetupScreen) => void;
  /** A Mac's board with no work on it yet: the choice may open by itself. null: the canvas does not know yet. */
  fresh: boolean | null;
  onSubmitLoginCode?: (id: AgentProviderId, code: string) => void;
}): AgentConnectionsController {
  const {
    providers,
    trusted,
    refreshProviders,
    chooseProvider,
    selectedProvider,
    setProjectTrusted,
    setPermMode,
    permMode,
    openAgent,
    agentOpen,
    setSideText,
    screen,
    setScreen,
    fresh,
  } = opts;
  const ready = trusted ? providers.filter(isProviderSignedIn) : [];
  const [checking, setChecking] = useState(false);
  const [notice, setNotice] = useState("");
  const [editing, setEditing] = useState(false);
  const [first, setFirst] = useState<AgentProviderId | null>(null);

  const activeId: AgentProviderId =
    screen !== "chat" && screen !== "list"
      ? screen
      : selectedProvider !== "external"
        ? selectedProvider
        : "claude";
  const current = providers.find((p) => p.id === activeId);

  function show(id: SetupScreen | null) {
    if (!agentOpen) openAgent(true);
    setEditing(false);
    setNotice("");
    setScreen(id || "list");
  }

  function chat(id: AgentProviderId) {
    chooseProvider(id);
    setEditing(false);
    setNotice("");
    setScreen("chat");
    requestAnimationFrame(() => {
      const el = document.querySelector<HTMLTextAreaElement>(".bd-ag textarea");
      el?.focus({ preventScroll: true });
    });
  }

  async function check() {
    setChecking(true);
    const [result] = await Promise.all([
      refreshProviders(true),
      new Promise((resolve) => setTimeout(resolve, 420)),
    ]);
    setNotice(
      !result
        ? "Couldn’t check this Mac. Try again."
        : result.providers.some((p) => p.installed)
          ? "Agent status updated."
          : "No agent tools found on this Mac.",
    );
    setChecking(false);
  }

  async function connect(p: AgentProviderStatus, action: "install" | "login" | "cancel" | "view") {
    show(p.id);
    if (action === "install") {
      const res = await installAgentProvider(p.id);
      if (!res.ok && res.error) setNotice(res.error);
      await refreshProviders(true);
      return;
    }
    if (action === "cancel") {
      await loginAgentProvider(p.id, true);
      await refreshProviders(true);
      return;
    }
    if (action === "login") {
      // If login is already waiting and we have an authUrl, re-open it directly; otherwise restart login if needed.
      if (p.login?.inProgress && p.login.authUrl) {
        openUrlExternally(p.login.authUrl);
        return;
      }
      if (p.login?.inProgress && !p.login.authUrl) {
        await loginAgentProvider(p.id, true);
      }
      const res = await loginAgentProvider(p.id, false);
      if (res.ok && res.login?.authUrl) {
        openUrlExternally(res.login.authUrl);
      }
      if (!res.ok && res.error) setNotice(res.error);
      await refreshProviders(true);
    }
  }

  async function allow(id: AgentProviderId, mode: AgentPermissionMode) {
    const res = await trustAgentProject(mode, editing);
    if (!res.ok) {
      setNotice("Couldn’t save access. Try again.");
      return;
    }
    if (res.first) setFirst(id);
    setProjectTrusted(true);
    setPermMode(mode);
    chat(id);
  }

  useEffect(() => {
    if (agentOpen && current && screen !== "chat" && screen !== "list" && isProviderSignedIn(current) && trusted && !editing) {
      chat(current.id);
    }
  }, [current?.installed, current?.auth, screen, trusted, editing, agentOpen]);

  // The first start: with no agent the choice stands open in the sidebar by itself. Asked once for each
  // load, and never again after the person closed it. It takes no focus.
  const asked = useRef(false);
  useEffect(() => {
    if (asked.current || fresh === null || !providers.length) return;
    asked.current = true;
    if (!fresh || !noAgentConnected(providers)) return;
    try {
      if (localStorage.getItem(CLOSED)) return;
    } catch {
      return; // a private window cannot remember a close
    }
    show(null);
  }, [fresh, providers]);
  const openWide = useRef<boolean | null>(null); // null: closed
  useEffect(() => {
    const wide = window.innerWidth >= SIDE_WINDOW;
    const before = openWide.current;
    openWide.current = agentOpen ? wide : null;
    // A window that got too narrow closes the sidebar too (App.tsx): that is not the person.
    if (agentOpen || before === null || screen === "chat" || (before && !wide)) return;
    try {
      localStorage.setItem(CLOSED, "1");
    } catch {
      /* private mode */
    }
  }, [agentOpen]);

  function permissions() {
    const target = selectedProvider !== "external" ? selectedProvider : ready[0]?.id ?? "claude";
    show(target);
    setEditing(true);
  }

  function draft(text: string) {
    setSideText((old) => (old.trim() ? `${old}\n${text}` : text));
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>(".bd-ag textarea")?.focus());
  }

  return {
    screen,
    ready,
    providers,
    trusted,
    permMode,
    editing,
    checking,
    notice,
    current,
    first,
    firstGone: () => setFirst(null),
    show,
    chat,
    check,
    connect,
    allow,
    permissions,
    draft,
  };
}

function rowState(
  p: AgentProviderStatus,
  trusted: boolean,
): [label: string, action: string, next: "install" | "login" | "view" | "chat", tone: "busy" | "err" | "absent" | "pending" | "ok"] {
  if (p.install?.inProgress) return ["Installing…", "View", "view", "busy"];
  if (p.login?.inProgress) return ["Waiting for sign-in", "View", "view", "busy"];
  if (p.install?.error) return ["Install failed", "Retry", "install", "err"];
  if (p.login?.error) return ["Sign-in expired", "Sign in", "login", "err"];
  if (!p.installed) return [trusted ? "Not installed" : "", "Install", "install", "absent"];
  if (p.auth === "unknown") return ["Check sign-in", "Check", "view", "pending"];
  if (!isProviderSignedIn(p)) return ["Signed out", "Sign in", "login", "pending"];
  if (!trusted) return ["Signed in", "Allow access", "view", "pending"];
  return ["Connected", "Use", "chat", "ok"];
}

function StatusChip({ label, tone }: { label: string; tone: "busy" | "err" | "absent" | "pending" | "ok" }) {
  if (!label) return null;
  return (
    <span className={`ac-state ${tone}`}>
      {tone === "busy" && <i className="bd-spin" />}
      {tone === "ok" && (
        <svg className="ac-state-ico" width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M2.3 6.3L4.9 8.8L9.7 3.4" />
        </svg>
      )}
      {tone === "err" && (
        <svg className="ac-state-ico" width="10" height="10" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6 3.1V6.6M6 9.1h.01" />
        </svg>
      )}
      {label}
    </span>
  );
}

function SummaryRow({
  p,
  trusted,
  connect,
  chat,
}: {
  p: AgentProviderStatus;
  trusted: boolean;
  connect: AgentConnectionsController["connect"];
  chat: AgentConnectionsController["chat"];
}) {
  const info = ACCOUNTS[p.id];
  const [status, action, next, tone] = rowState(p, trusted);
  const ready = next === "chat";
  const pick = () => (ready ? chat(p.id) : connect(p, next));
  return (
    <div className="ac-row" data-id={p.id}>
      <AgentBrandIcon id={p.id} size={29} className="ac-logo" />
      <div className="ac-copy">
        <div className="ac-name">
          {p.label}
          <StatusChip label={status} tone={tone} />
        </div>
        <div className="ac-meta">{isProviderSignedIn(p) ? formatProviderPlan(p) : info.plan}</div>
      </div>
      {(
        <Button tone={ready && "primary"} aria-label={`${action} ${p.label}`} onClick={pick}>
          {action}
        </Button>
      )}
    </div>
  );
}

function Choices({
  controller,
  folder,
}: {
  controller: AgentConnectionsController;
  folder?: string;
}) {
  const connected = controller.ready.length > 0;
  return (
    <>
      <div className="ac-intro">
        <img
          className="ac-cable"
          width={212}
          height={84}
          alt=""
          aria-hidden="true"
          src={connected ? datacenterLinked : datacenterConnect}
        />
        <h1>{connected ? "Agents on this Mac" : "Connect an agent"}</h1>
        <p>
          {connected
            ? "Choose who gets your next task. You can switch agents without losing your draft."
            : "Pick one agent to create and edit pages. Freym installs its Mac tool for you. No Terminal needed."}
        </p>
      </div>
      <div className="ac-options">
        {controller.providers.map((p) => (
          <SummaryRow key={p.id} p={p} trusted={controller.trusted} connect={controller.connect} chat={controller.chat} />
        ))}
      </div>
      <div className="ac-explain">
        <h2>Already use a desktop app?</h2>
        <p>You can leave it open. Install adds the separate tool Freym uses to run tasks here. If asked, sign in with the same account.</p>
        <h2>What does it cost?</h2>
        <p>Freym is free. Your agent’s own plan and usage limits apply. Installing a tool won’t start a subscription.</p>
      </div>
      {(
        <details
          className="ac-terminal"
          onToggle={(e) => {
            if (e.currentTarget.open) e.currentTarget.scrollIntoView({ block: "nearest" });
          }}
        >
          <summary>
            <Terminal size={16} animate="none" />
            Use an agent in Terminal
            <ChevronRight size={14} animate="none" />
          </summary>
          <StartAgent folder={folder} />
          <p>Keep the session open to receive tasks and comments.</p>
        </details>
      )}
    </>
  );
}

function Stage({
  n,
  title,
  done,
  active,
  children,
}: {
  n: number;
  title: string;
  done: boolean;
  active: boolean;
  children?: React.ReactNode;
}) {
  return (
    <li className={`ac-stage ${done ? "done" : active ? "now" : "later"}`} aria-current={active ? "step" : undefined}>
      <span className="ac-number">{done ? <Checkmark size={12} animate="none" /> : n}</span>
      <div>
        <h2>{title}</h2>
        {children}
      </div>
    </li>
  );
}

function AccessStage({
  folder,
  controller,
  providerId,
}: {
  folder?: string;
  controller: AgentConnectionsController;
  providerId: AgentProviderId;
}) {
  const [mode, setMode] = useState<AgentPermissionMode>(controller.editing ? controller.permMode : "bypass");
  return (
    <>
      <p>Agents can read files, edit them and run commands. Your choice applies to all agents in this project.</p>
      {folder && (
        <div className="ac-folder">
          <svg viewBox="0 0 20 20" fill="none" width="18" height="18" aria-hidden="true">
            <path d="M2 6V4a1 1 0 0 1 1-1h5l2 2h7a1 1 0 0 1 1 1v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6h16" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round" />
          </svg>
          {folder}
        </div>
      )}
      {(["bypass", "ask"] as AgentPermissionMode[]).map((k) => (
        <label key={k}>
          <input type="radio" name="permission" value={k} checked={mode === k} onChange={() => setMode(k)} />
          <span>
            {k === "ask" ? "Ask in sidebar" : "Allow without asking"}
            <small>{k === "ask" ? "Review requests when an agent needs approval." : "Edits and commands can run without approval."}</small>
          </span>
        </label>
      ))}
      <Button tone="primary" onClick={() => void controller.allow(providerId, mode)}>
        {controller.editing ? "Save permissions" : "Allow access & open chat"}
      </Button>
    </>
  );
}

function Details({
  controller,
  folder,
  onSubmitLoginCode,
}: {
  controller: AgentConnectionsController;
  folder?: string;
  onSubmitLoginCode?: (id: AgentProviderId, code: string) => void;
}) {
  const p = controller.current;
  const [loginCode, setLoginCode] = useState("");
  if (!p) return <span className="bd-spin" aria-label="Checking this Mac" />;
  const info = ACCOUNTS[p.id];
  const installed = p.installed;
  const verified = isProviderSignedIn(p);
  const waiting = Boolean(p.login?.inProgress);
  const unknown = p.auth === "unknown";
  return (
    <div className="ac-details" data-id={p.id}>
      <AgentBrandIcon id={p.id} size={46} className="ac-logo" />
      <h1>{controller.editing ? "Project permissions" : p.label}</h1>
      <p>{verified ? formatProviderPlan(p) : info.plan}</p>
      <ol>
        <Stage
          n={1}
          done={installed}
          active={!installed}
          title={installed ? "Installed on this Mac" : p.install?.inProgress ? "Installing on this Mac…" : "Install the Mac tool"}
        >
          {!installed &&
            (p.install?.inProgress ? (
              <p role="status">
                <i className="bd-spin" />
                Freym is installing the official {p.label} tool.
              </p>
            ) : (
              <>
                <p>
                  Already using {info.app}? Install the separate {p.label} tool to send tasks from this board. Freym sets it up without Terminal.
                </p>
                {p.install?.error && <p role="alert">{setupError(p.install.error)}</p>}
                {(
                  <Button tone="primary" onClick={() => void controller.connect(p, "install")}>
                    {p.install?.error ? "Try again" : "Install"}
                  </Button>
                )}
              </>
            ))}
        </Stage>
        <Stage
          n={2}
          done={verified}
          active={installed && !verified}
          title={verified ? `Signed in with ${info.name}` : waiting ? "Finish in your browser" : unknown ? "Check your sign-in" : "Sign in to your account"}
        >
          {installed &&
            !verified &&
            (waiting ? (
              <div role="status">
                <p>Approve access with {info.name}, then come back here. Freym will check automatically.</p>
                {p.login?.userCode && (
                  <div className="bd-ag-code-box">
                    <span>Device code</span>
                    <code className="bd-ag-code">{p.login.userCode}</code>
                  </div>
                )}
                <div className="bd-ag-actions">
                  <span className="bd-ag-wait">
                    <i className="bd-spin" />
                    Waiting for {info.name}
                  </span>
                  <Button tone="quiet" onClick={() => void controller.connect(p, "cancel")}>
                    Cancel
                  </Button>
                </div>
                <button className="ac-link" onClick={() => void controller.connect(p, "login")}>
                  Open browser again
                </button>
                {onSubmitLoginCode && p.login?.needsCode && (
                  <form
                    className="bd-ag-code-form"
                    onSubmit={(e) => {
                      e.preventDefault();
                      const v = loginCode.trim();
                      if (!v) return;
                      onSubmitLoginCode(p.id, v);
                      setLoginCode("");
                    }}
                  >
                    <input
                      type="text"
                      className="bd-ag-code-in"
                      placeholder={p.id === "claude" ? "Paste sign-in code or claude setup-token…" : "Paste sign-in code…"}
                      value={loginCode}
                      onChange={(e) => setLoginCode(e.target.value)}
                      autoComplete="off"
                      spellCheck={false}
                    />
                    <Button type="submit" disabled={!loginCode.trim()}>
                      Submit
                    </Button>
                  </form>
                )}
              </div>
            ) : (
              <>
                {p.login?.error && <p role="alert">{setupError(p.login.error)}</p>}
                <p>
                  {unknown
                    ? "Freym found the tool but couldn’t confirm your account. Check again or sign in."
                    : `Your browser will open. Sign in with your ${info.name} account, then return here.`}
                </p>
                {unknown && (
                  <Button disabled={controller.checking} onClick={() => void controller.check()}>
                    Check again
                  </Button>
                )}
                {(
                  <Button tone="primary" onClick={() => void controller.connect(p, "login")}>
                    Sign in with {info.name}
                  </Button>
                )}
              </>
            ))}
        </Stage>
        <Stage
          n={3}
          active={verified}
          done={controller.trusted && !controller.editing}
          title={controller.trusted && !controller.editing ? "Project access granted" : "Project access"}
        >
          {verified ? (
            <AccessStage folder={folder} controller={controller} providerId={p.id} />
          ) : controller.trusted ? (
            <p>This project already allows agents. Chat opens after sign-in.</p>
          ) : (
            <p>You’ll choose how agents can work in this folder.</p>
          )}
        </Stage>
      </ol>
      {!verified && (
        <p className="ac-fine">
          Your {info.name} plan and limits apply. Freym won’t start a new subscription.
          {p.id === "claude" && !waiting && (
            <button className="ac-link" onClick={() => controller.show(null)}>
              Choose an agent with a free plan
            </button>
          )}
        </p>
      )}
    </div>
  );
}

export function AgentSetupView({
  controller,
  folder,
  onClose,
  onSubmitLoginCode,
}: {
  controller: AgentConnectionsController;
  folder?: string;
  onClose?: () => void;
  onSubmitLoginCode?: (id: AgentProviderId, code: string) => void;
}) {
  const list = controller.screen === "list";
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (body.current) body.current.scrollTop = 0;
  }, [controller.screen]);

  return (
    <>
      <header className="bd-ag-head ac-head">
        <div className="bd-ag-tabs">
          <button
            className="bd-ag-tab on"
            disabled={list}
            onClick={() => (controller.editing && controller.current ? controller.chat(controller.current.id) : controller.show(null))}
          >
            {!list && <ChevronRight size={14} animate="none" />}
            {controller.editing ? "Back to chat" : "Agents"}
          </button>
        </div>
        {list && (
          <button className="ac-text" disabled={controller.checking} onClick={() => void controller.check()}>
            {controller.checking ? <i className="bd-spin" /> : <ArrowClockwise size={16} animate="none" />}
            {controller.checking ? "Checking…" : "Check again"}
          </button>
        )}
        {onClose && (
          <button className="ac-text" aria-label="Close the agent panel" title="Close sidebar" onClick={onClose}>
            <svg width="16" height="16" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.5" fill="none">
              <rect x="3" y="4" width="18" height="16" rx="3.5" />
              <path d="M14.75 4v16" />
            </svg>
          </button>
        )}
      </header>
      <div className="bd-ag-body ac-body" ref={body}>
        <div className="ac-content">
          {controller.notice && (
            <p role="status" className="ac-notice">
              {controller.notice}
            </p>
          )}
          {list ? <Choices controller={controller} folder={folder} /> : <Details controller={controller} folder={folder} onSubmitLoginCode={onSubmitLoginCode} />}
        </div>
      </div>
    </>
  );
}

export function AgentConnectedEmpty({
  provider,
  permMode,
  onDraft,
  onFirstGone,
}: {
  provider: AgentProviderStatus;
  permMode: AgentPermissionMode;
  onDraft: (text: string) => void;
  /** Given for the first agent that this Mac connects: the animation stands at the place of the agent's mark. */
  onFirstGone?: () => void;
}) {
  return (
    <div className="ac-ready" data-id={provider.id}>
      {onFirstGone ? <AgentConnects onGone={onFirstGone} /> : <AgentBrandIcon id={provider.id} size={42} className="ac-logo" />}
      <h1>{provider.label} is connected</h1>
      <p>
        {formatProviderPlan(provider)} · {permMode === "ask" ? "Ask in sidebar" : "Allow without asking"}
      </p>
      <p>Write a task below or start with a suggestion.</p>
      <Button onClick={() => onDraft("Create a landing page for my portfolio.")}>
        Create a landing page
      </Button>
      <Button onClick={() => onDraft("Review the files in this project and suggest improvements.")}>
        Review this project
      </Button>
    </div>
  );
}
