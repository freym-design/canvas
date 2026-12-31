// Looped square · continuous line mark (from n_1e000a: roundness 68%, center 120u, width 61u, height 91%, volume 0%, #f6f3eb on #101112).
export const FAVICON_SVG =
  `<svg xmlns='http://www.w3.org/2000/svg' viewBox='-413.16 -413.16 826.32 826.32'>` +
  `<rect x='-413.16' y='-413.16' width='826.32' height='826.32' rx='180.76' fill='#101112'/>` +
  `<path d='M0 -90.5L134.89 -90.5C215.36 -90.5 282.5 -141.32 282.5 -195.27C282.5 -233.9 248.09 -265.22 205.64 -265.22C146.34 -265.22 90.5 -204.12 90.5 -130.9L90.5 130.9C90.5 204.12 146.34 265.22 205.64 265.22C248.09 265.22 282.5 233.9 282.5 195.27C282.5 141.32 215.36 90.5 134.89 90.5L-134.89 90.5C-215.36 90.5 -282.5 141.32 -282.5 195.27C-282.5 233.9 -248.09 265.22 -205.64 265.22C-146.34 265.22 -90.5 204.12 -90.5 130.9L-90.5 -130.9C-90.5 -204.12 -146.34 -265.22 -205.64 -265.22C-248.09 -265.22 -282.5 -233.9 -282.5 -195.27C-282.5 -141.32 -215.36 -90.5 -134.89 -90.5Z' fill='none' stroke='#f6f3eb' stroke-width='61' stroke-linejoin='round'/>` +
  `</svg>`;

export const FAVICON_DATA_URI = `data:image/svg+xml,${FAVICON_SVG.replace(/#/g, "%23").replace(/</g, "%3C").replace(/>/g, "%3E")}`;

export const FAVICON_TAG = `<link rel="icon" type="image/svg+xml" href="${FAVICON_DATA_URI}">`;
