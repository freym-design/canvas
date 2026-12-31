// Calm recovery & empty-state card (UX audit 02C):
// one calm drawing, a clear title and a row of actions for every interrupted state.
import type { ReactNode } from "react";
import waitingArt from "./art/waiting.png";
import safetyArt from "./art/safety.png";
import terminalArt from "./art/terminal.png";
import { Dismiss } from "./icons";
import { Button, IconButton } from "./parts";

export type RecoveryScenario = "waiting" | "no-agent" | "safety";

export type RecoveryAction = {
  label: string;
  onClick?: () => void;
  href?: string;
  variant?: "primary" | "soft";
  disabled?: boolean;
};

/** A row that is one button: a name, a line under it, and at the right what the press does. */
export type RecoveryOption = { id: string; name: string; note: string; go: string; onClick: () => void };

const SCENARIO_META: Record<RecoveryScenario, { art: string; title: string; body: string }> = {
  waiting: {
    art: waitingArt,
    title: "Saved comments are waiting for an agent",
    body: "Start an agent to pick up your waiting comments.",
  },
  "no-agent": {
    art: terminalArt,
    title: "Choose an agent to run tasks",
    body: "Connect an agent or run freym watch in this folder.",
  },
  safety: {
    art: safetyArt,
    title: "Folder access is required",
    body: "Allow access to this project folder so Freym and your agents can save changes.",
  },
};

export function RecoveryCard({
  scenario,
  title,
  body,
  options,
  zones,
  actions,
  footer,
  onClose,
  compact = false,
  className = "",
  role,
}: {
  scenario: RecoveryScenario;
  title?: string;
  body?: string;
  options?: RecoveryOption[];
  /** Small boxes side by side: a place and what happens there. */
  zones?: { name: string; text: ReactNode }[];
  actions?: RecoveryAction[];
  footer?: ReactNode;
  /** A small × at the top right, for a card that stands over the canvas. */
  onClose?: () => void;
  compact?: boolean;
  className?: string;
  role?: string;
}) {
  const meta = SCENARIO_META[scenario];
  const heading = title ?? meta.title;
  const copy = body;
  return (
    <div
      className={`bd-rec-card${compact ? " compact" : ""}${className ? ` ${className}` : ""}`}
      data-scenario={scenario}
      role={role}
    >
      {onClose && (
        <IconButton className="bd-rec-close" label="Close" onClick={onClose}>
          <Dismiss size={16} />
        </IconButton>
      )}
      <img className="bd-rec-art" src={meta.art} alt="" draggable={false} />
      <div className="bd-rec-copy">
        <h3 className="bd-rec-title">{heading}</h3>
        {copy && <p className="bd-rec-body">{copy}</p>}
      </div>
      {options && options.length > 0 && (
        <div className="bd-rec-opts">
          {options.map((o) => (
            <button key={o.id} type="button" className="bd-rec-opt" onClick={o.onClick}>
              <span>
                <b>{o.name}</b>
                <small>{o.note}</small>
              </span>
              <span className="bd-rec-go">{o.go}</span>
            </button>
          ))}
        </div>
      )}
      {zones && (
        <div className="bd-rec-zones">
          {zones.map((z) => (
            <div key={z.name} className="bd-rec-zone">
              <b>{z.name}</b>
              <span>{z.text}</span>
            </div>
          ))}
        </div>
      )}
      {actions && actions.length > 0 && (
        <div className="bd-rec-acts">
          {actions.map((a, i) =>
            a.href ? (
              <Button
                look="main" tone={a.variant === "soft" && "soft"}
                key={i}
                href={a.href}
                target={a.href.startsWith("http") ? "_blank" : undefined}
                rel={a.href.startsWith("http") ? "noopener noreferrer" : undefined}
              >
                {a.label}
              </Button>
            ) : (
              <Button
                look="main" tone={a.variant === "soft" && "soft"}
                key={i}
                disabled={a.disabled}
                onClick={a.onClick}
              >
                {a.label}
              </Button>
            ),
          )}
        </div>
      )}
      {footer}
    </div>
  );
}
