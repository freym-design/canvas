// The page at http://localhost:<port>/: the projects of this computer, each one with its newest picture. A press opens
// the project's canvas. «New project» makes a folder with a board, «Open folder» takes a folder that is there
// (src/hubstart.ts). All of it comes from the disk: the list of projects, their boards and their comments.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { boardPaths, hasSrc, readBoard, readCover, sketchFile, type Board, type BoardNode } from "./store.js";
import { isAgentNote, isSent, readComments } from "./comments.js";
import { nodeRoot, snapKey } from "./snaps.js";
import { isUrl, resolveArtifact } from "./paths.js";
import { mediaKind } from "./media.js";
import { canvasOrigin, readProjects, type Project } from "./registry.js";
import { FAVICON_TAG } from "./favicon.js";
import { projectsBase } from "./hubstart.js";

/** A path with the home folder as "~". */
export const tilde = (p: string) => {
  const home = os.homedir();
  return p === home || p.startsWith(home + path.sep) ? "~" + p.slice(home.length) : p;
};

/** The file that shows a node: the picture of its page, the image itself, or a sketch's PNG. Null when there is none yet. */
export function nodePicture(root: string, n: BoardNode): string | null {
  if (n.kind === "sketch") {
    const png = sketchFile(root, n.id, ".png");
    return fs.existsSync(png) ? png : null;
  }
  if (!hasSrc(n) || n.state) return null;
  if (mediaKind(n.src) === "image") {
    if (isUrl(n.src)) return null;
    const base = nodeRoot(root, n);
    const rel = path.isAbsolute(n.src) ? path.relative(base, n.src) : n.src;
    const r = resolveArtifact(base, "/" + rel.split(path.sep).join("/"));
    return "file" in r ? r.file : null;
  }
  const key = snapKey(root, n);
  if (!key) return null;
  const dir = path.join(boardPaths(root).dir, "snaps");
  return [".hd.jpg", ".jpg"].map((ext) => path.join(dir, key + ext)).find((f) => fs.existsSync(f)) ?? null;
}

/** The picture of one node of a project, for /thumb/<slug>/<node id>. */
export function thumbFile(slug: string, nodeId: string): string | null {
  const p = readProjects().find((x) => x.slug === slug);
  if (!p) return null;
  try {
    const n = readBoard(p.root).nodes.find((x) => x.id === nodeId);
    return n ? nodePicture(p.root, n) : null;
  } catch {
    return null;
  }
}

