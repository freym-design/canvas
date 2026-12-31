import { useSyncExternalStore } from "react";
import { PREFERENCE_DEFAULTS, type PreferenceOp } from "../src/preferences";
import { PHONE } from "./phone";

type Pref = "gpuCanvas" | "gpuZoom";
const KEYS: Record<Pref, string> = { gpuCanvas: "freym:gpu-canvas", gpuZoom: "freym:gpu-zoom-freeze" };
const mac = typeof window === "undefined" ? undefined : (window as unknown as { __freymMac?: Partial<Record<Pref, boolean>> }).__freymMac;

/** What the address says (for a test); null = nothing. */
function asked(param: string): boolean | null {
  const v = new URLSearchParams(window.location.search).get(param);
  return v === "1" || v === "true" ? true : v === "0" || v === "false" ? false : null;
}

/** False: this Mac did not save it. */
async function save(pref: Pref, on: boolean): Promise<boolean> {
  if (mac) {
    mac[pref] = on;
    const op: PreferenceOp = pref === "gpuCanvas" ? "gpu" : "gpuZoom";
    const r = await fetch("/api/preferences", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ op, on }) }).catch(() => null);
    return Boolean(r?.ok);
  }
  try {
    window.localStorage.setItem(KEYS[pref], on ? "1" : "0");
  } catch {
    /* private mode: it counts until the page closes */
  }
  return true;
}

/** The person's choice; null = never made one. A browser that a program drives (a page's picture, a test) has none: it keeps
 *  the classic canvas, and gives nothing to the Mac. */
function chosen(pref: Pref): boolean | null {
  if (navigator.webdriver) return null;
  const own = mac?.[pref];
  if (typeof own === "boolean") return own;
  // The project list had two switches of its own. They changed no board, so what they saved is no choice.
  if (document.getElementById("root")?.dataset.page === "settings") return null;
  const old = window.localStorage.getItem(KEYS[pref]);
  if (old !== "1" && old !== "0") return null;
  if (mac) void save(pref, old === "1");
  return old === "1";
}

let supportedCache: boolean | null = null;
export function isGpuCanvasSupported(): boolean {
  if (PHONE || typeof window === "undefined" || typeof document === "undefined") return false;
  if (supportedCache !== null) return supportedCache;
  try {
    const c = document.createElement("canvas");
    const gl = c.getContext("webgl2");
    supportedCache = Boolean(gl);
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
  } catch {
    supportedCache = false;
  }
  return supportedCache;
}

function readInitial(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return asked("gpu") ?? chosen("gpuCanvas") ?? (PREFERENCE_DEFAULTS.gpu && !navigator.webdriver);
  } catch {
    return false;
  }
}

function readInitialZoomFreeze(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return asked("gpuFreeze") ?? chosen("gpuZoom") ?? PREFERENCE_DEFAULTS.gpuZoom;
  } catch {
    return false;
  }
}

/** One choice of this page and who draws by it. */
function choice(pref: Pref, first: boolean) {
  let now = first;
  let saved = first;
  const subs = new Set<() => void>();
  const show = (on: boolean) => {
    now = on;
    for (const fn of subs) fn();
  };
  return {
    now: () => now,
    listen: (fn: () => void) => {
      subs.add(fn);
      return () => {
        subs.delete(fn);
      };
    },
    /** The page draws by it at once. False: this Mac did not save it, and the choice before is back. */
    async set(on: boolean): Promise<boolean> {
      if (on === now) return true;
      const saving = save(pref, on);
      show(on);
      const ok = await saving;
      if (ok) saved = on;
      else if (now === on) {
        if (mac) mac[pref] = saved;
        show(saved);
      }
      return ok;
    },
  };
}
const canvas = choice("gpuCanvas", readInitial());
const zoom = choice("gpuZoom", readInitialZoomFreeze());

export const gpuCanvasOn = (): boolean => canvas.now() && isGpuCanvasSupported();
export const setGpuCanvas = (on: boolean) => canvas.set(Boolean(on));
export const gpuZoomFreezeOn = zoom.now;
export const setGpuZoomFreeze = (on: boolean) => zoom.set(Boolean(on));

export const useGpuCanvas = () => useSyncExternalStore(canvas.listen, gpuCanvasOn);
export const useGpuZoomFreeze = () => useSyncExternalStore(zoom.listen, gpuZoomFreezeOn);

if (typeof window !== "undefined") {
  (
    window as unknown as {
      __freymGpu?: {
        on: () => boolean;
        set: (v: boolean) => Promise<boolean>;
        supported: () => boolean;
        zoomFreeze: () => boolean;
        setZoomFreeze: (v: boolean) => Promise<boolean>;
      };
    }
  ).__freymGpu = {
    on: gpuCanvasOn,
    set: setGpuCanvas,
    supported: isGpuCanvasSupported,
    zoomFreeze: gpuZoomFreezeOn,
    setZoomFreeze: setGpuZoomFreeze,
  };
}
