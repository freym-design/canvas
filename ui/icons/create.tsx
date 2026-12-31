// One factory for every icon (Apache-2.0, see LICENSE.txt). The props: size, variant,
// animate, title, sound, volume, onPlay. No engine: a small CSS motion plays when the
// icon's button is hovered (animate "hover", the default), pressed ("click") or the icon mounts
// ("mount"); "none" never moves. Outline only: any variant draws the outline.
import { createElement, forwardRef, useCallback, useEffect, useImperativeHandle, useRef } from "react";
import type { ForwardRefExoticComponent, RefAttributes, SVGProps } from "react";
import { SHAPES } from "./shapes";
import "./icons.css";

export type IconVariant = "outline" | "solid" | "duotone" | "glass";
export type IconAnimate = "hover" | "click" | "mount" | "none" | false;

export interface IconProps extends Omit<SVGProps<SVGSVGElement>, "ref" | "onPlay"> {
  /** Drawn as outline whatever it says. */
  variant?: IconVariant;
  /** Width and height; default 24. */
  size?: number | string;
  /** What plays the motion: hover (default, also keyboard focus), click, mount or none. */
  animate?: IconAnimate;
  /** Not used: the icons make no sound. */
  sound?: boolean;
  volume?: number;
  /** Accessible name. Without it the icon is hidden from screen readers. */
  title?: string;
  onPlay?: () => void;
}

export interface IconHandle {
  play(): void;
  stop(): void;
  readonly element: SVGSVGElement | null;
}

export type IconComponent = ForwardRefExoticComponent<IconProps & RefAttributes<IconHandle>> & { iconName: string };

const TRIGGER = "button, a, [role='button'], label";

export function createIcon(name: string, displayName: string): IconComponent {
  const shapes = SHAPES[name];
  if (!shapes) throw new Error(`No drawing for the icon ${name}`);
  const children = shapes.map(([tag, attrs], i) => createElement(tag, { key: i, ...attrs }));
  const Icon = forwardRef<IconHandle, IconProps>(function Icon(props, ref) {
    const { variant: _variant, size = 24, animate = "hover", sound: _sound, volume: _volume, title, onPlay, className, ...rest } = props;
    const svgRef = useRef<SVGSVGElement | null>(null);
    const onPlayRef = useRef(onPlay);
    onPlayRef.current = onPlay;
    const play = useCallback(() => {
      const el = svgRef.current;
      if (!el) return;
      el.removeAttribute("data-play");
      void el.getBoundingClientRect(); // restart the animation
      el.setAttribute("data-play", "");
      onPlayRef.current?.();
    }, []);
    const stop = useCallback(() => svgRef.current?.removeAttribute("data-play"), []);
    useImperativeHandle(ref, () => ({ play, stop, get element() { return svgRef.current; } }), [play, stop]);
    useEffect(() => {
      const el = svgRef.current;
      if (!el) return;
      const done = () => el.removeAttribute("data-play");
      el.addEventListener("animationend", done);
      let off = () => {};
      if (animate === "mount") play();
      if (animate === "click") {
        const target = (el.closest(TRIGGER) as HTMLElement | null) ?? el;
        target.addEventListener("click", play);
        off = () => target.removeEventListener("click", play);
      }
      return () => { el.removeEventListener("animationend", done); off(); };
    }, [animate, play]);
    return createElement(
      "svg",
      {
        xmlns: "http://www.w3.org/2000/svg",
        width: size,
        height: size,
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        strokeWidth: 1.5,
        strokeLinecap: "round",
        strokeLinejoin: "round",
        className: className ? `fi-icon ${className}` : "fi-icon",
        "data-icon": name,
        "data-animate": animate === false ? "none" : animate,
        ...(title ? { role: "img", "aria-label": title } : { "aria-hidden": true }),
        ...rest,
        ref: svgRef,
      },
      title ? createElement("title", null, title) : null,
      children,
    );
  }) as IconComponent;
  Icon.displayName = displayName;
  Icon.iconName = name;
  return Icon;
}