/** The node that stands for a project in the list: the newest one on its cover, else the newest one with a picture. */
function coverNode(root: string, board: Board): BoardNode | null {
  const chosen = readCover(board).map((c) => board.nodes.find((n) => n.id === c.id)).reverse();
  const newest = [...board.nodes].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  for (const n of [...chosen, ...newest]) if (n && nodePicture(root, n)) return n;
  return null;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

function since(at: number): string {
  const s = (Date.now() - at) / 1000;
  if (s < 90) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 172_800) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86_400)} days ago`;
}

type Item = { at: number; html: string };

/** One project of the list. A folder that is gone keeps its place and says so. */
function item(p: Project, port: number): Item {
  const title = esc(p.name);
  const where = esc(tilde(p.root));
  try {
    const board = readBoard(p.root);
    const pages = board.pages.filter((x) => !x.archived).length;
    const open = readComments(p.root).comments.filter((c) => c.status === "open" && isSent(c) && !isAgentNote(c)).length;
    const at = fs.statSync(boardPaths(p.root).file).mtimeMs;
    const n = coverNode(p.root, board);
    const picture = n ? `<img src="/thumb/${encodeURIComponent(p.slug)}/${n.id}" alt="" loading="lazy">` : "";
    const facts = [count(pages, "page"), ...(open ? [count(open, "open comment")] : []), since(at)].join(" · ");
    return {
      at,
      html: `<a class="project" href="${esc(canvasOrigin(p.slug, port))}/" title="${where}"><span class="picture">${picture}</span><b>${title}</b><small>${facts}</small></a>`,
    };
  } catch {
    return { at: 0, html: `<div class="project gone" title="${where}"><span class="picture"></span><b>${title}</b><small>its folder has no board now</small></div>` };
  }
}

const CSS = `
:root{color-scheme:light;--page:#fafafa;--surface:#fff;--line:#e6e6e6;--text:#1c1c1c;--dim:#737373;--fill:#efefef;--error:#b3402a}
*{box-sizing:border-box}
body{margin:0;background:var(--page);color:var(--text);font:15px/1.45 ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:1200px;margin:0 auto;padding:32px}
header{display:flex;align-items:center;gap:8px;margin-bottom:32px}
h1{margin:0 auto 0 0;font-size:22px;font-weight:500}
button{height:34px;padding:0 14px;border:1px solid var(--line);border-radius:17px;background:var(--surface);color:var(--text);font:inherit;cursor:pointer}
button:hover{background:var(--fill)}
button.main{border-color:var(--text);background:var(--text);color:#fff}
button.main:hover{opacity:.88}
:focus-visible{outline:2px solid var(--text);outline-offset:2px}
.list{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:32px 24px}
.project{display:block;min-width:0;color:inherit;text-decoration:none}
.picture{display:block;aspect-ratio:16/10;margin-bottom:12px;overflow:hidden;border:1px solid var(--line);border-radius:12px;background:var(--fill)}
.project:hover .picture{border-color:#c9c9c9}
.picture img{display:block;width:100%;height:100%;object-fit:cover;object-position:top}
.project b,.project small{display:block;overflow:hidden;font-weight:400;text-overflow:ellipsis;white-space:nowrap}
.project small{color:var(--dim);font-size:13px}
.gone{opacity:.55}
.empty{max-width:46ch;color:var(--dim)}
code{padding:1px 5px;border-radius:5px;background:var(--fill);font:13px ui-monospace,Menlo,monospace}
dialog{width:min(420px,calc(100vw - 32px));padding:24px;border:1px solid var(--line);border-radius:16px;background:var(--surface);color:inherit;box-shadow:0 20px 50px -20px rgba(0,0,0,.25)}
dialog::backdrop{background:rgba(20,20,20,.2)}
dialog label{display:block;margin-bottom:6px}
dialog input{width:100%;height:38px;padding:0 12px;border:1px solid var(--line);border-radius:10px;background:var(--page);color:inherit;font:inherit}
dialog p{margin:8px 0 20px;color:var(--dim);font-size:13px}
dialog div{display:flex;justify-content:flex-end;gap:8px}
[role=alert]{margin:0 0 24px;color:var(--error)}
[role=alert]:empty{display:none}
`;

const SCRIPT = `
const said = document.querySelector("[role=alert]"), box = document.querySelector("dialog"), form = document.querySelector("form");
async function start(route, body) {
  said.textContent = "";
  document.body.inert = true;
  try {
    const r = await fetch(route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json();
    if (j.ok && j.url) return void (location.href = j.url);
    if (!j.canceled) said.textContent = j.error || "It did not work. Try again.";
  } catch {
    said.textContent = "The server does not answer. Is freym serve running?";
  }
  document.body.inert = false;
}
document.getElementById("new").onclick = () => { form.reset(); box.showModal(); };
document.getElementById("cancel").onclick = () => box.close();
document.getElementById("open").onclick = () => start("/api/hub/open", {});
form.onsubmit = (e) => { e.preventDefault(); const name = form.elements.name.value.trim(); if (name) { box.close(); start("/api/hub/new", { name }); } };
`;

/** The page of the project list. */
export function hubHtml(port: number): string {
  const items = readProjects().map((p) => item(p, port)).sort((a, b) => b.at - a.at);
  const list = items.length
    ? `<div class="list">${items.map((i) => i.html).join("\n")}</div>`
    : `<p class="empty">No projects yet. Make a new one, open a folder, or run <code>freym init</code> and <code>freym serve</code> in the folder of a project.</p>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>freym</title>
${FAVICON_TAG}
<style>${CSS}</style></head>
<body><main>
<header><h1>Projects</h1><button id="open" type="button">Open folder</button><button id="new" class="main" type="button">New project</button></header>
<p role="alert"></p>
${list}
</main>
<dialog><form><label for="name">Name of the project</label><input id="name" name="name" maxlength="80" autocomplete="off" autofocus required><p>Its folder goes in ${esc(tilde(projectsBase()))}</p><div><button id="cancel" type="button">Cancel</button><button class="main">Create</button></div></form></dialog>
<script>${SCRIPT}</script>
</body></html>`;
}
