#!/usr/bin/env node
// freym (old name: board, still works) — a local canvas for HTML artifacts. Every command accepts --json.
// Exit codes: the last lines of HELP  (src/help-text.ts).
import { taskFilePaths } from "./taskpics.js";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { checkPage, detectInHtmlControls, findBlock, joinDecls, settingsHeight, type Decl } from "./settings.js";
import { declOfNode } from "./settingssave.js";
import { apply, findRoot, linkedWorktree, initBoard, readBoard, readBoardShared, boardPaths, writeProgress, BoardError, type Board, type BoardNode, type Page, type Op, type TextSize, TEXT_SIZES, MAX_VALUES, edgesOf, readEdges, settingsOf } from "./store.js";
import { toSrc, isUrl, resolveArtifact } from "./paths.js";
import { directRefs } from "./refs.js";
import { newRun, runFolder, inWorkDir, workState, gitMode, setGitMode, gitRepo, storageStatus, type GitMode, type GitResult } from "./storage.js";
import { tilde } from "./hub.js";
import { recordOwned } from "./owned.js";
import { clashes, lineWidth, LABEL_ZONE, CAPTION_ZONE, MAX_ROW_W } from "./layout.js";
import { compactLayout } from "./compact-layout.js";
import { mediaKind, mediaSize, fitSize } from "./media.js";
import { runServer, callServer, readServerInfo, openUrl } from "./server.js";
import { BUILD, DEFAULT_PORT, readDaemon, readProjects, canvasOrigin, register, boardHome } from "./registry.js";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { nodeSpawnSpec } from "./node-exec.js";
import { readComments, replyComment, endsWithQuestion, addNote, isSent, workComment, hasContext, type Comment } from "./comments.js";
import { isAgentRuntime } from "./working.js";
import { agentSession, holdComments, leadOf } from "./holds.js";
import { agentName } from "./watches.js";
import { onPage, runWatch } from "./watching.js";
import { renderAgentHelp } from "./agent-help.js";
import { versionInfo, versionLine, pkgVersion } from "./version.js";
import { contextPaths, marksLine, canvasMarksLine, pinLine, taskContextPaths, taskMarksLine, contextGone, sketchesOverInfo, sketchesOverLine, taskSketchesOver, taskSketchesOverLine } from "./context.js";
import { stateLine, stateJson } from "./pagestate.js";
import { writePointer } from "./knowledge.js";
import { HELP, distance } from "./help-text.js";
import { buildWorkProgress, cleanSteps, parsePlanInput, parseStepRatio, meterLabel, summarizeSteps, type WorkProgress } from "./progress-model.js";
import { takeJson } from "./args.js";

/** Extract usage lines for one subcommand from HELP so `freym <cmd> --help` stays fast and in sync. */
function subcommandHelp(cmd: string): string | null {
  const aliases: Record<string, string[]> = {
    ls: ["list"],
    watch: ["watch", "comments"],
    comments: ["comments", "watch"],
    page: ["pages", "page"],
    pages: ["pages", "page"],
  };
  const names = aliases[cmd] ?? [cmd];
  const out: string[] = [];
  let collecting = false;
  for (const l of HELP.split("\n")) {
    const m = /^  freym ([a-z0-9-]+)(?:\s|$|\|)/.exec(l);
    if (m) {
      collecting = names.includes(m[1]);
      if (collecting) out.push(l);
      continue;
    }
    if (collecting) {
      if (/^    /.test(l)) out.push(l);
      else collecting = false;
    }
  }
  if (!out.length) return null;
  return `${out.join("\n")}\n\nEvery command accepts --json. Run \`freym help\` for all commands.`;
}

const SIZES: Record<string, [number, number]> = {
  desktop: [1280, 800],
  tablet: [834, 1112],
  mobile: [390, 844],
};

type Flags = Record<string, string | boolean | string[] | undefined>;

const { json: asJson, args: cmdline } = takeJson(process.argv.slice(2));

function out(data: Record<string, unknown>, human: string) {
  console.log(asJson ? JSON.stringify({ ok: true, ...data }) : human);
}

function fail(message: string, code: 1 | 2 | 3 | 7): never {
  if (asJson) console.log(JSON.stringify({ ok: false, error: message, code }));
  else console.error(`freym: ${message}`);
  process.exit(code);
}

/** «Did you mean X?», only when one name is near: a letter off, two in a word of six letters or more. */
function didYouMean(word: string, names: Iterable<string>, prefix: string): string {
  const near = [...new Set(names)].map((name) => ({ name, d: distance(word, name) })).sort((a, b) => a.d - b.d);
  const one = near[0] && near[0].d <= (word.length > 5 ? 2 : 1) && near[1]?.d !== near[0].d;
  return one ? ` Did you mean ${prefix}${near[0].name}?` : "";
}
/** The commands that `freym help` shows (the internal ones have no hint). */
const commandNames = () => ["help", ...[...HELP.matchAll(/(?:^  |\| )freym ([a-z][a-z-]+)/gm)].map((m) => m[1])];

function parse(args: string[], options: Record<string, "string" | "boolean" | "strings">) {
  const spec: Record<string, { type: "string" | "boolean"; multiple?: boolean }> = { json: { type: "boolean" } };
  for (const [k, type] of Object.entries(options)) spec[k] = type === "strings" ? { type: "string", multiple: true } : { type };
  try {
    const { values, positionals } = parseArgs({ args, options: spec, allowPositionals: true, strict: true });
    return { flags: values as Flags, pos: positionals };
  } catch (e) {
    const msg = (e as Error).message;
    // Node's advice for an unknown flag is to put it after «--»: wrong for a typo.
    const typo = /^Unknown option '--([\w-]+)/.exec(msg)?.[1];
    const hint = typo ? didYouMean(typo, Object.keys(spec), "--") : "";
    fail(hint ? `unknown option --${typo}.${hint}` : msg, 1);
  }
}

function requireRoot(): string {
  const root = findRoot();
  if (!root) fail("no board found here or in a parent folder. Run `freym init` in the project root.", 2);
  return root;
}

function numFlag(flags: Flags, name: string): number | undefined {
  const v = flags[name];
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) fail(`--${name} must be a number`, 1);
  return n;
}

function parseProgressFlags(flags: Flags): WorkProgress | undefined {
  const pct = numFlag(flags, "pct");
  const step = typeof flags.step === "string" ? flags.step : undefined;
  if (step !== undefined && !parseStepRatio(step)) fail('--step takes "done/total", e.g. --step 2/5', 1);
  let steps = typeof flags.steps === "string" ? cleanSteps(flags.steps) : undefined;
  if (typeof flags.steps === "string" && !steps) fail('--steps takes a JSON array of { "title", "status" } objects', 1);
  if (!steps && typeof flags.plan === "string") {
    steps = parsePlanInput(flags.plan);
    if (!steps) fail('--plan takes steps separated by | (e.g. "✓ Read | → Edit | Test") or a JSON array', 1);
  }
  return buildWorkProgress({ pct, step, steps });
}

/** The node nearest to a point of a page (0 px: the point is on its box), for a comment on the canvas. */
function nearestNode(board: Board, page: string, x: number, y: number): { n: BoardNode; px: number } | null {
  let best: { n: BoardNode; px: number } | null = null;
  for (const n of board.nodes) {
    if (n.page !== page) continue;
    const px = Math.round(Math.hypot(Math.max(n.x - x, 0, x - (n.x + n.w)), Math.max(n.y - y, 0, y - (n.y + n.h))));
    if (!best || px < best.px) best = { n, px };
  }
  return best;
}

/**
 * A comment with its node (and its pictures' files), as --json prints it. A comment on the empty
 * canvas has no node: `canvas` says its page, its point (board px) and the nearest node.
 */
