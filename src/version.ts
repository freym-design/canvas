// What this board is: its version (package.json), its build (a hash of the built code, which
// also decides when the background server is replaced) and, for a release, the commit it was
// made from (dist/release.json, written by scripts/release.mjs). A git checkout (the developer's
// `npm link`) is not a release: it never updates itself and shows no update notice.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BUILD } from "./registry.js";

/** The package folder: dist/, ui-dist/, skills/, package.json. */
export const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function pkgVersion(): string {
  try {
    return String(JSON.parse(fs.readFileSync(path.join(PKG_ROOT, "package.json"), "utf8")).version ?? "0.0.0");
  } catch {
    return "0.0.0";
  }
}

export const isCheckout = () => fs.existsSync(path.join(PKG_ROOT, ".git")) || !fs.existsSync(path.join(PKG_ROOT, "dist", "release.json"));

/** The open-source copy from npm. Only `scripts/oss-export.mjs --npm` gives the package this name: npm refuses «freym» (too near to «fresh»). */
export const NPM_NAME = "freym-design";
export const NPM_UPDATE = `npm install -g ${NPM_NAME}@latest`;
/** It is a source build for `isCheckout` (it never updates itself to a release of freym.design), but npm updates it, not git. */
export function isNpmCopy(root = PKG_ROOT): boolean {
  if (fs.existsSync(path.join(root, ".git"))) return false;
  try {
    return JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).name === NPM_NAME;
  } catch {
    return false;
  }
}

export type ReleaseInfo = { version: string; commit: string; date: string };
export function releaseInfo(): ReleaseInfo | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, "dist", "release.json"), "utf8"));
  } catch {
    return null;
  }
}

export function versionInfo() {
  const r = releaseInfo();
  return { version: pkgVersion(), build: BUILD, commit: r?.commit ?? null, date: r?.date ?? null, checkout: isCheckout(), ...(isNpmCopy() ? { npm: NPM_NAME } : {}), path: PKG_ROOT };
}

export function versionLine(): string {
  const v = versionInfo();
  const home = process.env.HOME ?? "";
  const where = v.npm ? `open source, from npm (${v.npm})` : v.checkout ? `a git checkout at ${home && v.path.startsWith(home) ? "~" + v.path.slice(home.length) : v.path} (not a release)` : v.commit ? `release, commit ${v.commit.slice(0, 7)}, ${v.date?.slice(0, 10)}` : "installed";
  return `freym ${v.version} · build ${v.build} · ${where}`;
}

/** What to do when built files are missing: a checkout builds, an installed copy reinstalls. */
export const rebuildHint = () => (isNpmCopy() ? `install freym again: \`${NPM_UPDATE}\`` : isCheckout() ? "run `npm run build` in the board repo" : "install freym again: `freym update`");
