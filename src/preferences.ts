// The switches of App preferences, and what each one is until the person touches it. This is the one list: the server's
// answer, the canvas and «Reset to defaults» read it. No imports: the canvas bundles this file.

/** The name of each switch in `POST /api/preferences`. */
export type PreferenceOp = "pan" | "dots" | "gpu" | "gpuZoom";

/** In the order of the page. */
export const PREFERENCE_DEFAULTS: Record<PreferenceOp, boolean> = {
  pan: false,
  dots: true,
  gpu: true, // a browser that a program drives keeps the classic canvas
  gpuZoom: false,
};

/** What the switches show now. A missing one is not on this page: there is no graphics card for the canvas. */
export type Preferences = Partial<Record<PreferenceOp, boolean>>;
export const opsOf = (p: Preferences) => (Object.keys(PREFERENCE_DEFAULTS) as PreferenceOp[]).filter((op) => typeof p[op] === "boolean");

/** The switches that «Reset to defaults» changes, each with its new value. None: there is nothing to reset. */
export function resetChanges(now: Preferences): Preferences {
  const to = opsOf(now).filter((op) => now[op] !== PREFERENCE_DEFAULTS[op]);
  return Object.fromEntries(to.map((op) => [op, PREFERENCE_DEFAULTS[op]]));
}
