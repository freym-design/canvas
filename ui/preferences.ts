// The switches of App preferences in the canvas: their names, what they show now, and the one way to set them. A switch's row and
// «Reset to defaults» both go through it, so a reset does what the switch does.
import { useEffect, useState } from "react";
import { PREFERENCE_DEFAULTS, type Preferences, type PreferenceOp } from "../src/preferences";
import { isStatic } from "./api";
import { setCanvasDots } from "./dots";
import { isGpuCanvasSupported, setGpuCanvas, setGpuZoomFreeze, useGpuCanvas, useGpuZoomFreeze } from "./gpuCanvas";
import { setPanFull } from "./pan";

/** What the server answers at /api/preferences. */
export type SavedPreferences = { version: string; panFull: boolean; canvasDots: boolean };

export const PREFERENCE_NAMES: Record<PreferenceOp, string> = {
  pan: "Pan at full speed",
  dots: "Canvas dots",
  gpu: "GPU Canvas",
  gpuZoom: "Smoother zoom",
};

/** Reads the switches of this computer, or sets one of them first. The canvas follows each answer at once; null = no answer. */
export async function askPreferences(change?: { op: PreferenceOp; on: boolean }): Promise<SavedPreferences | null> {
  if (isStatic) return null;
  const r = await fetch("/api/preferences", change ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(change) } : undefined).catch(() => null);
  const j = r?.ok ? ((await r.json().catch(() => null)) as Partial<SavedPreferences> | null) : null;
  if (!j) return null;
  const now = { version: String(j.version ?? ""), panFull: j.panFull ?? PREFERENCE_DEFAULTS.pan, canvasDots: j.canvasDots ?? PREFERENCE_DEFAULTS.dots };
  setPanFull(now.panFull);
  setCanvasDots(now.canvasDots);
  return now;
}

/** Sets one switch. False: it is not saved, and the switch stays as it was. */
export async function savePreference(op: PreferenceOp, on: boolean, setInfo: (v: SavedPreferences) => void): Promise<boolean> {
  if (op === "gpu") return setGpuCanvas(on);
  if (op === "gpuZoom") return setGpuZoomFreeze(on);
  const v = await askPreferences({ op, on });
  if (v) setInfo(v);
  return Boolean(v);
}

/** What each switch shows now; null = the server gave no answer yet. */
export function usePreferences(): [Preferences, SavedPreferences | null, (v: SavedPreferences) => void] {
  const [info, setInfo] = useState<SavedPreferences | null>(null);
  const gpu = useGpuCanvas();
  const gpuZoom = useGpuZoomFreeze();
  useEffect(() => {
    let on = true;
    void askPreferences().then((v) => on && v && setInfo(v));
    return () => void (on = false);
  }, []);
  return [{ ...(info ? { pan: info.panFull, dots: info.canvasDots } : {}), ...(isGpuCanvasSupported() ? { gpu, gpuZoom } : {}) }, info, setInfo];
}