function describeComment(root: string, c: Comment) {
  const board = readBoardShared(root); // a list asks once per comment
  if (c.kind === "task") {
    // A task from the task field: its page and the nodes it names (none = the whole page), no pin.
    const nodes = (c.nodes ?? []).map((id) => {
      const n = board.nodes.find((x) => x.id === id);
      return n ? { id: n.id, title: n.title, src: what(n) } : { id, title: "(removed node)", src: "" };
    });
    const sketchesOver = taskSketchesOver(root, c.nodes ?? [], board.nodes);
    return {
      comment: c,
      node: null,
      task: { page: c.page ?? null, pageTitle: board.pages.find((p) => p.id === c.page)?.title ?? null, nodes },
      ...(hasContext(c) ? { context: taskContextPaths(root, c.id) } : {}),
      ...(c.pictures?.length ? { pictures: taskFilePaths(root, c.id, c.pictures) } : {}),
      ...(c.files?.length ? { files: taskFilePaths(root, c.id, c.files) } : {}),
      ...(sketchesOver.length ? { sketchesOver } : {}),
      ...(c.state ? { state: stateJson(root, c, board.nodes) } : {}),
    };
  }
  if (!c.nodeId) {
    const near = c.pin && c.page ? nearestNode(board, c.page, c.pin.x, c.pin.y) : null;
    return {
      comment: c,
      node: null,
      canvas: {
        page: c.page ?? null,
        pageTitle: board.pages.find((p) => p.id === c.page)?.title ?? null,
        x: c.pin?.x ?? 0,
        y: c.pin?.y ?? 0,
        ...(near ? { near: { id: near.n.id, title: near.n.title, px: near.px } } : {}),
      },
      ...(hasContext(c) ? { context: contextPaths(root, c.id) } : {}),
    };
  }
  const n = board.nodes.find((x) => x.id === c.nodeId);
  const sketchesOver = n ? sketchesOverInfo(root, n, board.nodes) : [];
  return {
    comment: c,
    node: n ? { id: n.id, title: n.title, src: what(n), page: n.page } : { id: c.nodeId, title: "(removed node)", src: "" },
    ...(hasContext(c) ? { context: contextPaths(root, c.id) } : {}),
    ...(sketchesOver.length ? { sketchesOver } : {}),
    // The prototype's state under it (src/pagestate.ts): its address, settings, clicks and the DOM file.
    ...(c.state ? { state: stateJson(root, c, board.nodes) } : {}),
  };
}

/**
 * A closed comment's pictures go a day after it closed (src/context.ts sweepContext): its line says so,
 * and a reopen draws them again. An open one waits for its drawing (the watch holds it).
 */
const cropGone = (root: string, c: Comment) => (hasContext(c) && c.status === "done" && contextGone(root, c.id) ? " · (crop gone: reopen the comment to draw it again)" : "");

/** When the user answered an agent's question back in the same thread, include the question + answer for the agent. */
function threadAnswerLine(c: Comment): string {
  const all = c.replies;
  const last = all[all.length - 1];
  if (!last || last.by !== "you") return "";
  const answer = last.text.replace(/\s*\n\s*/g, " ⏎ ").trim();
  const prevQ = [...all.slice(0, -1)].reverse().find((r) => r.by !== "you" && !r.by.startsWith("you "));
  if (!prevQ) return ` · user follow-up: ${answer}`;
  const q = prevQ.text.replace(/\s*\n\s*/g, " ⏎ ").trim();
  const shortQ = q.length > 160 ? q.slice(0, 159) + "…" : q;
  const who = isAgentRuntime(prevQ.by) ? "agent" : prevQ.by;
  return ` · user answered ${who}'s question "${shortQ}": ${answer}`;
}

/** The pictures or the other files the user gave a task. */
const givenLine = (what: "picture" | "file", files: string[] | undefined) => (files?.length ? ` · ${files.length === 1 ? `a ${what}` : `${files.length} ${what}s`} from the user: ${files.join(", ")}` : "");

/** One comment on one line, for an agent. */
function commentLine(root: string, c: Comment): string {
  const d = describeComment(root, c);
  const text = c.text.replace(/\s*\n\s*/g, " ⏎ ");
  const follow = threadAnswerLine(c);
  if ("task" in d) {
    const t = d.task;
    const page = `page "${t.pageTitle ?? t.page}"`;
    const names = t.nodes.map((n) => `@${n.title.replace(/\s+/g, " ") || n.id} ${n.id}`).join(", ");
    const where = t.nodes.length ? `task on ${t.nodes.length} node${t.nodes.length === 1 ? "" : "s"} (${names}) on ${page}` : `task on the ${page}`;
    const files = t.nodes.filter((n) => n.src).map((n) => n.src);
    const boardNodes = readBoardShared(root).nodes;
    return `${c.id}  ${where}: ${text}${follow}${files.length ? ` · files: ${files.join(", ")}` : ""}${givenLine("picture", d.pictures)}${givenLine("file", d.files)}${c.marks?.length ? taskMarksLine(root, c.id, c.marks) : ""}${taskSketchesOverLine(root, c.nodes ?? [], boardNodes)}${stateLine(root, c, boardNodes)}${cropGone(root, c)}`;
  }
  if ("canvas" in d) {
    const cv = d.canvas;
    const near = cv.near ? (cv.near.px ? `, ${cv.near.px} px from "${cv.near.title}" (node ${cv.near.id})` : `, on the box of "${cv.near.title}" (node ${cv.near.id})`) : "";
    return `${c.id}  on the canvas (page "${cv.pageTitle ?? cv.page}", at x ${cv.x} y ${cv.y}${near}): ${text}${follow}${c.marks?.length ? canvasMarksLine(root, c.id, c.marks) : ""}${cropGone(root, c)}`;
  }
  // A drawing past its node names what each stroke points at; sketches placed on the node are listed too.
  const boardNodes = readBoardShared(root).nodes;
  const boardNode = boardNodes.find((n) => n.id === c.nodeId);
  const where = c.marks?.length ? marksLine(root, c.id, c.marks, c.markTime, c.markScroll, boardNode, c.pin) : c.pin ? pinLine(root, c.id, c.pin) : "";
  const sketches = sketchesOverLine(root, boardNode, boardNodes);
  const state = c.state ? stateLine(root, c, boardNodes) : "";
  return `${c.id}  on "${d.node.title}" (${d.node.src}, node ${d.node.id}): ${text}${follow}${where}${sketches}${state}${cropGone(root, c)}`;
}

function sizeFlag(flags: Flags): { w?: number; h?: number } {
  let w: number | undefined;
  let h: number | undefined;
  const size = flags.size as string | undefined;
  if (size) {
    const preset = SIZES[size.toLowerCase()];
    const m = /^(\d+)\s*[x×]\s*(\d+)$/i.exec(size);
    // --size <node id>: the same w × h as that node (an option of a page = its size)
    const like = /^n_[0-9a-z]+$/i.test(size) ? readBoard(requireRoot()).nodes.find((n) => n.id === size) : undefined;
    if (preset) [w, h] = preset;
    else if (m) [w, h] = [Number(m[1]), Number(m[2])];
    else if (like && like.w > 0 && like.h > 0) [w, h] = [like.w, like.h];
    else if (/^n_/i.test(size)) fail(`--size ${size}: no node with that id has a size`, 1);
    else fail(`--size must be desktop, tablet, mobile, WxH or a node id (got ${size})`, 1);
  }
  return { w: numFlag(flags, "w") ?? w, h: numFlag(flags, "h") ?? h };
}

function nodeUrl(root: string, id?: string): string | undefined {
  const info = readServerInfo(root);
  if (!info) return undefined;
  if (!id) return info.url;
  const page = readBoard(root).nodes.find((n) => n.id === id)?.page;
  return `${info.url}/#${page ? `page=${encodeURIComponent(page)}&` : ""}node=${id}`;
}

/**
 * Overlaps on the node's page, labels included: a line per node it covers (empty = none). And a row
 * that a node placed by hand made longer than MAX_ROW_W (01.12: a row of 25 options, 28 700 px).
 */
function clashWarnings(nodes: BoardNode[], n: BoardNode): string[] {
  const onPage = nodes.filter((m) => m.page === n.page);
  const wide = n.kind === "text" ? 0 : lineWidth(onPage, n);
  return [
    ...clashes(nodes, n).map(
      (m) =>
        `${n.id} overlaps ${m.id} "${(m.title || m.text || "").slice(0, 40)}" (labels float ${LABEL_ZONE} above a node, a caption takes ${CAPTION_ZONE} under it): move it, or give no --x/--y and the board places it`,
    ),
    ...(wide > MAX_ROW_W
      ? [`${n.id} makes its row ${wide} px wide (more than ${MAX_ROW_W}): give no --x/--y (the board starts a second line), or rebuild it with freym move <ids…> --under <id>`]
      : []),
  ];
}

