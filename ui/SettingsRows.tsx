// The rows of a settings node (ui/SettingsNode.tsx), apart from the canvas: pure React with no
// canvas module (React Flow, the board's API), so the board server draws the same rows by SSR for a comment's
// pictures.
import { useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent as RPointerEvent } from "react";
import { fmtValue, snap, type Decl, type Param, type Value } from "../src/settings";

/** Our own outline icons (14 px, 1.5 px lines; no icon set). */
export const svg = (d: string, size = 14) => (
  <svg width={size} height={size} viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d={d} />
  </svg>
);
export const RESET = "M3.2 7.5a3.9 3.9 0 1 0 1.1-3.6M4 1.7v2.4h2.4";
export const PIN = "M8.3 2.2l3.5 3.5M10.9 4.8L8.5 7.2l.8 2.2L4.6 4.7l2.2.8 2.4-2.4M6.9 7.1L2.5 11.5";
const CHOICE_ICONS: Record<string, string> = {
  left: "M2 3.5h10M2 7h6M2 10.5h8",
  center: "M2 3.5h10M4 7h6M3 10.5h8",
  centre: "M2 3.5h10M4 7h6M3 10.5h8",
  right: "M2 3.5h10M6 7h6M4 10.5h8",
  justify: "M2 3.5h10M2 7h10M2 10.5h10",
};

/** The values that differ from the page's defaults (the ones the board keeps). */
export function changedOf(decl: Decl | null, values: Record<string, Value>): Record<string, Value> {
  if (!decl) return values;
  const out: Record<string, Value> = {};
  for (const [k, v] of Object.entries(values)) if (decl.params[k] && decl.params[k].default !== v) out[k] = v;
  return out;
}

/** The same for a settings node with several pages: a value that is not the default of one of them. */
export const changedOfAll = (decls: Decl[], values: Record<string, Value>): Record<string, Value> =>
  decls.length ? Object.assign({}, ...decls.map((d) => changedOf(d, values))) : values;

/** Option words are Paper Mono 11 px (6.67 px a letter, measured); a name is Inter 12 px (≤ 6.2 px a letter on
 *  average). A choice pill adds 16 px of padding, the group 2 px between pills and around them. */
const OPT_EM = 6.7;
const NAME_EM = 6.4;
const optWidth = (o: string | number) => (CHOICE_ICONS[String(o)] ? 34 : Math.max(30, String(o).length * OPT_EM + 16));
/** The room for a row's words and control: the node's width less the card's padding (24) and a name's
 *  10 px inset (the group title's edge, a slider name's place; ↺ overlays on hover with no permanent gutter). */
export const rowWidth = (nodeW: number) => nodeW - 34;

/** Does a choice fit on one line beside its name? Else its options take the next line, in equal columns
 *. */
export function choiceInline(p: Param, rowW: number): boolean {
  const opts = p.options ?? [];
  const seg = 4 + opts.reduce<number>((w, o) => w + optWidth(o), 0) + 2 * (opts.length - 1);
  return p.label.length * NAME_EM + 12 + seg <= rowW;
}

/** The thumb's travel stops this far from the track's ends: the rounded corners (8 px) would clip it. */
const INSET = 8;
/** A slider's name is Inter 12 px, its value Paper Mono 12 px (7.3 px a letter): the first draw's guess of where
 *  the words end (and the frozen copy's); the browser then measures them. */
const VAL_EM = 7.3;
/** The thumb hides this close to a word: it never crosses a name or a value (the fill's edge still shows where it is). */
const CLEAR = 4;

type Words = { w: number; name: number; val: number };

