import { useLayoutEffect, useRef, useState } from "react";

export const ROLL_MS = 300;

export function Roll({ n }: { n: number }) {
  const box = useRef<HTMLSpanElement>(null);
  const prev = useRef(n);
  const [old, setOld] = useState<number | null>(null);
  // Before paint: the old number joins the new one, so the roll starts with no flash of the new one.
  useLayoutEffect(() => {
    const p = prev.current;
    prev.current = n;
    if (n > p && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) setOld(p);
  }, [n]);
  useLayoutEffect(() => {
    const kids = box.current?.children;
    if (old === null || !kids || kids.length < 2) return;
    const out = (kids[0] as HTMLElement).animate([{ transform: "none" }, { transform: "translateY(110%)" }], { duration: ROLL_MS - 40, easing: "ease-in", fill: "forwards" });
    const into = (kids[1] as HTMLElement).animate([{ transform: "translateY(-110%)" }, { transform: "translateY(12%)", offset: 0.8 }, { transform: "none" }], { duration: ROLL_MS, easing: "ease-out" });
    into.onfinish = () => setOld(null);
    return () => {
      out.cancel();
      into.cancel();
    };
  }, [old]);
  return (
    <span ref={box} className="bd-roll">
      {old !== null && <span key={`o${old}`}>{old}</span>}
      <span key={`n${n}`}>{n}</span>
    </span>
  );
}
