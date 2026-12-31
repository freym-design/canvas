// Per-project trust decisions for Freym-launched local agents.
// Stored outside the project in ~/.board/trusted.json (mode 0600), keyed by fs.realpathSync(root),
// so a cloned repository can never pre-trust itself.
// Default permission mode is "bypass" (the board is a local visual sandbox with its own rules);
// users can switch a project to "ask" for interactive Allow/Deny approvals in the sidebar.
import fs from "node:fs";
import path from "node:path";
import { boardHome } from "./registry.js";
import { readSettings, writeSettings } from "./switches.js";

export type PermissionMode = "bypass" | "ask";

export type TrustRecord = {
  trustedAt: string;
  permissionMode: PermissionMode;
};

type TrustFile = {
  projects: Record<string, TrustRecord>;
};

const trustFile = () => path.join(boardHome(), "trusted.json");

export function canonicalRoot(root: string): string {
  const resolved = path.resolve(root);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function readTrustFile(): TrustFile {
  try {
    const raw = JSON.parse(fs.readFileSync(trustFile(), "utf8")) as unknown;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const projects = (raw as { projects?: unknown }).projects;
      if (projects && typeof projects === "object" && !Array.isArray(projects)) {
        return { projects: projects as Record<string, TrustRecord> };
      }
    }
  } catch {
    /* not created yet or unreadable */
  }
  return { projects: {} };
}

function writeTrustFile(data: TrustFile): void {
  const dir = boardHome();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = trustFile();
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
    throw e;
  }
}

export function getTrust(root: string): TrustRecord | null {
  const key = canonicalRoot(root);
  const rec = readTrustFile().projects[key];
  if (!rec || typeof rec.trustedAt !== "string") return null;
  const permissionMode: PermissionMode = rec.permissionMode === "ask" ? "ask" : "bypass";
  return { trustedAt: rec.trustedAt, permissionMode };
}

export function isTrusted(root: string): boolean {
  return getTrust(root) !== null;
}

export function trustProject(root: string, permissionMode: PermissionMode = "bypass"): TrustRecord {
  const key = canonicalRoot(root);
  const data = readTrustFile();
  const rec: TrustRecord = {
    trustedAt: new Date().toISOString(),
    permissionMode: permissionMode === "ask" ? "ask" : "bypass",
  };
  data.projects[key] = rec;
  writeTrustFile(data);
  return rec;
}

export function firstConnection(): boolean {
  if (readSettings().agentConnected === true) return false;
  const first = Object.keys(readTrustFile().projects).length === 0;
  writeSettings({ agentConnected: true });
  return first;
}

export function setPermissionMode(root: string, permissionMode: PermissionMode): TrustRecord {
  const key = canonicalRoot(root);
  const data = readTrustFile();
  const prev = data.projects[key];
  const rec: TrustRecord = {
    trustedAt: prev?.trustedAt ?? new Date().toISOString(),
    permissionMode: permissionMode === "ask" ? "ask" : "bypass",
  };
  data.projects[key] = rec;
  writeTrustFile(data);
  return rec;
}

export function untrustProject(root: string): void {
  const key = canonicalRoot(root);
  const data = readTrustFile();
  if (!(key in data.projects)) return;
  delete data.projects[key];
  writeTrustFile(data);
}

