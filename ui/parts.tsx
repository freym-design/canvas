import { forwardRef, type AnchorHTMLAttributes, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactElement, type Ref } from "react";

const cx = (...names: (string | false | null | undefined)[]) => names.filter(Boolean).join(" ");

type ButtonAttrs = ButtonHTMLAttributes<HTMLButtonElement> & { ref?: Ref<HTMLButtonElement>; href?: undefined };
type LinkAttrs = AnchorHTMLAttributes<HTMLAnchorElement> & { ref?: Ref<HTMLAnchorElement>; href: string };
/** With `href` in its props a part is a link: the same look, the right element. */
type Press = ButtonAttrs | LinkAttrs;

/** React 18 gives a function component no `ref` (it is lost with no error), so each part is made here: `ref` is one of its props as on an element. */
function part<P extends { ref?: unknown }>(name: string, draw: (props: P) => ReactElement) {
  const Part = forwardRef<unknown, object>((props, ref) => draw({ ...props, ref } as unknown as P));
  Part.displayName = name;
  return Part as unknown as (props: P) => ReactElement;
}

const el = ({ className, ...rest }: Press) =>
  "href" in rest ? <a className={className} {...(rest as LinkAttrs)} /> : <button type="button" className={className} {...(rest as ButtonAttrs)} />;

/** Where the button stands gives its shape: a pill on the canvas (28 px), a row of Settings (28 px, 8 px corners), a main action (40 px). */
const LOOKS = { pill: "bd-ag-btn", row: "bd-kit-btn", main: "bd-action-btn" } as const;
type Tone = "primary" | "quiet" | "danger" | "sure" | "soft";

/** A button with a word. `tone`: primary = the black one of its group, quiet = no border, danger = it takes something away, sure = the second
 *  step of a question, soft = the white main action. */
export const Button = part("Button", ({ look = "pill", tone, className, ...rest }: Press & { look?: keyof typeof LOOKS; tone?: Tone | false }) =>
  el({ ...rest, className: cx(LOOKS[look], tone, className) }),
);

/** A round button with an icon alone, so it always has a name. `title` is the tip; without one the name is the tip too. */
export const IconButton = part("IconButton", ({ label, title, on, className, ...rest }: Press & { label: string; on?: boolean }) =>
  el({ "aria-label": label, title: title ?? label, ...rest, className: cx("bd-icon", className, on && "on") }),
);

/** A small thing to press in a row of others: a node, a subagent's work. */
export const Chip = part("Chip", ({ className, ...rest }: Press) => el({ ...rest, className: cx("bd-ag-chip", className) }));

/** One of a `role="tablist"`. */
export const Tab = part("Tab", ({ on, className, ...rest }: ButtonAttrs & { on: boolean }) =>
  el({ role: "tab", "aria-selected": on, ...rest, className: cx("bd-ag-tab", on && "on", className) }),
);

/** One line of text, 28 px. */
export const Field = part("Field", ({ className, ...rest }: InputHTMLAttributes<HTMLInputElement> & { ref?: Ref<HTMLInputElement> }) => (
  <input {...rest} className={cx("bd-kit-search", className)} />
));

/** On or off, at once: a thing that needs a «Save» is not a switch. */
export const Switch = part("Switch", ({ on, label, className, ...rest }: Omit<ButtonAttrs, "aria-checked" | "role"> & { on: boolean; label: string }) =>
  el({ ...rest, role: "switch", "aria-checked": on, "aria-label": label, className: cx("bd-switch", on && "on", className) }),
);
