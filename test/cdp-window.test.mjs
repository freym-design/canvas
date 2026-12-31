import { test } from "node:test";
import assert from "node:assert/strict";
import { hasChrome, launch, openTab } from "../dist/cdp.js";

// White, with one red strip at the very top: red anywhere lower is a repeat.
const PAGE = "data:text/html,<body style='margin:0;background:white'><div style='height:20px;background:red'></div>";

/** The number of red bands in the picture's first column. */
const redBands = (tab, png) =>
  tab.read(
    `(async () => {
      const b = await createImageBitmap(await (await fetch("data:image/png;base64,${png.toString("base64")}")).blob());
      const c = new OffscreenCanvas(1, b.height).getContext("2d");
      c.drawImage(b, 0, 0);
      const d = c.getImageData(0, 0, 1, b.height).data;
      let n = 0;
      for (let y = 0, was = false; y < b.height; y++) {
        const red = d[y * 4] > 200 && d[y * 4 + 1] < 80;
        if (red && !was) n++;
        was = red;
      }
      return n;
    })()`,
    8000,
  );

test("a picture taken while another tab closes shows the page once, and every open tab goes on drawing", { skip: !hasChrome && "no Chrome", timeout: 90_000 }, async () => {
  const cdp = await launch();
  assert.ok(cdp, "Chrome started");
  try {
    const reader = await openTab(cdp, 100, 100);
    const bands = [];
    for (let i = 0; i < 12; i++) {
      const [a, b] = [await openTab(cdp, 390, 844, 2), await openTab(cdp, 1280, 900, 2)];
      await Promise.all([a.go(PAGE, 8000), b.go(PAGE, 8000)]);
      if (i === 0) for (const t of [a, b]) assert.equal(await t.read("document.visibilityState"), "visible", "a hidden tab draws once a second");
      const [png] = await Promise.all([a.shot(), b.close()]);
      bands.push(await redBands(reader, png));
      await a.close();
    }
    assert.deepEqual(bands, bands.map(() => 1), "the red strip shows once in every picture");
  } finally {
    await cdp.close();
  }
});
