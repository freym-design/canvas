import { createRoot } from "react-dom/client";
import "@xyflow/react/dist/style.css";
import "./styles.css";
import "./agent-setup.css";
import "./panels.css";
import { App } from "./App";
import { CrashBoundary } from "./crash";
import { watchDock } from "./dock";
import { watchFocusGuard } from "./focusGuard";
import { watchKeyboard } from "./keyboard";

watchKeyboard();
watchDock();
watchFocusGuard();

createRoot(document.getElementById("root")!).render(
  <CrashBoundary>
    <App />
  </CrashBoundary>,
);
