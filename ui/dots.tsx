import { useEffect, useRef, useSyncExternalStore } from "react";
import { useStoreApi } from "@xyflow/react";

const BASE_GAP = 24;
const MIN_GAP = 16;

let enabled = false;
const subs = new Set<() => void>();

export const canvasDotsOn = () => enabled;

export function setCanvasDots(on: boolean) {
  if (on === enabled) return;
  enabled = on;
  for (const f of subs) f();
}

const listen = (f: () => void) => {
  subs.add(f);
  return () => void subs.delete(f);
};
export const useCanvasDots = () => useSyncExternalStore(listen, canvasDotsOn);

const mod = (n: number, m: number) => ((n % m) + m) % m;

/** Screen-space tile size and origin offset for viewport transform (x, y, z). All dots keep one uniform color. */
export function dotGridMetrics(x: number, y: number, z: number) {
  const safeZ = z > 0 ? z : 1;
  const raw = BASE_GAP * safeZ;
  const exp = Math.floor(Math.log2(raw / MIN_GAP));
  const gap = raw / Math.pow(2, exp);
  const tile = gap * 2;
  const ox = mod(x - gap / 2, tile);
  const oy = mod(y - gap / 2, tile);
  return { gap, tile, subPct: 100, ox, oy };
}

function CanvasDotsLayer() {
  const store = useStoreApi();
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let lastX = NaN;
    let lastY = NaN;
    let lastZ = -1;
    const write = (x: number, y: number, z: number) => {
      if (x === lastX && y === lastY && z === lastZ) return;
      const zoomChanged = z !== lastZ;
      lastX = x;
      lastY = y;
      lastZ = z;
      const { tile, ox, oy } = dotGridMetrics(x, y, z);
      el.style.backgroundPosition = `${ox.toFixed(2)}px ${oy.toFixed(2)}px`;
      if (zoomChanged) {
        const s = `${tile.toFixed(2)}px`;
        el.style.backgroundSize = `${s} ${s}`;
      }
    };
    const [x0, y0, z0] = store.getState().transform;
    write(x0, y0, z0);
    return store.subscribe((s) => write(s.transform[0], s.transform[1], s.transform[2]));
  }, [store]);

  return <div ref={ref} className="bd-canvas-dots" aria-hidden="true" />;
}

/** Renders nothing (zero DOM, zero store listener) when the setting is off. */
export function CanvasDots() {
  return useCanvasDots() ? <CanvasDotsLayer /> : null;
}