/** Where a new node goes: --under ID (its page), or --page with --x/--y (or the board's next place). */
function placeFlags(root: string, flags: Flags): { page?: string; under?: string; x?: number; y?: number } {
  const under = flags.under as string | undefined;
  if (under !== undefined) return { under, ...(flags.page !== undefined ? { page: flags.page as string } : {}), x: numFlag(flags, "x"), y: numFlag(flags, "y") };
  return { page: targetPage(root, flags.page), x: numFlag(flags, "x"), y: numFlag(flags, "y") };
}

/** The line that says what moved down to make room (nothing when nothing moved). */
const pushedLine = (p?: { dy: number; ids: string[] }) => (p ? `\nmade room: ${p.ids.length} node${p.ids.length === 1 ? "" : "s"} under it moved down ${p.dy} px` : "");

/** The CSS files a page links, and the ones they import (one level): only files the server serves for this project. */
function linkedCss(root: string, file: string): string {
  const css = (f: string) => directRefs(f, root).filter((x) => /\.css$/i.test(x));
  const files = css(file);
  return [...new Set([...files, ...files.flatMap(css)])]
    .map((f) => resolveArtifact(root, path.relative(root, f).split(path.sep).map(encodeURIComponent).join("/")))
    .map((r) => ("file" in r ? fs.readFileSync(r.file, "utf8") : ""))
    .join("\n");
}
/** Warn when an HTML page added/updated without a wired Settings node builds range sliders inside the HTML (or forgets to wire its settings block). */
function htmlSettingsWarnings(root: string, src: string | undefined, nodeId: string): string[] {
  if (!src || isUrl(src) || !/\.html?$/i.test(src)) return [];
  const file = path.isAbsolute(src) ? src : path.join(root, src);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const found = detectInHtmlControls(text);
  if (found) {
    return [
      `${src} has ${found.ranges} <input type="range"> slider${found.ranges === 1 ? "" : "s"} inside the HTML and no --settings node. Always put interactive controls (sliders, toggles, presets, mode switchers) in a wired Freym Settings node (<script type="application/freym-settings"> + freym add ${src} --settings or freym settings add ${nodeId}) unless the user explicitly asked for in-page controls (freym agent-help)`,
    ];
  }
  if (findBlock(text)) {
    return [`${src} declares <script type="application/freym-settings"> without a wired Settings node — attach it with: freym settings add ${nodeId}`];
  }
  return [];
}

/** A page's settings block, checked: its errors stop the command (exit 1) before anything is written. */
const warned = new Set<string>();
function checkedDecl(root: string, src: string | undefined, id?: string): Decl {
  const the = id ? `${id}: the page` : "the page";
  if (!src || /^https?:\/\//i.test(src) || !/\.html?$/i.test(src)) fail("--settings needs a local HTML page with a settings block (freym agent-help, «Settings nodes»)", 1);
  const file = path.isAbsolute(src!) ? src! : path.join(root, src!);
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    fail(`cannot read ${src}`, 2);
  }
  const r = checkPage(text, linkedCss(root, file));
  if (r.errors.length || !r.decl) fail(`${the}'s settings block has errors (nothing was added):\n${r.errors.map((e: string) => `  ${e}`).join("\n")}`, 1);
  for (const w of r.warnings) if (!warned.has(w)) console.error(`warning: ${warned.add(w) && w}`); // once for several pages
  return r.decl!;
}
/** The project's yes for settings nodes (`freym settings on`): .board/features.json, shared with the repo. */
const featuresFile = (root: string) => path.join(root, ".board", "features.json");
function settingsFlag(root: string): boolean {
  try {
    return JSON.parse(fs.readFileSync(featuresFile(root), "utf8")).settings === true;
  } catch {
    return false;
  }
}
function setSettingsFlag(root: string, on: boolean) {
  let cur: Record<string, unknown> = {};
  try {
    cur = JSON.parse(fs.readFileSync(featuresFile(root), "utf8"));
  } catch {
    /* none yet */
  }
  if (on) cur.settings = true;
  else delete cur.settings;
  if (Object.keys(cur).length) fs.writeFileSync(featuresFile(root), JSON.stringify(cur, null, 2) + "\n");
  else fs.rmSync(featuresFile(root), { force: true });
}

/** What a node is, in a word, when it has no file. */
const what = (n: BoardNode) =>
  n.src ?? (n.kind === "text" ? (n.style === "note" ? "(note)" : "(title)") : n.kind === "sketch" ? "(sketch)" : n.kind === "settings" ? "(settings)" : `(placeholder, ${n.state ?? "pending"})`);

/** The text of `freym text` and `freym set`: --file, "-" (stdin), or the words given. */
function textArg(given: string | undefined, file: unknown): string | undefined {
  if (typeof file === "string") {
    if (given !== undefined) fail("pass the text or --file, not both", 1);
    try {
      return fs.readFileSync(path.resolve(file), "utf8");
    } catch (e) {
      fail(`cannot read ${file}: ${(e as Error).message}`, 2);
    }
  }
  if (given === "-") return fs.readFileSync(0, "utf8");
  return given;
}
const line = (n: BoardNode) => `${n.id}\t${n.title}\t${what(n)}\t${n.x},${n.y}\t${n.w}x${n.h}\t${n.page}`;

/**
 * The page for a new node: --page, else the page open in the canvas (the server writes
 * .board/view.json when the user switches pages), else the first page.
 */
function targetPage(root: string, flag: unknown): string | undefined {
  if (typeof flag === "string") return flag;
  if (!readServerInfo(root)) return undefined;
  try {
    const view = JSON.parse(fs.readFileSync(path.join(boardPaths(root).dir, "view.json"), "utf8")) as { page?: string };
    if (view.page && readBoard(root).pages.some((p) => p.id === view.page)) return view.page;
  } catch {
    /* no view yet */
  }
  return undefined;
}

/**
 * The page id for the --page of list, comments and watch: an id, or the title of exactly one page in
 * any case; else exit 2. Before, a title or a typo matched nothing, and the answer looked like «no work».
 */
function pageFlag(root: string, want: string | undefined, o: { known?: (id: string) => boolean } = {}): string | undefined {
  if (want === undefined) return undefined;
  const pages = readBoard(root).pages;
  if (pages.some((p) => p.id === want) || o.known?.(want)) return want;
  const named = pages.filter((p) => p.title.trim().toLowerCase() === want.trim().toLowerCase());
  if (named.length === 1) return named[0].id;
  return fail(`no page ${want}`, 2);
}

/** The same for comments and watch, where a removed page counts while an open comment still names it. */
function commentsPage(root: string, want: string | undefined): string | undefined {
  return pageFlag(root, want, { known: (id) => readComments(root).comments.some((c) => c.status === "open" && c.page === id) });
}

const pageTitle = (b: Board, id: string) => b.pages.find((p) => p.id === id)?.title ?? id;

/** The board server's log starts again past this size (checked when a server starts). */
const LOG_ROTATE_BYTES = Number(process.env.FREYM_LOG_ROTATE_BYTES) || 5 * 1024 * 1024;

/**
 * The one server: reuse it, replace it when it runs another build, or start it in the
 * background (`freym daemon`, its log in <home>/daemon.log).
 */
