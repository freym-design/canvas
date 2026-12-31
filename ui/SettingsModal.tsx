// The settings window over the canvas: the switches of this computer, the same for every project.
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FAVICON_SVG } from "../src/favicon";
import { opsOf, resetChanges, type PreferenceOp } from "../src/preferences";
import { ArrowUndo, Dismiss, Options, SettingsHexagon } from "./icons";
import { Button, IconButton, Switch } from "./parts";
import { PREFERENCE_NAMES, savePreference, usePreferences } from "./preferences";
import "./settings.css";

/** What each switch does now, on and off. */
const LINES: Record<PreferenceOp, [on: string, off: string]> = {
  pan: ["Move the canvas as far as you scroll.", "Move the canvas half as far as you scroll."],
  dots: ["Show a dotted grid on the canvas.", "Use a plain canvas background."],
  gpu: ["Draw the canvas with the graphics card (⌥⌘G).", "Draw the canvas as a web page (⌥⌘G)."],
  gpuZoom: ["Show a picture of the open page while you zoom.", "Keep the open page sharp while you zoom."],
};

const FOCUSABLE = "button:not(:disabled), a[href], input:not(:disabled)";

/** The round button at the bottom left of the canvas. */
export function SettingsButton({ open, onOpen }: { open: boolean; onOpen: () => void }) {
  return (
    <button type="button" className={`bd-avatar bd-panel label${open ? " open" : ""}`} aria-label="Settings" title="Settings" aria-haspopup="dialog" aria-expanded={open} onClick={onOpen}>
      <SettingsHexagon size={18} variant="outline" />
    </button>
  );
}

export function SettingsModal({ onClose }: { onClose: () => void }) {
  const [now, info, setInfo] = usePreferences();
  const [failed, setFailed] = useState<PreferenceOp[]>([]);
  const busy = useRef(false);
  const box = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  // The window has the keys while it is open; the focus goes back to where it was.
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    box.current?.focus({ preventScroll: true });
    const key = (e: KeyboardEvent) => {
      const el = box.current;
      if (!el) return;
      if (e.key === "Escape") {
        e.stopPropagation();
        return close.current();
      }
      if (e.key !== "Tab") return;
      const all = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)];
      const at = document.activeElement;
      const edge = e.shiftKey ? all[0] : all[all.length - 1];
      if (el.contains(at) && at !== edge && at !== el) return;
      e.preventDefault();
      (e.shiftKey ? all[all.length - 1] : all[0])?.focus();
    };
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("keydown", key, true);
      before?.focus?.({ preventScroll: true });
    };
  }, []);

  const set = async (changes: Partial<Record<PreferenceOp, boolean>>) => {
    if (busy.current) return;
    busy.current = true;
    setFailed([]);
    const not: PreferenceOp[] = [];
    for (const op of opsOf(changes)) if (!(await savePreference(op, changes[op]!, setInfo))) not.push(op);
    busy.current = false;
    setFailed(not);
  };
  const changes = resetChanges(now);
  const shown = opsOf(now).filter((op) => op !== "gpuZoom" || now.gpu);

  return createPortal(
    <div ref={box} tabIndex={-1} className="settings-page bd-settings-modal" role="dialog" aria-modal="true" aria-labelledby="bd-settings-h1" onKeyDown={(e) => e.stopPropagation()}>
      <aside>
        <div className="bd-settings-brand">
          <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: FAVICON_SVG }} />
          freym
        </div>
        <nav aria-label="Settings">
          <button type="button" aria-current="page">
            <Options size={16} variant="outline" />
            <span>App preferences</span>
          </button>
        </nav>
        <footer className="bd-settings-foot">
          <button type="button" className="bd-settings-back" onClick={onClose}>
            <ArrowUndo size={16} variant="outline" />
            Back to board
          </button>
        </footer>
      </aside>
      <main>
        <div className="bd-settings-top">
          <IconButton className="bd-settings-close" label="Close settings" title="Close (Esc)" onClick={onClose}>
            <Dismiss size={16} />
          </IconButton>
        </div>
        <h1 id="bd-settings-h1">App preferences</h1>
        <p className="bd-settings-say">For every project on this computer.</p>
        <section className="preferences">
          {shown.map((op) => (
            <div key={op} className="bd-set">
              <div className="bd-set-row">
                <span>{PREFERENCE_NAMES[op]}</span>
                <Switch on={now[op]!} label={PREFERENCE_NAMES[op]} onClick={() => void set({ [op]: !now[op] })} />
              </div>
              <p className={`bd-set-line${failed.includes(op) ? " bd-err" : ""}`}>{failed.includes(op) ? "Not saved. Try again." : LINES[op][now[op] ? 0 : 1]}</p>
            </div>
          ))}
          <div className="bd-set">
            <div className="bd-set-row">
              <span>Reset to defaults</span>
              <Button look="row" disabled={!opsOf(changes).length} onClick={() => void set(changes)}>
                Reset
              </Button>
            </div>
            <p className="bd-set-line">Puts these switches back to how they are when freym is new. Your boards stay as they are.</p>
          </div>
        </section>
        {info?.version && <p className="bd-settings-say">freym {info.version}</p>}
      </main>
    </div>,
    document.body,
  );
}
