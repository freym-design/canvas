// An error while the canvas draws: a calm page with Reload in place of a white window. Nothing leaves the browser.
import { Component, type CSSProperties, type ReactNode } from "react";

const PAGE: CSSProperties = {
  position: "fixed",
  inset: 0,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  padding: 24,
  textAlign: "center",
  background: "var(--canvas, #fafafa)",
  color: "var(--text, #161616)",
  fontFamily: "var(--chrome-font, system-ui, sans-serif)",
};
const RELOAD: CSSProperties = { height: 40, padding: "0 18px", border: 0, borderRadius: 10, background: "#161616", color: "#fff", fontSize: 14, cursor: "pointer" };

export class CrashBoundary extends Component<{ children: ReactNode }, { error: string }> {
  state = { error: "" };

  static getDerivedStateFromError(error: unknown) {
    return { error: ((error as Error)?.message || String(error)).slice(0, 240) || "Unknown error" };
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div style={PAGE}>
        <div style={{ maxWidth: 340 }}>
          <p style={{ margin: "0 0 10px", fontSize: 17 }}>Something went wrong on this canvas.</p>
          <p style={{ margin: "0 0 12px", fontSize: 13, color: "var(--dim, #6e6e6e)" }}>Reload to continue. Your board files are untouched.</p>
          <p style={{ margin: "0 0 18px", fontSize: 12, color: "var(--dim, #6e6e6e)", wordBreak: "break-word" }}>{this.state.error}</p>
          <button type="button" style={RELOAD} onClick={() => location.reload()}>
            Reload
          </button>
        </div>
      </div>
    );
  }
}