async function ensureServer(port: number) {
  let d = readDaemon();
  // Another build, or another version (a release may change only the canvas): the new code replaces it.
  if (d && (d.build !== BUILD || (d.version !== undefined && d.version !== pkgVersion()))) {
    await callServer("/api/stop", {}).catch(() => {});
    for (let i = 0; i < 50 && readDaemon(); i++) await new Promise((r) => setTimeout(r, 100));
    d = null;
  }
  if (d) return d;
  fs.mkdirSync(boardHome(), { recursive: true });
  const logFile = path.join(boardHome(), "daemon.log");
  // Past 5 MB the log starts again; the one before stays as daemon.1.log (storage plan §6).
  try {
    if (fs.statSync(logFile).size > LOG_ROTATE_BYTES) fs.renameSync(logFile, path.join(boardHome(), "daemon.1.log"));
  } catch {
    /* no log yet */
  }
  const log = fs.openSync(logFile, "a");
  const cli = fileURLToPath(import.meta.url);
  const { execPath, env } = nodeSpawnSpec(process.env);
  spawn(execPath, [cli, "daemon", "--port", String(port)], { detached: true, stdio: ["ignore", log, log], env }).unref();
  for (let i = 0; i < 80; i++) {
    await new Promise((r) => setTimeout(r, 100));
    d = readDaemon();
    if (d) {
      const ok = await fetch(`http://localhost:${d.port}/api/health`).then((r) => r.ok).catch(() => false);
      if (ok) return d;
    }
  }
  fail(`the board server did not start (see ${path.join(boardHome(), "daemon.log")})`, 3);
}


/** What `freym init` and `freym serve` say while the user has not chosen (storage plan §5). */
const GIT_QUESTION =
  "git: not chosen yet. Ask the user once, and tell them first: freym keeps its files in two folders, " +
  "`freym/` (drafts and options) and `.board/` (the board); it never moves or deletes the project's files, and " +
  "its cleanup touches only its own caches. Should these two folders go into git? No = they stay on this Mac " +
  "(`freym init --git private`, suggested for one person; the project's .gitignore stays as it is). Yes = the team " +
  "sees the board and the options (`freym init --git team`).";

/** The lines after a git choice: what freym wrote, and what is left for the user. */
function gitLines(r: GitResult): string {
  const lines =
    r.mode === "private"
      ? [
          r.noGit
            ? `git: private. Not a git repo: ${r.file} keeps .board/ and freym/ out of search tools`
            : `git: private. .board/ and freym/ stay out of git on this Mac (freym's lines in ${r.file}; your .gitignore is unchanged)`,
        ]
      : ["git: team. .board/ (caches stay out) and freym/ go into git with your commits"];
  if (r.untrack) lines.push(`git tracks some of them already: to stop that (the files stay on disk), run: ${r.untrack}`);
  if (r.older.length) lines.push(`older freym folders at the root stay as they are: ${r.older.map((d) => `${d}/`).join(", ")} (add them to your .gitignore if you want them out too)`);
  return lines.join("\n");
}

/** The name of the project in this folder: a new one goes on the list of projects. */
function addProject(root: string): string {
  return register(root).slug;
}

