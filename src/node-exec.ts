// Safe Node.js child-process launcher when the board server runs inside macOS Electron (Freym.app).
// Spawning the main `.app/Contents/MacOS/Freym` binary (even with ELECTRON_RUN_AS_NODE=1) causes macOS
// LaunchServices to register a temporary duplicate Dock icon. Using the bundled Helper binary (which has
// LSUIElement=1) with ELECTRON_RUN_AS_NODE=1 runs pure Node with zero extra Dock icons.
import fs from "node:fs";
import path from "node:path";

let cachedElectronHelper: string | null | undefined;

function electronHelperPath(): string {
  if (cachedElectronHelper !== undefined) return cachedElectronHelper || process.execPath;
  if (process.platform === "darwin" && process.versions.electron) {
    const frameworksDir = path.resolve(path.dirname(process.execPath), "..", "Frameworks");
    const preferred = path.join(frameworksDir, "Freym Helper.app", "Contents", "MacOS", "Freym Helper");
    if (fs.existsSync(preferred)) {
      cachedElectronHelper = preferred;
      return preferred;
    }
    try {
      const helperApp = fs.readdirSync(frameworksDir).find((name) => name.endsWith(" Helper.app"));
      if (helperApp) {
        const stem = helperApp.slice(0, -".app".length);
        const candidate = path.join(frameworksDir, helperApp, "Contents", "MacOS", stem);
        if (fs.existsSync(candidate)) {
          cachedElectronHelper = candidate;
          return candidate;
        }
      }
    } catch {
      /* fallback to process.execPath */
    }
  }
  cachedElectronHelper = "";
  return process.execPath;
}

export function nodeSpawnSpec(baseEnv: NodeJS.ProcessEnv = process.env): { execPath: string; env: NodeJS.ProcessEnv } {
  if (process.versions.electron) {
    return {
      execPath: electronHelperPath(),
      env: { ...baseEnv, ELECTRON_RUN_AS_NODE: "1" },
    };
  }
  return { execPath: process.execPath, env: baseEnv };
}