function Slider({ p, v, on, onActive, rowW }: { p: Param; v: number; on: (v: number) => void; onActive: (a: boolean) => void; rowW: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const nameRef = useRef<HTMLSpanElement>(null);
  const valRef = useRef<HTMLSpanElement>(null);
  const min = p.min ?? 0;
  const max = p.max ?? 100;
  const text = fmtValue(p, v);
  // Where the name ends and the value starts, in the track (its own px, so the board's zoom does not matter).
  const trackW = rowW + 10;
  const [words, setWords] = useState<Words | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const read = () => {
      const n = nameRef.current;
      const val = valRef.current;
      if (!n || !val || !el.offsetWidth) return;
      const next = { w: el.offsetWidth, name: n.offsetLeft + n.offsetWidth, val: val.offsetLeft };
      setWords((cur) => (cur && cur.w === next.w && cur.name === next.name && cur.val === next.val ? cur : next));
    };
    read();
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [text, p.label]);
  const at = (x: number) => {
    const r = ref.current!.getBoundingClientRect();
    // The same inset as the thumb (the board's zoom scales the rect: INSET is CSS px, so scale it too).
    const k = r.width / (ref.current!.offsetWidth || r.width);
    return snap(p, min + Math.min(1, Math.max(0, (x - r.left - INSET * k) / (r.width - 2 * INSET * k))) * (max - min));
  };
  const down = (e: RPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    onActive(true);
    on(at(e.clientX));
  };
  const t = Math.min(1, Math.max(0, (v - min) / (max - min)));
  const pos = `calc(${INSET}px + ${t} * (100% - ${2 * INSET}px))`;
  const wd = words ?? { w: trackW, name: 10 + p.label.length * NAME_EM, val: trackW - 10 - text.length * VAL_EM };
  const x = INSET + t * (wd.w - 2 * INSET);
  const overWords = (x > 10 - CLEAR && x < wd.name + CLEAR) || (x > wd.val - CLEAR && x < wd.w - 10 + CLEAR);
  return (
    <div
      ref={ref}
      className="bd-s-track nodrag nopan"
      role="slider"
      aria-label={p.label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={v}
      onPointerDown={down}
      onPointerMove={(e) => e.currentTarget.hasPointerCapture(e.pointerId) && on(at(e.clientX))}
      onPointerUp={() => onActive(false)}
      onPointerCancel={() => onActive(false)}
    >
      <div className="bd-s-fill" style={{ width: pos }} />
      {/* the thumb line, as the user's look B; it steps aside (hides) while it would cross the name or the value */}
      <div className={`bd-s-thumb${overWords ? " hidden" : ""}`} style={{ left: pos }} />
      <span ref={nameRef} className="bd-s-name">
        {p.label}
      </span>
      <span ref={valRef} className="bd-s-val">
        {text}
      </span>
    </div>
  );
}

function Row({ k, p, v, changed, back, onSet, onReset, active, onActive, rowW }: { k: string; p: Param; v: Value; changed: boolean; back?: Value; onSet: (k: string, v: Value) => void; onReset: (k: string) => void; active: boolean; onActive: (k: string | null) => void; rowW: number }) {
  // The name in its own box: it wraps onto a second line rather than under a control.
  const label = <span className="bd-s-label">{p.label}</span>;
  let body;
  if (p.type === "range") body = <Slider p={p} v={Number(v)} on={(x) => onSet(k, x)} onActive={(a) => onActive(a ? k : null)} rowW={rowW} />;
  else if (p.type === "toggle")
    body = (
      <button className="bd-s-plain bd-s-line nodrag nopan" role="switch" aria-checked={Boolean(v)} onClick={() => onSet(k, !v)}>
        {label}
        <span className={`bd-s-switch${v ? " on" : ""}`}>{v ? "on" : "off"}</span>
      </button>
    );
  else if (p.type === "select") {
    // The choices stay beside the name while they fit; else they take the next line, the whole width, in
    // equal columns as wide as the longest option (as many as fit; one per line for long ones). A choice
    // never breaks inside its own pill. If the guess says "fits" and it does not, the row still wraps.
    const inline = choiceInline(p, rowW);
    const longest = Math.max(...(p.options ?? []).map((o) => (CHOICE_ICONS[String(o)] ? 3 : String(o).length)));
    body = (
      <div className={`bd-s-plain bd-s-choice${inline ? "" : " stacked"}`}>
        {label}
        <span className="bd-s-seg nodrag nopan" style={inline ? undefined : ({ "--opt": `${longest}ch` } as CSSProperties)}>
          {(p.options ?? []).map((o) => {
            const icon = CHOICE_ICONS[String(o)];
            return (
              <button key={String(o)} className={`${icon ? "ico" : ""}${o === v ? " on" : ""}`} title={String(o)} aria-label={String(o)} aria-pressed={o === v} onClick={() => onSet(k, o)}>
                {icon ? svg(icon) : String(o)}
              </button>
            );
          })}
        </span>
      </div>
    );
  } else
    body = (
      <div className="bd-s-plain bd-s-line">
        {label}
        <label className="bd-s-colour nodrag nopan">
          <i style={{ background: String(v) }} />
          <span>{String(v)}</span>
          <input type="color" value={String(v)} onChange={(e) => onSet(k, e.target.value)} aria-label={p.label} />
        </label>
      </div>
    );
  return (
    <div className={`bd-s-row${changed ? " changed" : ""}${active ? " active" : ""}`} data-k={k}>
      {body}
      {p.type !== "toggle" && (
        <button className="bd-s-reset nodrag nopan" title={back === undefined ? `Back to the page's ${fmtValue(p, p.default)}` : `Back to the shared ${fmtValue(p, back)}`} aria-label="Reset" onClick={() => onReset(k)}>
          {svg(RESET, 12)}
        </button>
      )}
    </div>
  );
}

/**
 * The rows of a declaration, grouped as the page groups them (pure: the mounted test draws it). `base` (a shared
 * copy): the owner's values; a row is «changed» (its ↺) against them, not against the page's defaults.
 */
export function SettingsRows({ decl, values, onSet, onReset, active, onActive, width = 288, base }: { decl: Decl; values: Record<string, Value>; onSet: (k: string, v: Value) => void; onReset: (k: string) => void; active: string | null; onActive: (k: string | null) => void; width?: number; base?: Record<string, Value> }) {
  const rowW = rowWidth(width);
  const groups = new Map<string, string[]>();
  for (const k of Object.keys(decl.params)) {
    const g = decl.params[k].group ?? "";
    groups.set(g, [...(groups.get(g) ?? []), k]);
  }
  return (
    <div className="bd-s-rows">
      {[...groups].map(([g, keys]) => (
        <div className="bd-s-group" key={g}>
          {g && <div className="bd-s-gname">{g}</div>}
          {keys.map((k) => {
            const p = decl.params[k];
            const v = k in values ? values[k] : p.default;
            const back = base ? (k in base ? base[k] : p.default) : undefined;
            return <Row key={k} k={k} p={p} v={v} changed={v !== (back === undefined ? p.default : back)} back={back} onSet={onSet} onReset={onReset} active={active === k} onActive={onActive} rowW={rowW} />;
          })}
        </div>
      ))}
    </div>
  );
}
