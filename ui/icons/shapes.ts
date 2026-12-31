// The drawings of the icons (Apache-2.0, see LICENSE.txt), on a 24-unit grid: stroke 1.5, round caps and joins,
// currentColor, outline only. Each icon is a list of plain SVG elements [tag, attributes]; create.tsx makes the components.
// Loop and Note keep the paths freym drew for its pen (2026-12-01) and its Note tool (2026-12-06).

import { SETTINGS_HEXAGON } from "./settings-hexagon";

export type Shape = [tag: "path" | "circle" | "rect" | "line" | "polyline", attrs: Record<string, string | number>];

/** Filled, no stroke (the dots of More). */
const DOT = { fill: "currentColor", stroke: "none" };

export const SHAPES: Record<string, Shape[]> = {
  add: [["path", { d: "M12 3.5V20.5M3.5 12H20.5" }]],
  "arrow-clockwise": [
    ["path", { d: "M19.97 14.14A8.25 8.25 0 1 1 19.14 7.88" }],
    ["path", { d: "M20.05 4.49L19.14 7.88L15.76 6.97" }],
  ],
  "arrow-reply": [
    ["path", { d: "M4 9H12.5C16.9 9 20.25 12.1 20.25 16.5V19.5" }],
    ["path", { d: "M8.25 4.75L4 9L8.25 13.25" }],
  ],
  "arrow-undo": [
    ["path", { d: "M4 8.5H14.25C17.45 8.5 20 11.05 20 14.25C20 17.45 17.45 20 14.25 20H9" }],
    ["path", { d: "M8.25 4.25L4 8.5L8.25 12.75" }],
  ],
  book: [
    ["path", { d: "M5 5.75A2.5 2.5 0 0 1 7.5 3.25H19V20.75H7.5A2.5 2.5 0 0 1 5 18.25Z" }],
    ["path", { d: "M5 18.25A2.5 2.5 0 0 1 7.5 15.75H19" }],
    ["path", { d: "M9 7.5H15" }],
  ],
  checkmark: [["path", { d: "M4 12.5L9.25 17.75L20 6.5" }]],
  "chevron-right": [["path", { d: "M9 4.75L16.25 12L9 19.25" }]],
  clock: [
    ["circle", { cx: 12, cy: 12, r: 9 }],
    ["path", { d: "M12 7V12.25L15.25 14.25" }],
  ],
  cloud: [["path", { d: "M6.9 18.3h10.65a4.2 4.2 0 0 0 .53-8.37 5.85 5.85 0 0 0-11.33-1.62A3.9 3.9 0 0 0 6.9 18.3Z" }]],
  comment: [
    [
      "path",
      {
        d: "M6.25 3.75H17.75A3.25 3.25 0 0 1 21 7V13.5A3.25 3.25 0 0 1 17.75 16.75H11.5L7.25 20.25V16.75H6.25A3.25 3.25 0 0 1 3 13.5V7A3.25 3.25 0 0 1 6.25 3.75Z",
      },
    ],
  ],
  cursor: [["path", { d: "M3.75 3.75L20 10L13 13L10 20Z" }]],
  delete: [
    ["path", { d: "M4 6.5H20" }],
    ["path", { d: "M9 6.5V5A1.75 1.75 0 0 1 10.75 3.25H13.25A1.75 1.75 0 0 1 15 5V6.5" }],
    ["path", { d: "M6 6.5L6.9 18.6A2.5 2.5 0 0 0 9.4 21H14.6A2.5 2.5 0 0 0 17.1 18.6L18 6.5" }],
    ["path", { d: "M10.25 10.5V17M13.75 10.5V17" }],
  ],
  dismiss: [["path", { d: "M4.75 4.75L19.25 19.25M19.25 4.75L4.75 19.25" }]],
  flash: [["path", { d: "M13.5 3L5.5 13.25H11.5L10.5 21L18.5 10.75H12.5Z" }]],
  folder: [
    ["path", { d: "M3.25 7.25A2.5 2.5 0 0 1 5.75 4.75H8.9C9.6 4.75 10.2 5.05 10.65 5.55L11.9 7H18.25A2.5 2.5 0 0 1 20.75 9.5V16.75A2.5 2.5 0 0 1 18.25 19.25H5.75A2.5 2.5 0 0 1 3.25 16.75Z" }],
  ],
  home: [
    ["path", { d: "M3.75 10.25L12 3.75L20.25 10.25V19A2 2 0 0 1 18.25 21H5.75A2 2 0 0 1 3.75 19Z" }],
    ["path", { d: "M9.75 21V15.75A2.25 2.25 0 0 1 14.25 15.75V21" }],
  ],
  image: [
    ["rect", { x: 3.25, y: 3.25, width: 17.5, height: 17.5, rx: 3 }],
    ["circle", { cx: 15.5, cy: 8.5, r: 1.75 }],
    ["path", { d: "M3.5 16.5L8.25 11.75L13.75 17.25L15.75 15.25L19.75 19.25" }],
  ],
  key: [
    ["circle", { cx: 8, cy: 16, r: 4.25 }],
    ["path", { d: "M11 13L19.75 4.25" }],
    ["path", { d: "M16.25 7.75L19.25 10.75" }],
  ],
  laptop: [
    ["path", { d: "M4.75 6.75A2 2 0 0 1 6.75 4.75H17.25A2 2 0 0 1 19.25 6.75V15.25H4.75Z" }],
    ["path", { d: "M2.75 18.75H21.25" }],
  ],
  link: [
    ["rect", { x: 1.75, y: 8.75, width: 11.5, height: 6.5, rx: 3.25, transform: "rotate(-45 12 12)" }],
    ["rect", { x: 10.75, y: 8.75, width: 11.5, height: 6.5, rx: 3.25, transform: "rotate(-45 12 12)" }],
  ],
  more: [
    ["circle", { cx: 5, cy: 12, r: 1.5, ...DOT }],
    ["circle", { cx: 12, cy: 12, r: 1.5, ...DOT }],
    ["circle", { cx: 19, cy: 12, r: 1.5, ...DOT }],
  ],
  open: [
    ["path", { d: "M10.5 5H7A3 3 0 0 0 4 8V17A3 3 0 0 0 7 20H16A3 3 0 0 0 19 17V13.5" }],
    ["path", { d: "M12 12L20 4M14.5 4H20V9.5" }],
  ],
  options: [
    ["path", { d: "M3 7H6M11 7H21M3 17H13M18 17H21" }],
    ["circle", { cx: 8.5, cy: 7, r: 2.5 }],
    ["circle", { cx: 15.5, cy: 17, r: 2.5 }],
  ],
  pen: [
    ["path", { d: "M20.02 7.52L8.77 18.77L4 20L5.23 15.23L16.48 3.98A2.5 2.5 0 0 1 20.02 7.52Z" }],
    ["path", { d: "M14.33 6.13L17.87 9.67" }],
  ],
  "puzzle-piece": [
    ["path", { d: "M4 8.5H8.25V7.25A2.25 2.25 0 0 1 12.75 7.25V8.5H16.5V12.25H17.5A2.25 2.25 0 0 1 17.5 16.75H16.5V20.5H4Z" }],
  ],
  receipt: [
    ["path", { d: "M5.5 3.5H18.5V20.5L16.33 18.9L14.17 20.5L12 18.9L9.83 20.5L7.67 18.9L5.5 20.5Z" }],
    ["path", { d: "M9 8.25H15M9 12H13" }],
  ],
  "rectangle-landscape": [["rect", { x: 3, y: 5.5, width: 18, height: 13, rx: 3 }]],
  "select-object": [
    ["rect", { x: 3, y: 3, width: 3.5, height: 3.5, rx: 1 }],
    ["rect", { x: 17.5, y: 3, width: 3.5, height: 3.5, rx: 1 }],
    ["rect", { x: 3, y: 17.5, width: 3.5, height: 3.5, rx: 1 }],
    ["rect", { x: 17.5, y: 17.5, width: 3.5, height: 3.5, rx: 1 }],
    ["path", { d: "M9 4.75H15M9 19.25H15M4.75 9V15M19.25 9V15" }],
  ],
  send: [
    ["path", { d: "M20.5 3.5L3.5 10.25L10.5 13.5L13.75 20.5Z" }],
    ["path", { d: "M10.5 13.5L14.75 9.25" }],
  ],
  star: [
    ["path", { d: "M12 3L14.65 8.96L21.13 9.63L16.28 13.99L17.64 20.37L12 17.1L6.36 20.37L7.72 13.99L2.87 9.63L9.35 8.96Z" }],
  ],
  terminal: [
    ["rect", { x: 3, y: 4.5, width: 18, height: 15, rx: 3 }],
    ["path", { d: "M7.25 9.25L10 12L7.25 14.75" }],
    ["path", { d: "M12.25 15H16.75" }],
  ],
  text: [["path", { d: "M4 4.5H20M12 4.5V20" }]],
  "toggle-left": [
    ["rect", { x: 2.75, y: 6.5, width: 18.5, height: 11, rx: 5.5 }],
    ["circle", { cx: 8.25, cy: 12, r: 2.25 }],
  ],
  "settings-hexagon": [
    ["path", { d: SETTINGS_HEXAGON }],
    ["circle", { cx: 12, cy: 12, r: 3.25 }],
  ],
  // freym's own paths, kept from ui/Loop.tsx and ui/NoteIcon.tsx.
  loop: [
    [
      "path",
      {
        d: "M3 19.5C6 19.5 9 16 10.6 12.2C11.9 9 11.6 4.5 9.6 4.5C7.6 4.5 7.4 9 8.9 12.2C10.7 16 14 17.8 16.8 16C19 14.6 20.2 11.2 21 9.5",
      },
    ],
  ],
  "note-sheet": [
    [
      "path",
      {
        d: "M7.25 3.25L16.75 3.25A3 3 0 0 1 19.75 6.25L19.75 17.75A3 3 0 0 1 16.75 20.75L7.25 20.75A3 3 0 0 1 4.25 17.75L4.25 6.25A3 3 0 0 1 7.25 3.25Z",
      },
    ],
    ["path", { d: "M8.25 8.25L12.75 8.25M8.25 12.25L15.75 12.25M8.25 16L13.75 16" }],
  ],
};
