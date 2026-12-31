import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// The settings node's rows as a page for the board server's pictures (ui/settingsPanel.tsx, 2026-12-08): one ES module
// with React inside (React is a dev dependency of freym), in ui-dist/ssr/ (it ships with the canvas; an export of the
// canvas leaves it out: src/export.ts). `npm run build:ui` runs it after the canvas build, which empties ui-dist/.
export default defineConfig({
  plugins: [react()],
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  ssr: { noExternal: true },
  build: {
    ssr: "ui/settingsPanel.tsx",
    outDir: "ui-dist/ssr",
    emptyOutDir: true,
    minify: true,
    rollupOptions: { output: { entryFileNames: "settings-panel.mjs", format: "es" } },
  },
});
