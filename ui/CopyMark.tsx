import { useEffect, useRef, useState, type CSSProperties } from "react";
import { copyText } from "./clip";

const BURST = ([
  [-172, 7, 20],
  [-138, 8, 0],
  [-104, 6, 30],
  [-77, 9, 10],
  [-45, 7, 0],
  [-13, 9, 25],
  [15, 6, 35],
] as const).map(([a, l, d]) => {
  const t = (a * Math.PI) / 180;
  return { a, l, d, r: Math.round(Math.hypot(21 * Math.cos(t), 12 * Math.sin(t))) };
});
const BURST_MS = 450 + 35;

export type CopyMarkState = {
  /** When «copied» shows (0 = «copy»). */
  copied: number;
  /** A burst of strokes round the word (its key, its middle in px). */
  burst: { n: number; x: number } | null;
  mark: React.RefObject<HTMLSpanElement>;
  /** The press: copy, then the burst and «copied». */
  copy: () => void;
};

/** The state of one «copy» key that copies `text`. */
export function useCopyMark(text: string): CopyMarkState {
  const [copied, setCopied] = useState(0);
  const [burst, setBurst] = useState<{ n: number; x: number } | null>(null);
  const mark = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(0), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  useEffect(() => {
    if (!burst) return;
    // Then the word turns to «copied» (wider: before, the right strokes touched it); the strokes go when faded.
    const word = setTimeout(() => setCopied(Date.now()), 380);
    const gone = setTimeout(() => setBurst(null), BURST_MS + 50);
    return () => {
      clearTimeout(word);
      clearTimeout(gone);
    };
  }, [burst]);
  const copy = () =>
    void copyText(text).then((ok) => {
      if (!ok) return;
      // No motion: only «copied».
      if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return setCopied(Date.now());
      // The middle of «copy» as it is now: «copied» is wider, the burst stays where it began.
      setBurst((b) => ({ n: (b?.n ?? 0) + 1, x: (mark.current?.offsetWidth ?? 34) / 2 }));
    });
  return { copied, burst, mark, copy };
}

/** The hand-written word and its strokes; the press belongs to the button around it. */
export function CopyMark({ state, className }: { state: CopyMarkState; className?: string }) {
  const { copied, burst, mark } = state;
  return (
    <span ref={mark} className={`bd-task-copy-mark${className ? ` ${className}` : ""}`} aria-hidden="true">
      {copied ? "copied" : "copy"}
      {burst && (
        <span key={burst.n} className="bd-task-burst" style={{ left: burst.x }}>
          {BURST.map((b, i) => (
            <i key={i} style={{ "--a": `${b.a}deg`, "--l": `${b.l}px`, "--r": `${b.r}px`, "--d": `${b.d}ms` } as CSSProperties} />
          ))}
        </span>
      )}
    </span>
  );
}
