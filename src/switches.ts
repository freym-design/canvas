// The switches of this computer (settings.json in the freym home folder): one small file for all projects.
import fs from "node:fs";
import path from "node:path";
import { boardHome } from "./registry.js";
import { PREFERENCE_DEFAULTS, type PreferenceOp } from "./preferences.js";

const file = () => path.join(boardHome(), "settings.json");

/** Every saved switch; an empty object when there is no file, or when it cannot be read. */
export const readSettings = (): Record<string, unknown> => {
  try {
    const s = JSON.parse(fs.readFileSync(file(), "utf8"));
    return s && typeof s === "object" && !Array.isArray(s) ? s : {};
  } catch {
    return {};
  }
};

/** A switch of settings.json; its default when the person has not touched it. */
export function savedSwitch(key: string, op: PreferenceOp): boolean {
  const on = readSettings()[key];
  return typeof on === "boolean" ? on : PREFERENCE_DEFAULTS[op];
}

/** Changes these switches and keeps the others. */
export function writeSettings(patch: Record<string, unknown>) {
  fs.mkdirSync(boardHome(), { recursive: true });
  const tmp = `${file()}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ ...readSettings(), ...patch }, null, 2) + "\n");
  fs.renameSync(tmp, file());
}
