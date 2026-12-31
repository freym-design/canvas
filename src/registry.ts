// One `freym` server for all projects.
// <home>/projects.json — the projects the server knows (slug → folder)
// <home>/daemon.json   — the running server: pid, port, build and a token for the CLI (mode 600)
// <home> is ~/.board, or $BOARD_HOME (tests use a temporary folder).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { writeJsonAtomic, BoardError } from "./store.js";

export const DEFAULT_PORT = 4470;

export const boardHome = () => process.env.BOARD_HOME ?? path.join(os.homedir(), ".board");
const projectsFile = () => path.join(boardHome(), "projects.json");
const daemonFile = () => path.join(boardHome(), "daemon.json");

export type Project = {
  slug: string;
  root: string;
  name: string;
  addedAt: string;
  openedAt?: string;
};
/** version: the package's (since 0.3.0): a release that changes only the canvas or the version still replaces the server. */
export type Daemon = { pid: number; port: number; token: string; build: string; startedAt: string; url: string; version?: string };

/** The build of this CLI: a running server of another build is replaced (`freym serve`). */
export const BUILD = (() => {
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const h = crypto.createHash("sha1");
    for (const f of fs.readdirSync(dir).filter((f) => f.endsWith(".js")).sort()) h.update(fs.readFileSync(path.join(dir, f)));
    return h.digest("hex").slice(0, 12);
  } catch {
    return "dev";
  }
})();

export function readProjects(): Project[] {
  try {
    const data = JSON.parse(fs.readFileSync(projectsFile(), "utf8")) as { projects?: Project[] };
    return Array.isArray(data.projects) ? data.projects : [];
  } catch {
    return [];
  }
}

function writeProjects(projects: Project[]) {
  fs.mkdirSync(boardHome(), { recursive: true });
  writeJsonAtomic(projectsFile(), { version: 1, projects });
}

/** A host name label: lower case a–z, 0–9 and "-", at most 40 characters. */
export function slugify(name: string): string {
  const s = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "");
  return s && s !== "files" ? s : "project";
}

/** Add a project (or touch it). The slug stays the same for a folder: links and saved views depend on it. */
export function register(root: string, displayName?: string): Project {
  const abs = path.resolve(root);
  const all = readProjects();
  const now = new Date().toISOString();
  const cleanName = typeof displayName === "string" && displayName.trim() ? displayName.trim().slice(0, 80) : undefined;
  const have = all.find((p) => p.root === abs);
  if (have) {
    have.openedAt = now;
    if (cleanName && have.name !== cleanName) have.name = cleanName;
    writeProjects(all);
    return have;
  }
  const base = slugify(path.basename(abs));
  let slug = base;
  for (let i = 2; all.some((p) => p.slug === slug); i++) slug = `${base}-${i}`;
  const p: Project = { slug, root: abs, name: cleanName ?? path.basename(abs), addedAt: now, openedAt: now };
  writeProjects([...all, p]);
  return p;
}


export function forget(slug: string): Project {
  const all = readProjects();
  const p = all.find((x) => x.slug === slug);
  if (!p) throw new BoardError(`no project ${slug}`, 2);
  writeProjects(all.filter((x) => x !== p));
  return p;
}

/** The running server, or null (a record of a dead process counts as none). */
export function readDaemon(): Daemon | null {
  try {
    const d = JSON.parse(fs.readFileSync(daemonFile(), "utf8")) as Daemon;
    process.kill(d.pid, 0);
    return d;
  } catch {
    return null;
  }
}

export function writeDaemon(d: Daemon) {
  fs.mkdirSync(boardHome(), { recursive: true });
  const tmp = `${daemonFile()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, daemonFile());
}

export function clearDaemon(pid: number) {
  try {
    const d = JSON.parse(fs.readFileSync(daemonFile(), "utf8")) as Daemon;
    if (d.pid === pid) fs.rmSync(daemonFile(), { force: true });
  } catch {
    /* already gone */
  }
}

export const canvasOrigin = (slug: string, port: number) => `http://${slug}.localhost:${port}`;
export const filesOrigin = (slug: string, port: number) => `http://${slug}.files.localhost:${port}`;
