import fs from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

/** Bundled fonts ship with their license (SIL OFL 1.1 asks for it): ui-dist/fonts/OFL-<font>.txt. */
const fontLicense = (): Plugin => ({
  name: "freym-font-license",
  generateBundle() {
    this.emitFile({ type: "asset", fileName: "fonts/OFL-Inter.txt", source: fs.readFileSync("ui/fonts/OFL-Inter.txt", "utf8") });
    this.emitFile({ type: "asset", fileName: "fonts/OFL-PaperMono.txt", source: fs.readFileSync("ui/fonts/OFL-PaperMono.txt", "utf8") });
    // The red pen's «copy» mark in the task field (2026-12-03, c_4edfd8): Covered By Your Grace.
    this.emitFile({ type: "asset", fileName: "fonts/OFL-CoveredByYourGrace.txt", source: fs.readFileSync("ui/fonts/OFL-CoveredByYourGrace.txt", "utf8") });
    // Brand display & primary action pills (2026-12-28 UX audit): Allo.
    this.emitFile({ type: "asset", fileName: "fonts/OFL-Allo.txt", source: fs.readFileSync("ui/fonts/OFL-Allo.txt", "utf8") });
  },
});

/** The open-source packages in the bundle go out with their licence texts (MIT and ISC ask for it): ui-dist/licenses.txt. */
const packageLicenses = (): Plugin => ({
  name: "freym-package-licenses",
  generateBundle(_options, bundle) {
    const dirs = new Set<string>();
    for (const chunk of Object.values(bundle))
      for (const id of chunk.type === "chunk" ? chunk.moduleIds : []) {
        const m = /^\0?(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(id);
        if (m) dirs.add(m[1]);
      }
    const parts = [...dirs].sort().flatMap((dir) => {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as { name: string; version: string; license?: string };
      if (!/^(MIT|ISC|0BSD|BSD-[23]-Clause|Apache-2\.0)$/.test(pkg.license ?? "")) return [];
      const file = fs.readdirSync(dir).find((f) => /^licen[cs]e(\.|$)/i.test(f));
      return [`${pkg.name} ${pkg.version} (${pkg.license})\n\n${file ? fs.readFileSync(path.join(dir, file), "utf8").trim() : "The package has no licence file of its own."}\n`];
    });
    this.emitFile({ type: "asset", fileName: "licenses.txt", source: parts.join(`\n${"-".repeat(80)}\n\n`) });
  },
});

/** The version this canvas was built as: a board server that runs a newer freym makes it offer Reload. */
const version = JSON.parse(fs.readFileSync("package.json", "utf8")).version as string;

// The canvas UI builds into ui-dist/; `board serve` serves it from there.
export default defineConfig({
  root: "ui",
  plugins: [react(), fontLicense(), packageLicenses()],
  define: { __FREYM_VERSION__: JSON.stringify(version) },
  build: {
    outDir: "../ui-dist",
    emptyOutDir: true,
  },
});