async function main() {
  const [cmd, ...args] = cmdline;

  // `freym <subcmd> --help` / `-h` prints scoped usage for that subcommand without reading the full help.
  const sep = args.indexOf("--");
  const flagScan = sep >= 0 ? args.slice(0, sep) : args;
  if (cmd && !["help", "-h", "--help"].includes(cmd) && (flagScan.includes("--help") || flagScan.includes("-h"))) {
    const h = subcommandHelp(cmd);
    if (h) return out({ topic: cmd, text: h }, h);
  }

  switch (cmd) {
    case "init": {
      const { flags } = parse(args, { "no-agent-file": "boolean", "all-agent-files": "boolean", git: "string" });
      const root = process.cwd();
      // A board in a linked worktree would be a second one: the project's board is the main checkout's.
      const wt = linkedWorktree(root);
      if (wt) fail(`this folder is a git worktree of ${wt.main}: its board is that checkout's (run freym init there if it has none)`, 1);
      const asked = flags.git as string | undefined;
      if (asked !== undefined && asked !== "private" && asked !== "team") fail("--git is private or team", 1);
      const created = initBoard(root);
      // One short pointer in the project's agent files: `freym agent-help` always prints the current text.
      const pointer = flags["no-agent-file"] ? [] : writePointer(root, { all: Boolean(flags["all-agent-files"]) });
      const said = pointer
        .filter((p) => p.action !== "present")
        .map((p) => `${p.action === "created" ? "created" : p.action === "updated" ? "updated the board pointer in" : "added a board pointer to"} ${path.basename(p.file)}`);
      const git = asked ? setGitMode(root, asked as GitMode) : null;
      const mode = git?.mode ?? gitMode(root);
      return out(
        { created, root, file: boardPaths(root).file, agentFiles: pointer, git: mode, ...(git ? { gitResult: git } : {}) },
        (created ? `created ${path.join(".board", "board.json")}` : `a board already exists here (${path.join(".board", "board.json")})`) +
          (said.length ? `\n${said.join("\n")}` : "") +
          (git ? `\n${gitLines(git)}` : mode || !gitRepo(root) ? "" : `\n${GIT_QUESTION}`) +
          (created ? "\nnext: freym serve --open" : ""),
      );
    }

    case "status": {
      // Where the bytes are.
      parse(args, {});
      const root = requireRoot();
      const board = readBoard(root);
      const s = storageStatus(root, board);
      const mb = (b: number) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : b >= 1e6 ? `${(b / 1e6).toFixed(1)} MB` : b >= 1e3 ? `${Math.round(b / 1e3)} KB` : `${b} B`);
      const row = (k: string, v: string) => `  ${k.padEnd(13)} ${v}`;
      const parts = s.caches.parts.slice(0, 4).filter((p) => p.bytes > 0).map((p) => `${p.name} ${mb(p.bytes)}`).join(" · ");
      const lines = [
        `freym · ${path.basename(root)} (${tilde(root)})`,
        row("board", `${mb(s.state.bytes)}  board.json, comments.json, drawings (the truth: never deleted)`),
        row("caches", `${mb(s.caches.bytes)}  ${parts || "none"} (freym rebuilds them; a comment's pictures go a day after it closes, the pictures and files you gave a task stay)`),
        row(
          "work folder",
          s.work.state === "ours"
            ? `${mb(s.work.bytes)}  freym/ (${s.work.files} file${s.work.files === 1 ? "" : "s"})`
            : s.work.state === "none"
              ? `none yet (freym new "<task>" makes freym/)`
              : `freym/ is a folder of this project: freym keeps its files at the root`,
        ),
        ...(s.older.length ? [row("older", `${s.older.map((o) => `${o.name}/ ${mb(o.bytes)}`).join(" · ")} (files from before freym/)`)] : []),
        row("outside", `${s.outside.nodes} node${s.outside.nodes === 1 ? "" : "s"}, ${mb(s.outside.bytes)}: their files are outside freym/ (freym never moves them)`),
        ...(s.missing.length ? [row("not on Mac", `${s.missing.length} node${s.missing.length === 1 ? "" : "s"} (the canvas shows «Not on this Mac»)`)] : []),
        row("git", s.git ?? "not chosen (freym init --git private|team)"),
      ];
      return out({ ...s }, lines.join("\n"));
    }

    case "serve": {
      const { flags } = parse(args, { port: "string", open: "boolean", stop: "boolean", foreground: "boolean" });
      if (flags.stop) {
        const d = readDaemon();
        if (!d) return out({ stopped: false }, "no board server runs");
        await callServer("/api/stop", {});
        for (let i = 0; i < 50 && readDaemon(); i++) await new Promise((r) => setTimeout(r, 100));
        return out({ stopped: true, pid: d.pid }, `stopped the board server (pid ${d.pid})`);
      }
      // In a linked worktree the board is the main checkout's, and a worktree's own build would replace the
      // live server with its code: the server starts from the main checkout only.
      const wt = linkedWorktree(process.cwd());
      if (wt) fail(`this folder is a git worktree of ${wt.main}: its board is that checkout's; run freym serve there (other freym commands here use that board)`, 1);
      const root = requireRoot();
      readBoard(root); // a file that cannot be read: its reason here, not «HTTP 500» from the server
      const port = numFlag(flags, "port") ?? readDaemon()?.port ?? DEFAULT_PORT;
      if (flags.foreground) {
        // The server in this process (for a terminal you watch, or for tests). Ctrl+C stops it.
        await runServer({ port, register: root });
        const info = readServerInfo(root)!;
        console.log(`freym · ${path.basename(root)}\n  canvas  ${info.url}\n  hub     http://localhost:${new URL(info.url).port || 80}\n  Ctrl+C to stop`);
        if (flags.open) openUrl(info.url);
        return;
      }
      const d = await ensureServer(port);
      const r = await callServer("/api/register", { root });
      const url = String(r.url);
      if (flags.open) openUrl(url);
      return out(
        { url, hub: `http://localhost:${d.port}`, project: r.project, pid: d.pid },
        `freym · ${path.basename(root)}\n  canvas  ${url}\n  hub     http://localhost:${d.port}  (one server for all projects; stop it: freym serve --stop)` +
          // One line until the user chose where freym's files go in git (storage plan §5).
          (!gitMode(root) && gitRepo(root) ? `\n  ${GIT_QUESTION}` : ""),
      );
    }

    case "daemon": {
      // The one server, started by `freym serve` in the background.
      const { flags } = parse(args, { port: "string" });
      await runServer({ port: numFlag(flags, "port") ?? DEFAULT_PORT });
      return;
    }

    case "projects": {
      const { pos } = parse(args, {});
      if (pos.length && (pos[0] !== "rm" || pos.length !== 2)) fail("usage: freym projects | freym projects rm <slug>", 1);
      if (pos[0] === "rm" && pos[1]) {
        const r = await callServer("/api/forget", { slug: pos[1] });
        return out({ project: r.project }, `forgot ${pos[1]} (its folder and board stay)`);
      }
      const d = readDaemon();
      const port = d?.port ?? DEFAULT_PORT;
      const list = readProjects().map((p) => ({ ...p, url: canvasOrigin(p.slug, port), exists: fs.existsSync(path.join(p.root, ".board", "board.json")) }));
      return out(
        { projects: list, server: d ? { url: d.url, pid: d.pid, build: d.build } : null },
        (d ? `server ${d.url} (pid ${d.pid})` : "no board server runs (freym serve starts it)") +
          (list.length ? "\n" + list.map((p) => `${p.slug.padEnd(24)} ${p.url.padEnd(36)} ${p.exists ? p.root : "(folder gone) " + p.root}`).join("\n") : "\nno projects yet"),
      );
    }

    case "add": {
      const { flags, pos } = parse(args, {
        title: "string",
        caption: "string",
        root: "string",
        x: "string",
        y: "string",
        w: "string",
        h: "string",
        size: "string",
        page: "string",
        pending: "string",
        dir: "string",
        brief: "string",
        agent: "string",
        under: "string",
        settings: "boolean",
      });
      const pending = flags.pending as string | undefined;
      if (pending === undefined && pos.length !== 1) {
        fail("usage: freym add <file|url> [--title T] [--page P] … or freym add --pending \"Title\" …", 1);
      }
      if (pending !== undefined && !pending.trim()) fail('a placeholder needs a title: freym add --pending "Title"', 1);
      if (pending !== undefined && pos.length) fail("a placeholder has no file yet: freym add --pending \"Title\" (set the file later with freym set <id> --src)", 1);
      if (flags.dir !== undefined && pending === undefined) fail("--dir goes with --pending: the folder for the file of a placeholder", 1);
      const root = requireRoot();
      let run = flags.dir !== undefined ? runFolder(root, path.resolve(process.cwd(), flags.dir as string)) : undefined;
      const where = pending === undefined ? toSrc(root, process.cwd(), pos[0], flags.root as string | undefined) : undefined;
      let { w, h } = sizeFlag(flags);
      // A local image or video without a size takes its own shape (long side ≤ 960).
      if (where && w === undefined && h === undefined && !isUrl(where.src) && mediaKind(where.src)) {
        const natural = mediaSize(path.isAbsolute(where.src) ? where.src : path.join(root, where.src));
        if (natural) ({ w, h } = fitSize(natural));
      }
      // --settings: the page's settings block is checked first; a page with errors is not added.
      const decl = flags.settings ? checkedDecl(root, where?.src) : undefined;
      const { node, board, pushed } = await apply(root, {
        op: "add",
        ...where,
        ...(pending !== undefined ? { state: "pending" as const, title: pending } : { title: flags.title as string | undefined }),
        ...(run ? { meta: { dir: run.rel } } : {}),
        ...placeFlags(root, flags),
        brief: flags.brief as string | undefined,
        agent: (flags.agent as string | undefined) ?? (pending !== undefined ? agentName(agentSession(process.env).kind) : undefined),
        caption: flags.caption as string | undefined,
        w,
        h,
      });
      let n = node!;
      // A placeholder with no --dir gets a folder of its own, after the add: a refused add
      // leaves none. A project with a freym/ of its own: none, as before.
      if (pending !== undefined && !run && workState(root) !== "foreign") {
        run = newRun(root, pending.trim() || "task", n.page);
        n = (await apply(root, { op: "set", id: n.id, meta: { dir: run.rel } })).node!;
      }
      const url = nodeUrl(root, n.id);
      // The work folder (storage plan §7): a file there is recorded as freym's; a new page outside it is
      // accepted (no hard fail in v1) with one line on where options go (--json: in the answer).
      let note: string | undefined;
      if (n.src && !isUrl(n.src) && !path.isAbsolute(n.src)) {
        if (inWorkDir(n.src)) { if (workState(root) === "ours") recordOwned(root, "add", path.join(root, n.src), { page: n.page }); }
        else if (/\.html?$/i.test(n.src) && workState(root) !== "foreign")
          note = `${n.src} is outside freym/; new options go in the folder that \`freym new "<task>" --page ${n.page}\` prints`;
      }
      if (note && !asJson) process.stderr.write(`freym: note: ${note}\n`);
      const s = decl ? await apply(root, { op: "add", kind: "settings", target: n.id, h: settingsHeight(decl) }) : undefined;
      const final = s?.board ?? board;
      const warn = [
        ...clashWarnings(final.nodes, n),
        ...(s?.node ? clashWarnings(final.nodes, s.node) : []),
        ...(!s?.node ? htmlSettingsWarnings(root, n.src, n.id) : []),
      ];
      return out(
        { node: n, url, ...(s?.node ? { settings: s.node, edge: s.edge } : {}), ...(pushed ? { pushed } : {}), ...(warn.length ? { warnings: warn } : {}), ...(note ? { note } : {}), ...(run ? { dir: run.dir, path: run.rel } : {}) },
        `added ${n.id}  ${what(n)}  on page "${pageTitle(board, n.page)}"  at ${n.x},${n.y}  ${n.w}x${n.h}${pushedLine(pushed)}` +
          (s?.node ? `\nadded ${s.node.id}  settings (${Object.keys(decl!.params).length} controls) wired to ${n.id}  at ${s.node.x},${s.node.y}${pushedLine(s.pushed)}` : "") +
          `${url ? `\n${url}` : ""}${run ? `\nfolder: ${run.dir}\nwrite its file there, then: freym set ${n.id} --src ${run.rel}/<file>` : ""}` +
          `${warn.map((w) => `\nwarning: ${w}`).join("")}`,
      );
    }

    case "new": {
      // One task's folder in the work folder (storage plan §7): freym/<page>/<task>/, made and recorded.
      const { flags, pos } = parse(args, { page: "string" });
      if (pos.length !== 1) fail('usage: freym new "Task in a few words" [--page P]  (prints the folder for its files)', 1);
      const root = requireRoot();
      const board = readBoard(root);
      const asked = flags.page as string | undefined;
      if (asked !== undefined && !board.pages.some((p) => p.id === asked)) fail(`no page with id ${asked} (freym pages lists them)`, 2);
      const page = asked ?? targetPage(root, undefined) ?? (board.pages.find((p) => !p.archived) ?? board.pages[0]).id;
      const run = newRun(root, pos[0], page);
      return out(
        { dir: run.dir, path: run.rel, page },
        `${run.dir}\nwrite this task's files there (relative links to the project: ../../../), then: freym add ${run.rel}/<file> --page ${page}`,
      );
    }

    case "text": {
      const { flags, pos } = parse(args, { style: "string", size: "string", page: "string", x: "string", y: "string", w: "string", h: "string", title: "string", file: "string", under: "string" });
      if (pos.length < 1 && flags.file === undefined)
        fail('usage: freym text "Words" [--size s|m|l|xl|xxl] [--page P] [--x N --y N | --under ID]  or  freym text --file note.md (a note)', 1);
      const root = requireRoot();
      const text = textArg(pos.length ? pos.join(" ") : undefined, flags.file);
      // A text from a file or stdin is a note (Markdown) unless --style says otherwise.
      const fromFile = flags.file !== undefined || (pos.length === 1 && pos[0] === "-");
      const { node, board, pushed } = await apply(root, {
        op: "add",
        kind: "text",
        text,
        style: (flags.style as "title" | "note" | undefined) ?? (fromFile ? "note" : undefined),
        size: (flags.size as string | undefined)?.toLowerCase() as TextSize | undefined,
        title: flags.title as string | undefined,
        ...placeFlags(root, flags),
        w: numFlag(flags, "w"),
        h: numFlag(flags, "h"),
      });
      const n = node!;
      const warn = clashWarnings(board.nodes, n);
      return out(
        { node: n, ...(pushed ? { pushed } : {}), ...(warn.length ? { warnings: warn } : {}) },
        `added ${n.id}  ${n.style === "note" ? `note ${n.w}x${n.h} (the canvas sets the height it needs)` : `title ${n.size ?? "m"}`}  on page "${pageTitle(board, n.page)}"  at ${n.x},${n.y}${pushedLine(pushed)}${warn.map((w) => `\nwarning: ${w}`).join("")}`,
      );
    }

    case "set": {
      const { flags, pos } = parse(args, {
        title: "string",
        src: "string",
        root: "string",
        x: "string",
        y: "string",
        w: "string",
        h: "string",
        size: "string",
        page: "string",
        failed: "string",
        pending: "boolean",
        brief: "string",
        agent: "string",
        text: "string",
        file: "string",
        style: "string",
        caption: "string",
        settings: "boolean",
      });
      if (pos.length !== 1) fail("usage: freym set <id> [--x N] [--y N] [--w N] [--h N] [--title T] [--src file|url] [--page P] …", 1);
      const root = requireRoot();
      // --size s…xxl is the size of a title; any other --size is a frame size (desktop, 1440x900 …).
      const sz = (flags.size as string | undefined)?.toLowerCase();
      const titleSize = (TEXT_SIZES as readonly string[]).includes(sz ?? "") ? (sz as TextSize) : undefined;
      let { w, h } = sizeFlag(titleSize ? { ...flags, size: undefined } : flags);
      const where = flags.src ? toSrc(root, process.cwd(), flags.src as string, flags.root as string | undefined) : undefined;
      // A placeholder that gets an image or a video keeps its width and takes the media's shape.
      const before = readBoard(root).nodes.find((n) => n.id === pos[0]);
      if (where && before?.state && w === undefined && h === undefined && !isUrl(where.src) && mediaKind(where.src)) {
        const natural = mediaSize(path.isAbsolute(where.src) ? where.src : path.join(root, where.src));
        if (natural) h = Math.round((before.w * natural.h) / natural.w);
      }
      if (flags.failed !== undefined && flags.pending) fail("pass --failed or --pending, not both", 1);
      const change = {
        x: numFlag(flags, "x"),
        y: numFlag(flags, "y"),
        w,
        h,
        title: flags.title as string | undefined,
        page: flags.page as string | undefined,
        brief: flags.brief as string | undefined,
        agent: flags.agent as string | undefined,
        text: textArg(flags.text as string | undefined, flags.file),
        style: flags.style as "title" | "note" | undefined,
        caption: flags.caption as string | undefined,
        size: titleSize,
        ...(flags.failed !== undefined ? { state: "failed" as const, error: flags.failed as string } : {}),
        ...(flags.pending ? { state: "pending" as const } : {}),
      };
      if (!where && !flags.settings && Object.values(change).every((v) => v === undefined)) {
        fail("nothing to change: pass --x, --y, --w, --h, --size, --title, --src, --page, --settings, --failed, --pending, --brief, --agent, --caption, --text or --file", 1);
      }
      // --settings on `freym set`: check the page's settings block before writing anything.
      const decl = flags.settings ? checkedDecl(root, where?.src ?? before?.src) : undefined;
      const hasChange = Boolean(where || Object.values(change).some((v) => v !== undefined));
      const res = hasChange
        ? await apply(root, { op: "set", id: pos[0], ...change, ...where })
        : { node: before ?? fail(`no node with id ${pos[0]}`, 2), board: readBoard(root), partner: undefined, partners: [] as BoardNode[] };
      const n = res.node!;
      const { partner, partners = [] } = res;
      // A placeholder's file from the work folder: recorded as freym's (storage plan §7).
      if (where && !isUrl(where.src) && !path.isAbsolute(where.src) && inWorkDir(where.src) && workState(root) === "ours") recordOwned(root, "add", path.join(root, where.src), { page: n.page });
      const bAfter = readBoard(root);
      const alreadyWired = Boolean(settingsOf(bAfter, n.id));
      const s = decl && !alreadyWired ? await apply(root, { op: "add", kind: "settings", target: n.id, h: settingsHeight(decl) }) : undefined;
      const finalBoard = s?.board ?? bAfter;
      const warn = [
        ...clashWarnings(finalBoard.nodes, n),
        ...(s?.node ? clashWarnings(finalBoard.nodes, s.node) : []),
        ...(where && !s?.node && !alreadyWired ? htmlSettingsWarnings(root, n.src, n.id) : []),
      ];
      const along = partners.map((p) => `\nmoved with it (wired): ${line(p)}`).join("");
      return out(
        { node: n, ...(s?.node ? { settings: s.node, edge: s.edge } : {}), ...(partner ? { partner } : {}), ...(partners.length > 1 ? { partners } : {}), ...(warn.length ? { warnings: warn } : {}) },
        `updated ${line(n)}${s?.node ? `\nadded ${s.node.id}  settings (${Object.keys(decl!.params).length} controls) wired to ${n.id}  at ${s.node.x},${s.node.y}${pushedLine(s.pushed)}` : ""}${along}${warn.map((w) => `\nwarning: ${w}`).join("")}`,
      );
    }

    case "progress": {
      const { flags, pos } = parse(args, { pct: "string", step: "string", plan: "string", steps: "string" });
      const wp = parseProgressFlags(flags);
      const textParts = pos.slice(1).join(" ").trim();
      const fallbackText = wp?.steps?.length ? (summarizeSteps(wp.steps).current ?? meterLabel(wp)) : meterLabel(wp);
      const text = textParts || fallbackText || "";
      if (!pos.length || !text) fail('usage: freym progress <id> "what happens now" [--pct 40] [--step 2/5] [--plan "✓ A | → B | C"]', 1);
      const root = requireRoot();
      if (/^[ct]_/.test(pos[0])) {
        // A comment (c_…) or a task from the task field (t_…).
        const c = await workComment(root, pos[0], text, leadOf(process.env), wp);
        const tag = meterLabel(c.work);
        return out({ comment: c }, `progress ${c.id}: ${c.work!.text}${tag ? ` (${tag})` : ""}`);
      }
      const stepPair = wp?.done !== undefined && wp?.total !== undefined ? { done: wp.done, total: wp.total } : undefined;
      const p = writeProgress(root, pos[0], text, wp?.pct, stepPair, agentName(agentSession(process.env).kind));
      const tag = meterLabel(p);
      return out({ progress: p }, `progress ${p.id}: ${p.text}${tag ? ` (${tag})` : ""}`);
    }

    case "move": {
      const { flags, pos } = parse(args, { under: "string" });
      if (!pos.length || typeof flags.under !== "string") fail("usage: freym move <id> [<id> …] --under ID", 1);
      const root = requireRoot();
      const { nodes, board, pushed } = await apply(root, { op: "move", ids: pos, under: flags.under as string });
      const warn = nodes!.flatMap((n) => clashWarnings(board.nodes, n));
      return out(
        { nodes, ...(pushed ? { pushed } : {}), ...(warn.length ? { warnings: warn } : {}) },
        `moved ${nodes!.map((n) => n.id).join(" ")} to a row under ${flags.under} on page "${pageTitle(board, nodes![0].page)}" at ${nodes![0].x},${nodes![0].y}${pushedLine(pushed)}${warn.map((w) => `\nwarning: ${w}`).join("")}`,
      );
    }

    case "rm": {
      const { pos } = parse(args, {});
      if (pos.length === 0) fail("usage: freym rm <id> [<id> ...]", 1);
      const root = requireRoot();
      const removed: BoardNode[] = [];
      // All ids first: a typo in the middle removed the ones before it and did not say so.
      const here = new Set(readBoard(root).nodes.map((n) => n.id));
      const wrong = pos.filter((id) => !here.has(id));
      if (wrong.length) fail(`no node with id ${wrong.join(", ")}: nothing was removed`, 2);
      for (const id of new Set(pos)) removed.push((await apply(root, { op: "rm", id })).node!);
      return out({ removed }, removed.map((n) => `removed ${n.id}  ${what(n)}`).join("\n"));
    }

    case "settings": {
      const [sub, ...rest] = !args.length || args[0].startsWith("-") ? ["status", ...args] : args;
      const { pos } = parse(rest, {});
      const root = requireRoot();
      if ((sub === "on" || sub === "off" || sub === "status") && !pos.length) {
        if (sub !== "status") setSettingsFlag(root, sub === "on");
        const on = settingsFlag(root);
        return out(
          { settings: on },
          on
            ? "settings nodes are on for this project: add a wired settings node for tweakable designs AND always use --settings instead of in-HTML controls/sliders/switchers (freym agent-help, «Settings nodes»)"
            : "proactive settings nodes are off for this project (static designs), BUT interactive controls (sliders, toggles, presets, mode/state switchers) STILL always go in a wired --settings node instead of inside the HTML unless the user explicitly asks otherwise (freym agent-help, «Settings nodes»)",
        );
      }
      if (sub === "check" && pos.length === 1) {
        const file = path.resolve(process.cwd(), pos[0]);
        let text: string;
        try {
          text = fs.readFileSync(file, "utf8");
        } catch {
          return fail(`cannot read ${pos[0]}`, 2);
        }
        const r = checkPage(text, linkedCss(root, file));
        const n = r.decl ? Object.keys(r.decl.params).length : 0;
        const lines = [...r.errors.map((e) => `error: ${e}`), ...r.warnings.map((w) => `warning: ${w}`)];
        if (r.errors.length) {
          if (asJson) console.log(JSON.stringify({ ok: false, errors: r.errors, warnings: r.warnings, code: 1 }));
          else console.error(lines.join("\n"));
          process.exit(1);
        }
        return out({ ok: true, params: n, warnings: r.warnings }, [`ok: ${n} controls`, ...lines].join("\n"));
      }
      if (sub === "add" && pos.length) {
        const ids = [...new Set(pos)];
        const b = readBoard(root);
        const nodes = ids.map((id) => b.nodes.find((x) => x.id === id) ?? fail(`no node with id ${id}: nothing was wired`, 2));
        const pages = nodes.filter((n) => n.kind !== "settings");
        const decls = pages.map((page) => checkedDecl(root, page.src, pages.length > 1 ? page.id : undefined));
        // One settings node for several pages: a settings node among the ids, or
        // the one a page has already, takes the others; else a new one.
        const has = [...new Set(nodes.map((n) => (n.kind === "settings" ? n.id : settingsOf(b, n.id))).filter((id): id is string => Boolean(id)))];
        if (has.length > 1) fail(`these pages have different settings nodes (${has.join(", ")}): take pages off one of them first (freym settings unwire <page id>…)`, 1);
        const free = pages.filter((p) => settingsOf(b, p.id) !== has[0] || !has.length);
        if (!free.length) fail(has.length && pages.length ? `${pages.map((p) => p.id).join(", ")}: wired to ${has[0]} already` : `${ids.join(", ")} is a settings node: name the pages it changes too`, 1);
        const target = free.map((p) => p.id);
        // The controls of the pages that are wired already count too.
        const before = has.length ? readEdges(b).filter((e) => e.source === has[0]).flatMap((e) => declOfNode(root, b.nodes.find((n) => n.id === e.target)) ?? []) : [];
        const every = [...before, ...decls.filter((_, i) => free.includes(pages[i]))];
        const joined = joinDecls(every)!;
        const names = Object.keys(joined.params);
        if (names.length > MAX_VALUES) fail(`${names.length} different controls on one settings node: at most ${MAX_VALUES} (pages that share a node declare the same ones)`, 1);
        const r = has.length
          ? await apply(root, { op: "edge-add", source: has[0], target })
          : await apply(root, { op: "add", kind: "settings", target, h: settingsHeight(joined) });
        const all = readEdges(r.board).filter((e) => e.source === r.node!.id).map((e) => e.target);
        const partly = names.filter((k) => every.some((d) => !d.params[k]));
        const note = all.length > 1 && partly.length ? `only some of the pages declare ${partly.join(", ")}: there ${partly.length === 1 ? "this control changes" : "these controls change"} nothing on the others` : undefined;
        const warn = has.length ? [] : clashWarnings(r.board.nodes, r.node!);
        return out(
          { node: r.node, edge: r.edge, ...(r.edges && r.edges.length > 1 ? { edges: r.edges } : {}), pages: all, ...(r.pushed ? { pushed: r.pushed } : {}), ...(note ? { note } : {}), ...(warn.length ? { warnings: warn } : {}) },
          (has.length ? `wired ${target.join(" ")} to ${r.node!.id}  settings (${names.length} controls), now for ${all.length} pages: ${all.join(" ")}` : `added ${r.node!.id}  settings (${names.length} controls) wired to ${target.join(" ")}  at ${r.node!.x},${r.node!.y}`) +
            `${pushedLine(r.pushed)}${note ? `\nnote: ${note}` : ""}${warn.map((w) => `\nwarning: ${w}`).join("")}`,
        );
      }
      if (sub === "unwire" && pos.length) {
        const b = readBoard(root);
        const edges = [...new Set(pos)].map((id) => edgesOf(b, "settings").find((e) => e.target === id) ?? fail(`${id} is no page with a settings node: nothing was changed`, 2));
        for (const e of edges) await apply(root, { op: "edge-rm", id: e.id });
        return out({ removed: edges }, edges.map((e) => `took ${e.target} off ${e.source} (both stay on the board)`).join("\n"));
      }
      fail("usage: freym settings [on|off] | freym settings check <file.html> | freym settings add <page id> [<page id>…] | freym settings unwire <page id>…", 1);
    }

    case "layout": {
      const { flags, pos } = parse(args, { page: "string", round: "strings" });
      if (pos.length || typeof flags.page !== "string") fail("usage: freym layout --page P [--round title-id] [--json]", 1);
      const board = readBoard(requireRoot());
      const page = board.pages.find((p) => p.id === flags.page);
      if (!page) fail(`no page ${flags.page}`, 2);
      const nodes = board.nodes.filter((node) => node.page === page.id);
      const rounds = new Set(flags.round as string[] | undefined);
      for (const id of rounds) {
        const node = nodes.find((n) => n.id === id);
        if (!node || node.kind !== "text" || node.style === "note" || (node.size !== "l" && node.size !== "xl")) {
          fail(`--round ${id} needs an L or XL title on page ${page.id}`, 1);
        }
      }
      const layout = compactLayout(nodes, rounds);
      if (!layout) fail("compact layout needs a vertical review page with at least two titles on a shared left edge", 1);
      const size = ({ w, h }: typeof layout.before) => `${w} × ${h} px`;
      return out({ page: page.id, ...layout }, `layout for "${page.title}": ${size(layout.before)} → ${size(layout.after)} (${layout.placements.length} nodes, preview)`);
    }

    case "list":
    case "ls": {
      const { flags, pos } = parse(args, { page: "string" });
      if (pos.length) fail("usage: freym list [--page P]", 1);
      const root = requireRoot();
      const board = readBoard(root);
      const page = pageFlag(root, flags.page as string | undefined);
      const nodes = board.nodes.filter((n) => page === undefined || n.page === page);
      return out({ nodes, url: nodeUrl(root) }, nodes.length ? nodes.map(line).join("\n") : "no nodes");
    }

    case "pages": {
      parse(args, {});
      const root = requireRoot();
      const b = readBoard(root);
      const pages = b.pages.map((p) => ({ ...p, nodes: b.nodes.filter((n) => n.page === p.id).length }));
      return out({ pages }, pages.map((p) => `${p.id}\t${p.title}\t${p.nodes} nodes${p.archived ? "\tarchived" : ""}`).join("\n"));
    }

    case "page": {
      const [sub, ...rest] = args;
      const { flags, pos } = parse(rest, { title: "string", index: "string", id: "string", archive: "boolean", unarchive: "boolean", nodes: "boolean" });
      const root = requireRoot();
      let op: Op;
      if (flags.archive && flags.unarchive) fail("--archive or --unarchive, not both", 1);
      const archived = flags.archive ? true : flags.unarchive ? false : undefined;
      if (sub === "add" && pos.length >= 1) op = { op: "page-add", title: pos.join(" "), id: flags.id as string | undefined };
      else if (sub === "set" && pos.length === 1)
        op = { op: "page-set", id: pos[0], title: flags.title as string | undefined, index: numFlag(flags, "index"), archived };
      else if (sub === "rm" && pos.length === 1) op = { op: "page-rm", id: pos[0], nodes: flags.nodes === true };
      else fail('usage: freym page add "Title" [--id slug] | freym page set <id> [--title T] [--index N] [--archive|--unarchive] | freym page rm <id> [--nodes]', 1);
      const { page } = await apply(root, op);
      const p = page as Page;
      const verb = sub === "add" ? "added" : sub === "rm" ? "removed" : archived === true ? "archived" : archived === false ? "unarchived" : "updated";
      return out({ page: p }, `${verb} page ${p.id}  "${p.title}"`);
    }

    case "open": {
      const { pos } = parse(args, {});
      const root = requireRoot();
      const id = pos[0];
      if (id && !readBoard(root).nodes.some((n) => n.id === id)) fail(`no node with id ${id}`, 2);
      const url = nodeUrl(root, id);
      if (!url) fail("the canvas is not running. Start it with `freym serve --open`.", 2);
      openUrl(url);
      return out({ url }, url);
    }

    case "link": {
      // Links to nodes and titles: the right page opens, the node comes into view and blinks.
      const { pos } = parse(args, {});
      if (!pos.length) fail("usage: freym link <node-id> [<node-id> …]", 1);
      const root = requireRoot();
      const slug = addProject(root);
      const board = readBoard(root);
      const base = readServerInfo(root)?.url ?? canvasOrigin(slug, readDaemon()?.port ?? DEFAULT_PORT);
      const links = pos.map((id) => {
        const n = board.nodes.find((x) => x.id === id);
        if (!n) fail(`no node with id ${id} (freym list shows the ids)`, 2);
        const frag = `#page=${encodeURIComponent(n.page)}&node=${id}`;
        const local = `${base}/${frag}`;
        return { id, title: n.title, page: n.page, local };
      });
      return out(
        { links },
        links.map((l) => `${l.title}: ${l.local}`).join("\n"),
      );
    }

    case "watch":
    case "comments": {
      // `freym watch` = `freym comments --watch`, with the same flags.
      if (cmd === "watch") args.unshift("--watch");
      const { flags } = parse(args, {
        all: "boolean",
        watch: "boolean",
        once: "boolean",
        "skip-taken": "boolean",
        page: "string",
        drafts: "boolean",
      });
      if (flags.once) flags.watch = true;
      const root = requireRoot();
      const page = commentsPage(root, flags.page as string | undefined);
      // Drafts are the user's, not the agent's: they wait for "Send N comments" (--drafts shows them).
      const visible = (c: Comment) => (flags.drafts ? !isSent(c) : isSent(c));
      if (!flags.watch) {
        const here = onPage(root, page);
        const list = readComments(root).comments.filter((c) => (flags.all || c.status === "open") && visible(c) && here(c));
        return out(
          asJson ? { comments: list.map((c) => describeComment(root, c)) } : {},
          asJson ? "" : list.length ? list.map((c) => `${commentLine(root, c)}${c.status === "done" ? "  [done]" : c.draft ? "  [not sent]" : ""}`).join("\n") : "no open comments",
        );
      }
      return runWatch(root, {
        page,
        once: Boolean(flags.once),
        skipTaken: Boolean(flags["skip-taken"]),
        json: asJson,
        line: (c) => commentLine(root, c),
        describe: (c) => describeComment(root, c),
      });
    }

    case "hold": {
      const { flags, pos } = parse(args, { as: "string" });
      if (!pos.length || typeof flags.as !== "string") fail("usage: freym hold <comment-id> [<comment-id> …] --as NAME", 1);
      const root = requireRoot();
      const held = await holdComments(root, pos, flags.as as string);
      return out({ held: held.map((c) => ({ id: c.id, agent: c.agent, nodeId: c.nodeId ?? null })) }, held.map((c) => `${c.id} held by ${c.agent}`).join("\n"));
    }

    case "reply": {
      const { flags, pos } = parse(args, { "keep-open": "boolean", close: "boolean", by: "string" });
      if (pos.length < 2) fail('usage: freym reply <comment-id> "text" [--keep-open | --close]', 1);
      if (flags["keep-open"] && flags.close) fail("--keep-open and --close: pick one", 1);
      const text = pos.slice(1).join(" ");
      // A question at the end of a reply that closes the comment never reaches the user's «Waits for
      // you»: the agent says which it is.
      if (!flags["keep-open"] && !flags.close && endsWithQuestion(text))
        fail(
          `this reply ends with a question, and a plain reply closes ${pos[0]}: the user would not see it in «Waits for you».\n` +
            `  A question for the user: freym reply ${pos[0]} "…" --keep-open (the comment stays open until the user answers)\n` +
            `  Not a question for the user: add --close`,
          1,
        );
      const root = requireRoot();
      const c = await replyComment(root, pos[0], text, {
        by: (flags.by as string | undefined) ?? agentSession(process.env).kind,
        keepOpen: Boolean(flags["keep-open"]),
      });
      return out(
        { comment: c },
        `replied to ${c.id} (${c.status === "open" ? "open: waits for the user's answer" : c.status})`,
      );
    }

    case "note": {
      const { flags, pos } = parse(args, { by: "string" });
      if (pos.length < 2) fail('usage: freym note <node-id> "text" [--by NAME]', 1);
      const root = requireRoot();
      const c = await addNote(root, pos[0], pos.slice(1).join(" "), (flags.by as string | undefined) ?? agentSession(process.env).kind);
      return out({ comment: c }, `noted on ${c.nodeId} (${c.id})`);
    }

    case "agent-help": {
      const { pos } = parse(args, {});
      const r = renderAgentHelp(pos);
      if (!r.ok) fail(r.error, 1);
      return out({ topic: pos.join(" ") || "core", text: r.text }, r.text);
    }

    case undefined:
    case "help":
    case "-h":
    case "--help":
      if (cmd === "help" && args[0] && !args[0].startsWith("-")) {
        const h = subcommandHelp(args[0]);
        if (h) return out({ topic: args[0], text: h }, h);
        fail(`unknown command: ${args[0]}.${didYouMean(args[0], commandNames(), "freym ")} Run \`freym help\`.`, 1);
      }
      return out({ topic: "help", text: HELP }, HELP);

    case "version":
    case "-v":
    case "--version":
      return out(versionInfo(), versionLine());

    default:
      fail(`unknown command: ${cmd}.${didYouMean(cmd, commandNames(), "freym ")} Run \`freym help\`.`, 1);
  }
}

main().catch((e) => {
  if (e instanceof BoardError) fail(e.message, e.code);
  const stack = e instanceof Error ? (e.stack ?? e.message) : String(e);
  if (!asJson) fail(stack, 3);
  console.error(stack); // the answer on stdout stays JSON
  fail(e instanceof Error ? e.message : String(e), 3);
});
