// «GPU Canvas» and «Smoother zoom» (App preferences): one choice for this Mac. each board kept its own in
// localStorage, and each project has its own address, so a choice counted for one project. None = the person never chose: the
// canvas takes its default (ui/gpuCanvas.ts), or gives the choice that this browser still has from before.
import { readSettings, writeSettings } from "./switches.js";

export type GpuPrefs = { gpuCanvas?: boolean; gpuZoom?: boolean };
export function gpuPrefs(): GpuPrefs {
  const { gpuCanvas, gpuZoom } = readSettings();
  return { ...(typeof gpuCanvas === "boolean" ? { gpuCanvas } : {}), ...(typeof gpuZoom === "boolean" ? { gpuZoom } : {}) };
}
export const setGpuPrefs = (p: GpuPrefs) => writeSettings(p);
