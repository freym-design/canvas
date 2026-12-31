// One board server for all projects, on 127.0.0.1.
//   http://localhost:<port>/                the hub: the list of projects
//   http://<slug>.localhost:<port>/         a project's canvas: the UI, its API and its SSE stream
//   http://<slug>.files.localhost:<port>/   that project's files, on a separate origin, so the
//                                           scripts of a page cannot reach the canvas or its API
// Only these host names are served; any other Host header gets 403 (DNS rebinding). Browsers,
// headless Chrome, Node and curl all send *.localhost to the loopback address.
// The CLI registers a project with a token from <home>/daemon.json (mode 600): a web page
// cannot read it, so a web page cannot make the server serve a folder.
import { keepTaskFile, taskPicFile } from "./taskpics.js";
import { rebuildHint, pkgVersion } from "./version.js";
import http from "node:http";
import type { AddressInfo } from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { execFileSync, spawn } from "node:child_process";
import { watch, type FSWatcher } from "chokidar";
import {
  apply,
  boardBackupInfo,
  boardPaths,
  readBoard,
  readProgress,
  restoreBoardBackup,
  shortFault,
  runsDir,
  ensureIgnores,
  hasSrc,
  sketchFile,
  findRoot,
  BoardError,
  MAX_COPY,
  type Board,
  type BoardNode,
  type Applied,
  type Op,
  type TextSize,
} from "./store.js";
import { resolveArtifact } from "./paths.js";
import { pipeFile } from "./filestream.js";
import { stampHtml } from "./stamp.js";
import { sha } from "./nodefile.js";
import { editStyle, editText, stepEdit, EditError } from "./handedit.js";
import { clipBlock, pasteBlock, deleteBlock } from "./handpaste.js";
import { frameText } from "./frametext.js";
import { framePlace } from "./frameplace.js";
import { frameWeight } from "./frameweight.js";
import { framePause } from "./framepause.js";
import { hubHtml, thumbFile, tilde } from "./hub.js";
import { startGuard, pickFolder, prepareFolder, makeProjectFolder } from "./hubstart.js";
import { watchState, watchesDir } from "./watches.js";
import { readCommentActivity, releaseDeadHolds } from "./holds.js";
import { addComment, answerComment, readComments, setCommentStatus, sendDrafts, removeDraft, moveComments, hasContext, isSent, type Comment, type Pin } from "./comments.js";
import { readAgents, dismissAgent } from "./agent-progress.js";
import { listSessions, picture, readStream, readTeam } from "./agent-stream.js";
import { AgentRunner, hasExternalWatch, type ApprovalDecision } from "./agent-runner.js";
import { cancelProviderLogin, detectProviders, getCachedCatalog, PROVIDERS, startProviderInstall, startProviderLogin, type ProviderId } from "./agent-detect.js";
import { saveProviderPref, withSavedModelOption } from "./agent-prefs.js";
import { canonicalRoot, firstConnection, getTrust, setPermissionMode, trustProject, type PermissionMode } from "./agent-trust.js";
import { Snaps, nodeFile, nodeRoot, artifactPath, loadedRefs } from "./snaps.js";
import { missingNodes } from "./storage.js";
import { readOwned } from "./owned.js";
import { pageShot, pageShotPart, TALL_PAGE_SIDE, dumpDom, videoShot, FRAME_PAGE, FRAME_PATH, frameUrl, frameSrcOk } from "./snapshot.js";
import { directRefs, missingRefs } from "./refs.js";
import { mediaKind } from "./media.js";
import { strokesBox, type Stroke } from "./strokes.js";
import { renderMarks, renderSketch, sketchesOnNode, contextDir, setMarksDrawn, clearMarksDrawn, pinPoint, writeTarget, renderTaskMarks, sweepContext, contextGone } from "./context.js";
import { addUploadFile, readFileHead, sniffMedia, UPLOAD_LIMIT, VIDEO_UPLOAD_LIMIT } from "./upload.js";
import { frameSettings } from "./framesettings.js";
import { frameState } from "./framestate.js";
import { stateSrc, isLocalPage } from "./pagestate.js";
import { FileWatch } from "./filewatch.js";
import { panFull, setPanFull } from "./pan.js";
import type { PreferenceOp } from "./preferences.js";
import { canvasDots, setCanvasDots } from "./dots.js";
import { gpuPrefs, setGpuPrefs } from "./gpu.js";
import { findBlock, readDecl } from "./settings.js";
import { cloneSettings, saveSettings, settingsInfo } from "./settingssave.js";
import { PANEL_PATH, settingsPanelPage } from "./settingspanel.js";
import {
  BUILD,
  DEFAULT_PORT,
  canvasOrigin,
  filesOrigin,
  readDaemon,
  writeDaemon,
  clearDaemon,
  readProjects,
  register,
  forget,
  type Project,
} from "./registry.js";

const UI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../ui-dist");

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".pdf": "application/pdf",
  ".wasm": "application/wasm",
};

/** .board/server.json of a project: what the CLI needs to link to it (`freym open`, the open page). */
export type ServerInfo = {
  pid: number;
  url: string;
  artifactBase: string;
  slug: string;
  port: number;
  /** Old fields: the same port for both since the one server. */
  canvasPort: number;
  artifactPort: number;
  startedAt: string;
};

/** The running server for this board, or null when none is alive. */
export function readServerInfo(root: string): ServerInfo | null {
  try {
    const info = JSON.parse(fs.readFileSync(boardPaths(root).server, "utf8")) as ServerInfo;
    process.kill(info.pid, 0); // throws when the process is gone
    return info;
  } catch {
    return null;
  }
}

export function openUrl(url: string) {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
  spawn(cmd, [url], { stdio: "ignore", detached: true }).unref();
}

const GZIP_EXTS = new Set([".html", ".htm", ".js", ".mjs", ".css", ".json", ".svg", ".txt", ".md"]);
const GZIP_MIN_BYTES = 1024;
const wantsGzip = (req: http.IncomingMessage) => /\bgzip\b/i.test(String(req.headers["accept-encoding"] ?? ""));
const sseHash = (s: string) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 12);

function parseLastEventId(raw: string | string[] | undefined): { b?: string; c?: string; s?: string } {
  const s = Array.isArray(raw) ? raw[0] : (raw ?? "");
  const out: { b?: string; c?: string; s?: string } = {};
  for (const part of s.split(",")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if ((k === "b" || k === "c" || k === "s") && /^[0-9a-f]{8,24}$/.test(v)) out[k] = v;
  }
  return out;
}

function send(res: http.ServerResponse, status: number, body: string, type = "text/plain; charset=utf-8") {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(body);
}
function sendJson(res: http.ServerResponse, status: number, data: unknown, req?: http.IncomingMessage) {
  const json = JSON.stringify(data);
  if (req && wantsGzip(req) && Buffer.byteLength(json) >= GZIP_MIN_BYTES) {
    const gz = zlib.gzipSync(json, { level: 6 });
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Encoding": "gzip",
      "Content-Length": gz.length,
      Vary: "Accept-Encoding",
      "Cache-Control": "no-store",
    });
    res.end(req.method === "HEAD" ? undefined : gz);
    return;
  }
  send(res, status, json, "application/json; charset=utf-8");
}

/**
 * What `/api/ops` answers: never a sketch's strokes, and no board after a `set` of a place or a size only
 *. The canvas shows that change already and the board event brings the rest: a drop of 20 nodes
 * was 20 answers with the whole board (18 MB) that nobody read.
 */
function opAnswer(op: Op, r: Applied) {
  const { sketch: _s, board, ...rest } = r;
  const box = op.op === "set" && Object.entries(op).every(([k, v]) => v === undefined || ["op", "id", "x", "y", "w", "h"].includes(k));
  return { ok: true, ...rest, ...(box ? {} : { board }) };
}

function sendFile(req: http.IncomingMessage, res: http.ServerResponse, file: string, cache = "no-store") {
  const size = fs.statSync(file).size;
  const ext = path.extname(file).toLowerCase();
  const type = TYPES[ext] ?? "application/octet-stream";
  const range = req.headers.range;
  if (range && size > 0) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (m && (m[1] || m[2])) {
      let start = m[1] ? Number(m[1]) : size - Number(m[2]);
      let end = m[1] && m[2] ? Number(m[2]) : size - 1;
      if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= size) {
        res.writeHead(416, { "Content-Range": `bytes */${size}`, "Cache-Control": cache });
        return res.end();
      }
      end = Math.min(end, size - 1);
      if (end < start) {
        res.writeHead(416, { "Content-Range": `bytes */${size}`, "Cache-Control": cache });
        return res.end();
      }
      const headers = {
        "Content-Type": type,
        "Content-Length": end - start + 1,
        "Content-Range": `bytes ${start}-${end}/${size}`,
        "Accept-Ranges": "bytes",
        "Cache-Control": cache,
      };
      if (req.method === "HEAD") return res.writeHead(206, headers).end();
      return pipeFile(res, file, { status: 206, headers }, { range: { start, end } });
    }
  }
  if (!range && size >= GZIP_MIN_BYTES && GZIP_EXTS.has(ext) && wantsGzip(req)) {
    const prevVary = res.getHeader("Vary");
    const prevStr = Array.isArray(prevVary) ? prevVary.join(", ") : typeof prevVary === "string" ? prevVary : "";
    const vary = prevStr && !/\baccept-encoding\b/i.test(prevStr) ? `${prevStr}, Accept-Encoding` : prevStr || "Accept-Encoding";
    const headers = {
      "Content-Type": type,
      "Content-Encoding": "gzip",
      Vary: vary,
      "Cache-Control": cache,
    };
    if (req.method === "HEAD") return res.writeHead(200, headers).end();
    return pipeFile(res, file, { headers }, { through: zlib.createGzip({ level: 6 }) });
  }
  const headers = {
    "Content-Type": type,
    "Content-Length": size,
    "Accept-Ranges": "bytes",
    "Cache-Control": cache,
  };
  if (req.method === "HEAD") return res.writeHead(200, headers).end();
  pipeFile(res, file, { headers });
}

/**
 * A request's body as text; TooLarge past `limit`, after the rest came in and was dropped: an answer
 * sent while the caller still writes is lost in about half of the tries from 3 MB up (the socket closes first).
 */
function readBody(req: http.IncomingMessage, limit = 64 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    let over = false;
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      if (over) return;
      body += chunk;
      if (body.length > limit) {
        over = true;
        body = "";
      }
    });
    req.on("end", () => (over ? reject(new TooLarge()) : resolve(body)));
    req.on("error", reject);
  });
}

/** The answer for a body that did not read: 413 over the limit (the canvas sends a comment again without its page), else 400. */
const badBody = (res: http.ServerResponse, e: unknown) =>
  e instanceof TooLarge ? sendJson(res, 413, { ok: false, error: "the request is too large" }) : sendJson(res, 400, { ok: false, error: "invalid JSON" });

/** A file only a script loads: after OFTEN changes in a minute its pages wait until it is quiet (`tooOften`). */
const OFTEN = 10;
const OFTEN_QUIET_MS = 5000;
/** Files that one page asks for, at most (`noteAsk`). */
const MAX_ASKS = 500;
/** Pen strokes (marks, sketches) are bigger than other requests. */
const STROKES_LIMIT = 1024 * 1024;
/**
 * A comment from the Mac's own canvas may carry the prototype's state (src/pagestate.ts): the DOM of up to a few
 * pages (each ≤ DOM_LIMIT, the canvas keeps the sum ≤ 6 MB).
 */
const COMMENT_LIMIT = 8 * 1024 * 1024;

class TooLarge extends Error {}

/** Streams the raw bytes of a request (an image or video upload) to a temp file; TooLarge past `limit`. */
function readToTempFile(req: http.IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    if (Number(req.headers["content-length"]) > limit) {
      req.resume(); // drain it; the answer closes the connection
      return reject(new TooLarge());
    }
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "freym-up-"));
    const tmp = path.join(dir, "upload.bin");
    const out = fs.createWriteStream(tmp);
    let size = 0;
    let settled = false;
    const fail = (e: unknown) => {
      if (settled) return;
      settled = true;
      out.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
      reject(e);
    };
    req.on("data", (c: Buffer) => {
      if (settled) return;
      size += c.length;
      if (size > limit) {
        req.resume();
        return fail(new TooLarge());
      }
      if (!out.write(c)) {
        req.pause();
        out.once("drain", () => !settled && req.resume());
      }
    });
    req.on("end", () => {
      if (!settled) out.end();
    });
    req.on("close", () => {
      if (!req.complete) fail(new Error("aborted"));
    });
    req.on("error", fail);
    out.on("error", fail);
    out.on("finish", () => {
      if (settled) return;
      settled = true;
      resolve(tmp);
    });
  });
}

/** Reads file paths currently on the macOS Finder pasteboard (`public.file-url`), or [] elsewhere. */
function readMacClipboardFiles(): string[] {
  if (process.platform !== "darwin") return [];
  const script =
    'ObjC.import("AppKit"); const pb = $.NSPasteboard.generalPasteboard; const items = pb.pasteboardItems; const out = []; ' +
    'for (let i = 0; i < (items ? items.count : 0); i++) { const u = items.objectAtIndex(i).stringForType("public.file-url"); ' +
    'if (u && !u.isNil()) { const p = $.NSURL.URLWithString(u).path; if (p && !p.isNil()) out.push(ObjC.unwrap(p)); } } JSON.stringify(out);';
  try {
    const raw = execFileSync("osascript", ["-l", "JavaScript", "-e", script], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"] });
    const parsed = JSON.parse(raw.trim()) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
  } catch {
    return [];
  }
}

/**
 * What the browser canvas may change over HTTP: move, resize and remove nodes, and bring a
 * removed one back by its id (⌘Z); text nodes (text, title size); a sketch from the pen
 * (numbers only); copies of its nodes (⌘C/⌘V); pages; the project's cover (a node id).
 * Never a src, a placeholder state or meta (those come from the CLI).
 */
function canvasOp(raw: unknown): Op | null {
  const o = raw as Record<string, unknown>;
  if (!o || typeof o !== "object") return null;
  const id = typeof o.id === "string" ? o.id : undefined;
  const geo = { x: o.x as number | undefined, y: o.y as number | undefined, w: o.w as number | undefined, h: o.h as number | undefined };
  const text = (k: string) => (typeof o[k] === "string" ? (o[k] as string) : undefined);
  switch (o.op) {
    case "rm":
      return id ? { op: "rm", id } : null;
    case "restore":
      return id ? { op: "restore", id } : null;
    case "set":
      return id
        ? {
            op: "set",
            id,
            ...geo,
            title: text("title"),
            text: text("text"),
            page: text("page"),
            size: text("size") as TextSize | undefined,
            ...(o.values !== undefined ? { values: o.values as Record<string, unknown> | null } : {}),
            // «Make default» on a settings node wired to a settings clone: the clone's own values (the file stays).
            ...(o.preset !== undefined ? { preset: o.preset as Record<string, unknown> | null } : {}),
          }
        : null;
    case "add":
      if (o.kind === "text") {
        return { op: "add", kind: "text", text: text("text"), style: o.style === "note" ? "note" : "title", size: text("size") as TextSize | undefined, page: text("page"), ...geo };
      }
      if (o.kind === "sketch") {
        return { op: "add", kind: "sketch", strokes: o.strokes, page: text("page"), x: geo.x, y: geo.y };
      }
      // A placeholder the user draws (plan §9): a task card; its comment is the brief.
      if (o.state === "pending") {
        return { op: "add", state: "pending", title: text("title") ?? "Task", agent: "you", page: text("page"), ...geo };
      }
      return null;
    // ⌘V: copies of nodes on this board (by id; the board picks the new files' names, never the canvas).
    case "copy": {
      if (!Array.isArray(o.items) || !o.items.length || o.items.length > MAX_COPY) return null;
      const items = o.items.map((it) => it as Record<string, unknown>);
      if (!items.every((it) => it && typeof it.id === "string")) return null;
      return {
        op: "copy",
        items: items.map((it) => ({ id: it.id as string, x: it.x as number | undefined, y: it.y as number | undefined, w: it.w as number | undefined, h: it.h as number | undefined })),
        page: text("page"),
        // «Clone at width» in a node's «…»: the same file at another size.
        ...(o.same === true ? { same: true } : {}),
      };
    }
    case "move-page": {
      const target = text("page");
      if (!target || !Array.isArray(o.ids) || !o.ids.length || o.ids.length > MAX_COPY) return null;
      if (!o.ids.every((x) => typeof x === "string" && x.length > 0)) return null;
      return { op: "move-page", ids: o.ids as string[], page: target };
    }
    case "page-add":
      return {
        op: "page-add",
        title: text("title") ?? "",
        ...(text("folder") ? { folder: text("folder") } : {}),
      };
    case "page-set":
      return id
        ? {
            op: "page-set",
            id,
            title: text("title"),
            index: o.index as number | undefined,
            topIndex: o.topIndex as number | undefined,
            archived: typeof o.archived === "boolean" ? o.archived : undefined,
            ...(o.folder === null ? { folder: null } : text("folder") !== undefined ? { folder: text("folder") } : {}),
          }
        : null;
    case "page-rm":
      return id ? { op: "page-rm", id, nodes: o.nodes === true } : null;
    case "folder-add":
      return { op: "folder-add", name: text("name") ?? "" };
    case "folder-set":
      return id
        ? {
            op: "folder-set",
            id,
            name: text("name"),
            index: o.index as number | undefined,
            pageIndex: o.pageIndex as number | undefined,
            topIndex: o.topIndex as number | undefined,
          }
        : null;
    case "folder-rm":
      return id ? { op: "folder-rm", id } : null;
    // The «…» on a node.
    case "cover-add":
    case "cover-rm":
      return id ? { op: o.op, id } : null;
    default:
      return null;
  }
}

type MarkBox = { x: number; y: number; w: number; h: number };
/** What the frame page (src/snapshot.ts FRAME_PAGE, `hint`) says of a comment's place, in px of the frame. */
type MarkHint = { el?: { selector: string; tag: string; text: string } | null; box?: MarkBox | null; pin?: { x: number; y: number; box: MarkBox } | null; scroll?: { x: number; y: number } };

/**
 * Added to an HTML page the canvas loads in a frame (Sec-Fetch-Dest: iframe), never to the file:
 * it tells the canvas where the page is scrolled, so a mark keeps the view it was drawn on. The
 * frame is on the files origin, so the canvas cannot read its scroll itself. Two numbers, nothing else;
 * the script takes itself out of the DOM at once, so the page's own CSS and scripts see the file's DOM.
 * Also the mouse inside the frame (at most 10 a second, never a finger): an active page takes the
 * pointer, and the live cursors (ui/Cursors.tsx) would stop at its edge.
 * A pinch in the frame (ctrl + wheel) is never the browser's page zoom: { freym: "pinch", x, y, dy, dm }
 * and the canvas zooms. A plain wheel still scrolls the page. Safari
 * sends a pinch twice: as ctrl +
 * wheel and as its own gesture events; a gesture event the frame did not stop zoomed the whole tab. The
 * frame stops them too and sends { freym: "pinch", x, y, ds } (the scale since the last one); while a
 * gesture runs and for 200 ms after it, its ctrl + wheel events are stopped and not sent (no double zoom).
 * Comment pins: only messages from the canvas (its parent window).
 *   { freym: "anchor", rid, x, y } → the element at that point of the view, the point's place in
 *     its box (0–1), and the point in px of the whole page: a new pin.
 *   { freym: "pins", list: [{ k, x, y, sel?, fx?, fy? }] } → where each pin is in the view now
 *     (the element if it is still there, else the page px less the scroll), again on every scroll
 *     and every change of the page's size: { freym: "pins", at: { k: [x, y] } }. Also after a scroll
 *     inside a box: once a frame, with the el-scroll message, and only when there are pins.
 *     An element that its box cuts away still has a place, over other content: `cut` puts such a point 1 px
 *     out of the view on that side, and the canvas shows the pin as for a page that scrolled (ui/pinModel.ts
 *     pinPoint). A point where the page does show the element (a menu placed out of its box) stays.
 * The scroll message also says how far the page can scroll (mx, my): the Edit tool scrolls a page with the
 * wheel only while it can go further, else the canvas pans.
 *   { freym: "scrollTo", x, y } / { freym: "scrollBy", dx, dy }: show a place; the wheel in the
 *     comment tool. Window scroll only, as for marks.
 *   { freym: "showPin", k, x?, y? }: show a pin of the list. Each box that cuts its element away is
 *     scrolled, then the window; nothing moves when the page shows the element. No element: scrollTo x, y (none: stay),
 *     and for 3 s it looks again (an app draws itself after its load), until the person scrolls or presses in the frame.
 *     Not scrollIntoView: that can scroll the canvas around the frame too.
 */
/** freym's own scripts in a page use the browser's own timers: they work while the page is stopped (src/framepause.ts). */
const REAL_TIMERS = `const{setTimeout,clearTimeout,setInterval,clearInterval,requestAnimationFrame,cancelAnimationFrame}=window[Symbol.for("freym.real")]||window;`;
const SCROLL_SCRIPT = `\n<script>(()=>{${REAL_TIMERS}document.currentScript&&document.currentScript.remove();if(parent===window)return;const post=m=>{try{parent.postMessage(m,"*")}catch(e){}};let t=0,pins=[];const H0=document.documentElement;const cut=(e,x,y)=>{if(y<0||y>innerHeight)return[x,y];for(let b=e.parentElement;b&&b!==document.body&&b!==H0;b=b.parentElement){const c=getComputedStyle(b);if(c.display==="inline"||c.display==="contents")continue;const r=b.getBoundingClientRect(),v=c.overflowY!=="visible"&&(y<r.top-1?-1:y>r.bottom+1?1:0),h=c.overflowX!=="visible"&&(x<r.left-1?-1:x>r.right+1?1:0);if(!v&&!h)continue;const t=document.elementFromPoint(x,y);if(t&&e.contains(t))break;return v?[x,v<0?-1:innerHeight+1]:[h<0?-1:innerWidth+1,y]}return[x,y]};const spot=p=>{let e=null;if(p.sel)try{e=document.querySelector(p.sel)}catch(_){}if(!e)return null;const r=e.getBoundingClientRect();return r.width||r.height?[e,r.left+p.fx*r.width,r.top+p.fy*r.height]:null};let pw=0;for(const n of["wheel","pointerdown","keydown"])addEventListener(n,()=>clearInterval(pw),{capture:true,passive:true});const show=k=>{const p=pins.find(p=>p.k===k),f=p&&spot(p);if(!f)return false;let[e,x,y]=f;const[a,b]=cut(e,x,y),out=(v,m)=>v<0||v>m;if(a===x&&b===y&&!out(x,innerWidth)&&!out(y,innerHeight))return true;const go=(o,dx,dy)=>{if(dx||dy)o.scrollBy({left:dx,top:dy,behavior:"smooth"})},far=(b,dx,dy)=>{if(!dx&&!dy)return[0,0];const l=b.scrollLeft,t=b.scrollTop,to=(left,top)=>b.scrollTo({left,top,behavior:"instant"});to(l+dx,t+dy);const r=[b.scrollLeft-l,b.scrollTop-t];to(l,t);return r};for(let b=e.parentElement;b&&b!==H0;b=b.parentElement){const c=getComputedStyle(b),can=v=>v==="auto"||v==="scroll",r=b.getBoundingClientRect();const[dx,dy]=far(b,can(c.overflowX)&&(x<r.left||x>r.right)?x-r.left-b.clientWidth/2:0,can(c.overflowY)&&(y<r.top||y>r.bottom)?y-r.top-b.clientHeight/2:0);go(b,dx,dy);x-=dx;y-=dy}go(window,out(x,innerWidth)?x-innerWidth/2:0,out(y,innerHeight)?y-innerHeight/3:0);return true};const at=()=>{const o={};for(const p of pins){let x=p.x-scrollX,y=p.y-scrollY;const f=spot(p);if(f)[x,y]=cut(...f);o[p.k]=[Math.round(x),Math.round(y)]}return o};const s=()=>{t=0;post({freym:"scroll",x:scrollX,y:scrollY,mx:Math.max(0,H0.scrollWidth-innerWidth),my:Math.max(0,H0.scrollHeight-innerHeight)});if(pins.length)post({freym:"pins",at:at()})};const q=()=>{t||(t=requestAnimationFrame(s))};addEventListener("scroll",q,{passive:true});addEventListener("resize",q);addEventListener("load",s);s();try{new ResizeObserver(q).observe(document.documentElement)}catch(e){}let p=0,x=0,y=0;addEventListener("pointermove",e=>{if(e.pointerType==="touch")return;x=e.clientX;y=e.clientY;p||(p=setTimeout(()=>{p=0;post({freym:"pointer",x,y})},100))},{passive:true});let gs=0,gl=1,gt=0;const G={capture:true,passive:false};addEventListener("wheel",e=>{if(!e.ctrlKey)return;e.preventDefault();if(gs||Date.now()-gt<200)return;post({freym:"pinch",x:e.clientX,y:e.clientY,dy:e.deltaY,dm:e.deltaMode})},G);addEventListener("gesturestart",e=>{e.preventDefault();gs=1;gl=1},G);addEventListener("gesturechange",e=>{e.preventDefault();const k=+e.scale;if(!(k>0))return;post({freym:"pinch",x:e.clientX,y:e.clientY,ds:k/gl});gl=k},G);addEventListener("gestureend",e=>{e.preventDefault();gs=0;gt=Date.now()},G);const TK=new Set(["KeyV","KeyH","KeyT","KeyN","KeyP","KeyC","KeyE","KeyI","KeyG","KeyA"]);const isEd=el=>!!(el&&el.closest&&el.closest("input,textarea,select,[contenteditable]:not([contenteditable='false'])"));addEventListener("keydown",e=>{if(e.defaultPrevented||isEd(e.target))return;const plain=!e.metaKey&&!e.ctrlKey&&!e.altKey;const fwd=e.key==="Escape"||(plain&&!e.shiftKey&&(TK.has(e.code)||e.code==="Space"))||(plain&&e.shiftKey&&e.code==="Digit1");if(!fwd)return;e.preventDefault();post({freym:"key",type:"keydown",key:e.key,code:e.code,shiftKey:e.shiftKey,metaKey:e.metaKey,ctrlKey:e.ctrlKey,altKey:e.altKey})});addEventListener("keyup",e=>{if(e.code==="Space"&&!isEd(e.target))post({freym:"key",type:"keyup",key:e.key,code:e.code,shiftKey:e.shiftKey,metaKey:e.metaKey,ctrlKey:e.ctrlKey,altKey:e.altKey})});const B=document.body,H=document.documentElement;const sel=e=>{const o=[];let top=false;for(;e&&e.nodeType===1&&o.length<8;e=e.parentElement){if(e===B||e===H){top=true;break}if(e.id&&document.querySelectorAll("#"+CSS.escape(e.id)).length===1){o.unshift("#"+CSS.escape(e.id));return o.join(" > ")}let s=e.tagName.toLowerCase();s+=[...e.classList].slice(0,2).map(c=>"."+CSS.escape(c)).join("");const sib=e.parentElement?[...e.parentElement.children].filter(x=>x.tagName===e.tagName):[];if(sib.length>1)s+=":nth-of-type("+(sib.indexOf(e)+1)+")";o.unshift(s)}return(top?"body > ":"")+o.join(" > ")};const els=new Set();let et=0;const ef=()=>{et=0;for(const el of els){if(!el.isConnected)continue;const sc=el===document.body?"body":sel(el);if(sc)post({freym:"el-scroll",sel:sc,x:Math.round(el.scrollLeft),y:Math.round(el.scrollTop)})}els.clear();if(pins.length)post({freym:"pins",at:at()})};document.addEventListener("scroll",e=>{const el=e.target;if(!el||el===document||el===(document.scrollingElement||H0)||el.nodeType!==1)return;els.add(el);et||(et=requestAnimationFrame(ef))},{capture:true,passive:true});addEventListener("message",e=>{if(e.source!==parent)return;const d=e.data;if(!d||typeof d!=="object")return;if(d.freym==="anchor"){const x=+d.x||0,y=+d.y||0,el=document.elementFromPoint(x,y);let a=null;if(el&&el!==B&&el!==H){const r=el.getBoundingClientRect();a={sel:sel(el),fx:r.width?Math.min(1,Math.max(0,(x-r.left)/r.width)):0,fy:r.height?Math.min(1,Math.max(0,(y-r.top)/r.height)):0,tag:el.tagName.toLowerCase(),text:(el.innerText||el.getAttribute("alt")||el.getAttribute("aria-label")||"").replace(/\\s+/g," ").trim().slice(0,120)}}post({freym:"anchor",rid:d.rid,x:Math.round(x+scrollX),y:Math.round(y+scrollY),sx:Math.round(scrollX),sy:Math.round(scrollY),el:a})}if(d.freym==="pins"&&Array.isArray(d.list)){pins=d.list.filter(p=>p&&typeof p==="object");s()}if(d.freym==="showPin"){clearInterval(pw);if(!show(d.k)){if(d.y!==undefined)scrollTo({left:Math.max(0,+d.x||0),top:Math.max(0,+d.y||0),behavior:"smooth"});let n=0;if(pins.some(p=>p.k===d.k&&p.sel))pw=setInterval(()=>{if(show(d.k)||++n>29)clearInterval(pw)},100)}}if(d.freym==="scrollTo")scrollTo({left:Math.max(0,+d.x||0),top:Math.max(0,+d.y||0),behavior:d.b==="instant"?"instant":"smooth"});if(d.freym==="scrollBy")scrollBy(+d.dx||0,+d.dy||0)})})()</script>\n`;

/**
 * The Edit tool (E) in a frame (the canvas side is
 * ui/edit/). Only from the canvas (its parent window); "edit-*" messages:
 *   { freym: "edit-hit", rid, x, y, below? } → the nearest selectable block with a source stamp
 *     (stamp.ts) under that point of the view (skips empty transparent overlays; `below` pierces
 *     a selected element to pick what is behind it): { freym: "edit", rid, fid, sha, stamped, el }.
 *   { freym: "edit-select", rid, at, sel? } → the same for a stamp (or, after a reload, the path).
 *   { freym: "edit-watch", sel, hover } → { freym: "boxes", fid, sel, hover, hoverLabel, parent,
 *     sibs } now and on every scroll (capture, including inner scroll boxes) and size change.
 *   { freym: "edit-preview", at, css, pin?, rid? } → inline style values while dragging/resizing;
 *     `pin` keeps the anchor edge fixed across centered/flex/clamped layouts and returns `{ tr }`
 *     when `rid` is set. { freym: "edit-cancel", at } puts the element's style back.
 *   { freym: "edit-apply", sha, at, moves, style } → after a write (or undo) of the file: the
 *     element gets the file's style value, the stamps move in place. No reload.
 */
const EDIT_SCRIPT = `\n<script>(()=>{
document.currentScript&&document.currentScript.remove();
if(parent===window)return;
const A="data-freym-at";
let sha=__SHA__;const ST=__ST__;
const FID=Math.random().toString(36).slice(2);
const post=m=>{try{parent.postMessage(m,"*")}catch(e){}};
const H=document.documentElement;
const B=()=>document.body;
const atOf=e=>{const v=e&&e.getAttribute?e.getAttribute(A):null;return v==null?null:+v};
const byAt=at=>at==null?null:document.querySelector("["+A+'="'+(+at)+'"]');
const REP=new Set(["img","svg","video","canvas"]);
const shown=e=>{
  const d=getComputedStyle(e).display;
  if(d==="none"||d==="contents")return false;
  const t=e.tagName.toLowerCase();
  if(e.namespaceURI&&e.namespaceURI!=="http://www.w3.org/1999/xhtml")return t==="svg";
  return d!=="inline"||REP.has(t);
};
const pick=e=>{for(;e&&e.nodeType===1;e=e.parentElement){if(e===H||e===B())return null;if(atOf(e)!=null&&shown(e))return e}return null};
const box=e=>{const r=e.getBoundingClientRect();return{x:r.left,y:r.top,w:r.width,h:r.height}};
const label=e=>{let s=e.tagName.toLowerCase();if(e.id)s+="#"+e.id;else if(e.classList&&e.classList.length)s+="."+e.classList[0];return s};
const CS=["display","position","box-sizing","translate","rotate","transform","width","height","min-width","min-height","max-width","max-height"];
const own=e=>[...e.childNodes].some(n=>n.nodeType===3&&n.textContent.trim());
const ghostOverlay=e=>{
  const t=e.tagName.toLowerCase();
  if(REP.has(t)||own(e))return false;
  const c=getComputedStyle(e);
  if(c.opacity==="0"||c.visibility==="hidden")return true;
  if(c.position!=="absolute"&&c.position!=="fixed")return false;
  const bg=c.backgroundColor||"";
  const clearBg=(!bg||/^(?:transparent|rgba?\\([^)]*,\\s*0\\)|color\\([^)]*\\/\\s*0\\))$/i.test(bg))&&c.backgroundImage==="none";
  const noBorder=parseFloat(c.borderTopWidth)===0&&parseFloat(c.borderRightWidth)===0&&parseFloat(c.borderBottomWidth)===0&&parseFloat(c.borderLeftWidth)===0;
  const noShadow=!c.boxShadow||c.boxShadow==="none";
  const noBlur=(!c.backdropFilter||c.backdropFilter==="none")&&(!c.webkitBackdropFilter||c.webkitBackdropFilter==="none");
  return clearBg&&noBorder&&noShadow&&noBlur;
};
const hitAt=(x,y,below)=>{
  const raw=document.elementsFromPoint(x,y);
  const seen=new Set(),list=[];
  const rawTop=raw[0]||null;
  for(const r of raw){const p=pick(r);if(!p||seen.has(p))continue;seen.add(p);list.push(p)}
  if(!list.length)return{el:null,unstamped:Boolean(rawTop&&rawTop!==H&&rawTop!==B()&&atOf(rawTop)==null)};
  const solid=list.filter(p=>!ghostOverlay(p));
  const pool=solid.length?solid:list;
  let el=pool[0];
  if(below!=null){
    const idx=pool.findIndex(p=>atOf(p)===+below);
    if(idx>=0&&idx+1<pool.length)el=pool[idx+1];
  }
  const unstamped=Boolean(rawTop&&rawTop!==H&&rawTop!==B()&&rawTop!==el&&atOf(rawTop)==null&&!REP.has(el.tagName.toLowerCase()));
  return{el,unstamped};
};
const directKids=e=>{
  const out=[];
  const walk=n=>{for(const k of n.children){if(getComputedStyle(k).display==="contents")walk(k);else if(atOf(k)!=null&&shown(k))out.push(k)}};
  walk(e);
  return out;
};
const hasText=e=>{
  if(own(e))return true;
  const ch=[...e.children];
  if(!ch.length)return false;
  let n=0;
  for(const c of ch){
    const t=c.tagName.toLowerCase();
    if(t==="svg"||t==="img"||t==="br")continue;
    if(shown(c))return false;
    if((c.textContent||"").trim())n++;
  }
  return n>0;
};
const sel=e=>{
  const o=[];let top=false;
  for(;e&&e.nodeType===1&&o.length<8;e=e.parentElement){
    if(e===B()||e===H){top=true;break}
    if(e.id&&document.querySelectorAll("#"+CSS.escape(e.id)).length===1){o.unshift("#"+CSS.escape(e.id));return o.join(" > ")}
    let s=e.tagName.toLowerCase();
    s+=[...e.classList].slice(0,2).map(c=>"."+CSS.escape(c)).join("");
    const sib=e.parentElement?[...e.parentElement.children].filter(x=>x.tagName===e.tagName):[];
    if(sib.length>1)s+=":nth-of-type("+(sib.indexOf(e)+1)+")";
    o.unshift(s);
  }
  return(top?"body > ":"")+o.join(" > ");
};
const info=(e,unstamped)=>{
  const c=getComputedStyle(e),cs={};
  for(const k of CS)cs[k]=c.getPropertyValue(k);
  const chain=[];
  for(let p=e;p&&p!==B()&&p!==H;p=p.parentElement)if(atOf(p)!=null&&shown(p))chain.unshift({at:atOf(p),tag:p.tagName.toLowerCase(),label:label(p)});
  const dk=directKids(e);
  const kids=dk.slice(0,30).map(k=>({at:atOf(k),tag:k.tagName.toLowerCase(),label:label(k)}));
  const par=e.parentElement;
  let prev=null,next=null,up=par;
  while(up&&up!==H&&up!==B()&&getComputedStyle(up).display==="contents")up=up.parentElement;
  if(up&&up!==H){const sib=directKids(up);const i=sib.indexOf(e);if(i>0)prev=atOf(sib[i-1]);if(i>=0&&i+1<sib.length)next=atOf(sib[i+1])}
  const pc=par&&par!==H?getComputedStyle(par):null;
  return{at:atOf(e),tag:e.tagName.toLowerCase(),label:label(e),box:box(e),style:e.getAttribute("style"),cs,chain,kids,prev,next,text:hasText(e),words:(e.innerText||"").replace(/\\s+/g," ").trim().slice(0,60),child:kids.length?kids[0].at:null,parent:pc?{at:atOf(par),box:box(par),display:pc.display,dir:pc.flexDirection}:null,sel:sel(e),ow:e instanceof HTMLElement?e.offsetWidth:null,oh:e instanceof HTMLElement?e.offsetHeight:null,pic:e.tagName==="IMG"?(e.currentSrc||null):null,...(unstamped?{unstamped:true}:{})};
};
let W={sel:null,hover:null},T=0;
const tick=()=>{
  T=0;
  const s=byAt(W.sel),h=byAt(W.hover);
  let parentBox=null;const sibs=[];
  if(s){const p=s.parentElement;if(p&&p!==H){parentBox=box(p);for(const k of p.children){if(k!==s&&sibs.length<40){const b=box(k);if(b.w||b.h)sibs.push(b)}}}}
  post({freym:"boxes",fid:FID,sel:s?box(s):null,hover:h?box(h):null,hoverLabel:h?label(h):null,parent:parentBox,sibs});
};
const q=()=>{if(W.sel==null&&W.hover==null)return;T||(T=requestAnimationFrame(tick))};
addEventListener("scroll",q,{passive:true,capture:true});
addEventListener("resize",q);
addEventListener("freym:boxes",q);
try{new ResizeObserver(q).observe(H)}catch(e){}
const orig=new Map();
const r1=n=>Math.round(n*10)/10;
const answer=(rid,e,u)=>post({freym:"edit",rid,fid:FID,sha,stamped:ST,el:e?info(e,u):null,...(u&&!e?{unstamped:true}:{})});
post({freym:"edit-ready",fid:FID,sha,stamped:ST});
addEventListener("message",ev=>{
  if(ev.source!==parent)return;
  const d=ev.data;
  if(!d||typeof d!=="object"||typeof d.freym!=="string"||d.freym.slice(0,5)!=="edit-")return;
  const k=d.freym;
  if(k==="edit-hit"){const r=ST?hitAt(+d.x||0,+d.y||0,d.below):{el:null,unstamped:false};return answer(d.rid,r.el,r.unstamped)}
  if(k==="edit-select"){let e=ST?byAt(d.at):null;if(!e&&ST&&typeof d.sel==="string"){try{e=pick(document.querySelector(d.sel))}catch(_){}}return answer(d.rid,e,false)}
  if(k==="edit-watch"){W={sel:d.sel==null?null:+d.sel,hover:d.hover==null?null:+d.hover};if(T)cancelAnimationFrame(T);T=0;return tick()}
  if(k==="edit-preview"){
    const e=byAt(d.at);
    if(!e||!d.css||typeof d.css!=="object"){if(d.rid)post({freym:"edit",rid:d.rid,fid:FID,tr:null});return}
    if(!orig.has(e))orig.set(e,e.getAttribute("style"));
    for(const p in d.css){const v=d.css[p];if(v==null)e.style.removeProperty(p);else e.style.setProperty(p,String(v))}
    let tr=null;
    if(d.pin&&typeof d.pin==="object"){
      const tx=+d.pin.tx||0,ty=+d.pin.ty||0;
      e.style.setProperty("translate",r1(tx)+"px "+r1(ty)+"px");
      const r=e.getBoundingClientRect();
      const dx=d.pin.x?(d.pin.x[0]==="l"?d.pin.x[1]-r.left:d.pin.x[1]-r.right):0;
      const dy=d.pin.y?(d.pin.y[0]==="t"?d.pin.y[1]-r.top:d.pin.y[1]-r.bottom):0;
      const fx=tx+(Math.abs(dx)>0.25?dx:0),fy=ty+(Math.abs(dy)>0.25?dy:0);
      if(!d.pin.hadInline&&Math.abs(fx)<0.1&&Math.abs(fy)<0.1){e.style.removeProperty("translate");tr=null}
      else{tr=r1(fx)+"px "+r1(fy)+"px";e.style.setProperty("translate",tr)}
    }
    tick();
    if(d.rid)post({freym:"edit",rid:d.rid,fid:FID,tr});
    return;
  }
  if(k==="edit-cancel"){const e=byAt(d.at);if(e&&orig.has(e)){const o=orig.get(e);if(o==null)e.removeAttribute("style");else e.setAttribute("style",o);orig.delete(e)}return tick()}
  if(k==="edit-apply"){
    if(!Array.isArray(d.moves))return location.reload();
    const e=byAt(+d.at);
    if(d.remove){
      if(!e)return location.reload();
      if(W.sel!=null&&e.contains(byAt(W.sel)))W.sel=null;
      if(W.hover!=null&&e.contains(byAt(W.hover)))W.hover=null;
      e.remove();orig.delete(e);
    }else if(e){if(d.style==null)e.removeAttribute("style");else e.setAttribute("style",String(d.style));orig.delete(e)}
    const mv=d.moves;
    const mvAt=v=>{let dl=0;for(const m of mv){if(v>=m[0])dl=+m[1];else break}return v+dl};
    if(mv.length){
      for(const x of document.querySelectorAll("["+A+"]")){const v=+x.getAttribute(A),nv=mvAt(v);if(nv!==v)x.setAttribute(A,String(nv))}
      if(W.sel!=null)W.sel=mvAt(W.sel);
      if(W.hover!=null)W.hover=mvAt(W.hover);
    }
    if(typeof d.sha==="string")sha=d.sha;
    return tick();
  }
});
})()</script>\n`;

const editScript = (fileSha: string, stamped: boolean) => EDIT_SCRIPT.replace("__SHA__", JSON.stringify(fileSha)).replace("__ST__", String(stamped));
/** Typing in a block (src/frametext.ts), for a stamped page only. */
const TEXT_SCRIPT = `\n<script>(${frameText.toString()})()</script>\n`;
/** A copied block shown in a page before it is written (src/frameplace.ts), for a stamped page only. */
const PLACE_SCRIPT = `\n<script>(${framePlace.toString()})()</script>\n`;
/** A settings node's page (src/framesettings.ts): only for a page that has a settings block. */
const SETTINGS_SCRIPT = `\n<script>(${frameSettings.toString()})()</script>\n`;
/** A comment's state (src/framestate.ts): the clicks and, on the canvas's ask, the frame's address and DOM. */
const STATE_SCRIPT = `\n<script>(()=>{${REAL_TIMERS}(${frameState.toString()})()})()</script>\n`;
/** Does the page keep moving (frameweight.ts, src/livepages.ts)? Early in the page: before its own scripts. */
const WEIGHT_SCRIPT = `<script>(${frameWeight.toString()})()</script><script>(${framePause.toString()})()</script>`;

/**
 * Where WEIGHT_SCRIPT goes: right after the first `<head …>` tag, else after `<html …>`, else after the
 * doctype, else at the start. Only the first 8 KB are read; a comment that holds one of those tags can
 * move the place, and the script then runs a little later (it still works, it only counts less).
 */
export function earlyAt(html: string): number {
  const top = html.slice(0, 8192);
  for (const re of [/<head\b[^>]*>/i, /<html\b[^>]*>/i, /<!doctype\b[^>]*>/i]) {
    const m = re.exec(top);
    if (m) return m.index + m[0].length;
  }
  return 0;
}

/**
 * Synchronous <head> pre-apply of active Settings values (`?_fset=<base64url JSON>`), validated strictly
 * against the page's own `<script type="application/freym-settings">` declaration. Runs before any page
 * scripts or first paint so pages never flash default options and reload sections a second time.
 */
function preSettingsScript(req: http.IncomingMessage, text: string): string {
  const rawUrl = req.url ?? "";
  if (!rawUrl.includes("_fset=")) return "";
  let encoded = "";
  try {
    encoded = new URL(rawUrl, "http://local").searchParams.get("_fset") ?? "";
  } catch {
    return "";
  }
  if (!encoded || encoded.length > 12_000) return "";
  let values: Record<string, unknown>;
  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "";
    values = parsed as Record<string, unknown>;
  } catch {
    return "";
  }
  const decl = readDecl(text);
  if (!decl) return "";
  const ownVars: string[] = [];
  const ownAttrs: [string, string][] = [];
  const styles: [string, string][] = [];
  const attrs: [string, string][] = [];
  const resolved: Record<string, unknown> = {};
  for (const [k, p] of Object.entries(decl.params)) {
    if (!p || typeof p !== "object") continue;
    resolved[k] = p.default;
    const varOk = typeof p.var === "string" && /^--[A-Za-z0-9_-]{1,60}$/.test(p.var);
    const attrName = typeof p.attr === "string" ? "data-" + p.attr.replace(/^data-/, "") : "";
    const attrOk = Boolean(attrName && /^data-[a-z][a-z0-9-]{0,40}$/.test(attrName));
    if (varOk) ownVars.push(p.var!);
    if (attrOk) ownAttrs.push([p.attr!, attrName]);
    if (!Object.prototype.hasOwnProperty.call(values, k)) continue;
    const v = values[k];
    if (v === undefined || v === null) continue;
    if (Array.isArray(p.options) && !p.options.some((o) => String(o) === String(v))) continue;
    resolved[k] = v;
    const isToggle = p.type === "toggle";
    if (varOk) styles.push([p.var!, isToggle ? (v ? "1" : "0") : String(v)]);
    if (attrOk) attrs.push([attrName, isToggle ? (v ? "true" : "false") : String(v)]);
  }
  if (!styles.length && !attrs.length) return "";
  const payload = JSON.stringify({ ownVars, ownAttrs, styles, attrs, resolved }).replace(/</g, "\\u003c");
  return `<script>(function(d){try{if(document.currentScript)document.currentScript.remove();}catch(e){}var r=document.documentElement,o={style:{},attr:{}},i;for(i=0;i<d.ownVars.length;i++)o.style[d.ownVars[i]]=r.style.getPropertyValue(d.ownVars[i]);for(i=0;i<d.ownAttrs.length;i++)o.attr[d.ownAttrs[i][0]]=r.getAttribute(d.ownAttrs[i][1]);window.__freymOwn=o;window.__freymSettings=d.resolved;for(i=0;i<d.styles.length;i++)r.style.setProperty(d.styles[i][0],d.styles[i][1]);for(i=0;i<d.attrs.length;i++)r.setAttribute(d.attrs[i][0],d.attrs[i][1]);})(${payload})</script>`;
}

/**
 * A page for a canvas frame: the file with source stamps (stamp.ts) + SCROLL_SCRIPT + EDIT_SCRIPT
 * (+ TEXT_SCRIPT) at its end (after </html> the parser puts them in the body). A file that is not
 * valid UTF-8 goes as its bytes, without stamps (the Edit tool then says it cannot edit the page).
 */
function sendFrameHtml(req: http.IncomingMessage, res: http.ServerResponse, file: string) {
  const raw = fs.readFileSync(file);
  const text = raw.toString("utf8");
  const utf8 = Buffer.from(text).equals(raw);
  const hasSettings = Boolean(findBlock(text));
  const preSettings = utf8 && hasSettings ? preSettingsScript(req, text) : "";
  const page = utf8 ? stampHtml(text) : { html: "", stamped: false };
  // The weight probe (and any synchronous settings pre-apply) go early in <head>, before the page's own scripts.
  const html = page.stamped ? page.html : utf8 ? text : null;
  const early = html === null ? -1 : earlyAt(html);
  const earlyInject = WEIGHT_SCRIPT + preSettings;
  const head = html === null ? [raw, Buffer.from(earlyInject)] : [Buffer.from(html.slice(0, early)), Buffer.from(earlyInject), Buffer.from(html.slice(early))];
  const parts = [...head, Buffer.from(SCROLL_SCRIPT), Buffer.from(STATE_SCRIPT), Buffer.from(editScript(sha(text), page.stamped))];
  if (page.stamped) parts.push(Buffer.from(TEXT_SCRIPT), Buffer.from(PLACE_SCRIPT));
  if (hasSettings) parts.push(Buffer.from(SETTINGS_SCRIPT));
  const body = Buffer.concat(parts);
  if (body.length >= GZIP_MIN_BYTES && wantsGzip(req)) {
    const gz = zlib.gzipSync(body, { level: 6 });
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Encoding": "gzip",
      "Content-Length": gz.length,
      Vary: "Accept-Encoding",
      "Cache-Control": "no-store",
    });
    res.end(req.method === "HEAD" ? undefined : gz);
    return;
  }
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Length": body.length, "Cache-Control": "no-store" });
  res.end(req.method === "HEAD" ? undefined : body);
}

/** One project inside the server: its watchers, pictures, SSE clients and handlers. */

/** SSE payloads above this size coalesce rapid bursts so huge boards don't saturate tabs. */
const LARGE_SSE_BYTES = 128 * 1024;
const LARGE_LOCAL_GAP_MS = 250;
class ProjectHost {
  readonly canvas: string;
  readonly files: string;
  private clients = new Set<http.ServerResponse>();
  clientCount(): number {
    return this.clients.size;
  }
  private snaps: Snaps;
  private viewPage: string | undefined;
  /** The canvas's nodes in view with no picture yet: their pictures come before the rest. */
  private inView = new Set<string>();
  private lastBoardJson = "";
  private lastBoardHash = "";
  private lastBoardLocalAt = 0;
  private lastCommentsHash = "";
  private lastSnapsJson = "";
  private lastSnapsHash = "";
  private lastStaleJson = "";
  private watched = new Map<string, Set<string>>(); // absolute path → the node srcs that use it
  /** Of them: the files that only a page's script loads (src/loads.ts), and when each changed in the last minute. */
  private loadedOnly = new Set<string>();
  private changedAt = new Map<string, number[]>();
  /** A file → the files that asked for it by name (their address is in the request): what a page on a canvas loads now. */
  private asks = new Map<string, Set<string>>();
  /** Last observed `ino:mtimeMs:size` per watched path: an event with nothing new in the file says nothing. */
  private fileStamps = new Map<string, string>();
  /** Watched paths that are not there (now). */
  private droppedFiles = new Set<string>();
  /** The node files and what they refer to (src/filewatch.ts): folders, never one open file per file. */
  private fileWatch: FileWatch;
  private latePoll: NodeJS.Timeout;
  private boardWatcher: FSWatcher;
  private runsWatcher: FSWatcher;
  /** Running watches (.board/watches/, src/watches.ts): the canvas's «waiting» panel says whether an agent takes comments. */
  private watchesWatcher: FSWatcher;
  /** Watch and comment-owner processes can end without a file change: check them now and then. */
  private watchPoll: NodeJS.Timeout;
  private watchPollTick = 0;
  private agentsPoll: NodeJS.Timeout;
  private agentsSent = "";
  private watchSent = "";
  private commentsSent = "";
  private commentsStamp = "";
  private commentsHasActive = false;
  private boardCache: { stamp: string; board: Board } | null = null;
  /** Comments whose pictures are being drawn now, and those to draw once more after that (drawMarks). */
  private drawing = new Set<string>();
  private drawAgain = new Set<string>();
  /** Comments to draw again (redrawGone), and whether its one runner runs. */
  private redrawQueue = new Set<string>();
  private redrawing = false;
  /** Old comment pictures go once an hour (sweepContext). */
  private contextSweep: NodeJS.Timeout;
  /** The ids of nodes whose file is not on this Mac, as last sent to the canvases. */
  private missingSent = "";
  private timers = new Map<string, NodeJS.Timeout>();
  private progressTimer: NodeJS.Timeout | undefined;
  private progressSent = 0;
  private progressJson = "";
  private paths: ReturnType<typeof boardPaths>;
  constructor(
    readonly project: Project,
    readonly port: number,
    private log: (line: string) => void,
    private agentRunner: AgentRunner = new AgentRunner(),
  ) {
    const root = project.root;
    this.paths = boardPaths(root);
    this.canvas = canvasOrigin(project.slug, port);
    this.files = filesOrigin(project.slug, port);
    ensureIgnores(root);
    try {
      this.viewPage = (JSON.parse(fs.readFileSync(path.join(this.paths.dir, "view.json"), "utf8")) as { page?: string }).page;
    } catch {
      /* no view yet */
    }
    // Pictures: the canvas shows them instead of live pages (see snaps.ts).
    // `stale` with them: the pages whose picture is old (a resize, an edit) run live until the new one comes.
    this.snaps = new Snaps(root, () => this.files, () => this.later("snaps", 150, () => this.sendSnaps()), (l) =>
      this.log(`${project.slug}: ${l}`),
    );
    this.snaps.onLoads = () => this.resnap();
    this.snaps.priority = (n) => (this.inView.has(n.id) ? 3 : n.page === this.viewPage ? 2 : 0);

    // --- watchers: board.json → "board"; each node file and the files it refers to → "file" ---
    this.fileWatch = new FileWatch(root, (abs) => this.fileTouched(abs), (e) => this.log(`file watch: ${e.message}`));
    this.commentsSent = "";
    // Hydrate any persisted managed agent tabs for this project before checking holds.
    this.agentRunner.restoreProject(root);
    // Release any comment holds orphaned by a dead PID or a previous server instance on startup.
    void releaseDeadHolds(root, this.activeManagedSessions())
      .then((ids) => {
        if (ids.length) {
          this.log(`released ${ids.length} orphaned comment hold(s) from previous session`);
          this.sendComments();
        }
      })
      .catch(() => {});
    this.boardWatcher = watch(this.paths.dir, { ignoreInitial: true, depth: 0 });
    this.boardWatcher.on("all", (_e, file) => {
      const name = path.basename(file);
      if (name === "comments.json") {
        this.redrawGone();
        return this.sendComments();
      }
      if (name !== "board.json") return;
      this.later("board", 30, () => this.boardChanged());
      this.later("board-again", 120, () => this.boardAgain());
    });
    // --- progress (.board/runs/): agents may write it often; the canvas gets at most one update a second
    fs.mkdirSync(runsDir(root), { recursive: true });
    this.agentsSent = JSON.stringify(readAgents(root));
    this.runsWatcher = watch(runsDir(root), { ignoreInitial: true, depth: 0 });
    this.runsWatcher.on("all", (_e, file) => {
      const base = path.basename(file);
      if (base.startsWith("agent-") || base === "agent-dismissed.json") this.sendAgents();
      else this.sendProgress();
    });
    // --- watches (.board/watches/<pid>.json): a watch that starts or ends → "watch", at once
    fs.mkdirSync(watchesDir(root), { recursive: true });
    this.watchSent = JSON.stringify(watchState(root));
    this.watchesWatcher = watch(watchesDir(root), { ignoreInitial: true, depth: 0 });
    this.watchesWatcher.on("all", () => this.sendWatch());
    this.watchPoll = setInterval(() => {
      this.watchPollTick++;
      this.boardAgain(); // an event that never came
      if (this.clients.size === 0) {
        // No open canvas tabs: skip SSE polls and recheck dropped/replaced files once a minute instead of every 10 s.
        if (this.watchPollTick % 6 === 0) this.recheckFiles();
        return;
      }
      this.sendWatch();
      this.sendComments(true);
      this.recheckFiles();
      this.sendMissing(); // a node file that comes back
    }, 10_000);
    this.latePoll = setInterval(() => {
      if (this.clients.size > 0) this.lateFiles();
    }, 1000);
    // Live local agent progress (Claude Code, Codex, Antigravity): poll only while a canvas tab is open.
    this.agentsPoll = setInterval(() => {
      if (this.clients.size > 0) this.sendAgents();
    }, 5000);

    // Comment pictures: closed for a day → gone (a minute after start, then hourly); reopened with none → drawn again.
    this.contextSweep = setInterval(() => this.sweepContext(), 3600_000);
    this.contextSweep.unref();
    setTimeout(() => this.sweepContext(), Number(process.env.FREYM_CONTEXT_SWEEP_DELAY_MS) || 60_000).unref();
    this.redrawGone();

    this.boardSeen = this.statStamp(this.paths.file); // before the read, as in boardChanged
    const start = readBoard(root);
    this.syncFileWatch(start);
    this.snaps.sync(start.nodes.filter(hasSrc));
    this.snaps.prune(start.nodes.filter(hasSrc));

    const info: ServerInfo = {
      pid: process.pid,
      url: this.canvas,
      artifactBase: this.files,
      slug: project.slug,
      port,
      canvasPort: port,
      artifactPort: port,
      startedAt: new Date().toISOString(),
    };
    fs.writeFileSync(this.paths.server, JSON.stringify(info, null, 2) + "\n");
  }

  get root() {
    return this.project.root;
  }

  private safe(fn: () => void) {
    try {
      fn();
    } catch (e) {
      this.log(`${this.project.slug}: ${(e as Error).message}`);
    }
  }

  private later(key: string, ms: number, fn: () => void) {
    clearTimeout(this.timers.get(key));
    this.timers.set(key, setTimeout(fn, ms));
  }

  broadcast(event: string, data: unknown) {
    if (this.clients.size === 0) return;
    this.writeClients(this.clients, event, JSON.stringify(data));
  }


  private sseId(): string {
    const parts: string[] = [];
    if (this.lastBoardHash) parts.push(`b=${this.lastBoardHash}`);
    if (this.lastCommentsHash) parts.push(`c=${this.lastCommentsHash}`);
    if (this.lastSnapsHash) parts.push(`s=${this.lastSnapsHash}`);
    return parts.join(",");
  }

  private writeClients(clients: Set<http.ServerResponse>, event: string, json: string, id?: string) {
    if (clients.size === 0) return;
    const msg = `${id ? `id: ${id}\n` : ""}event: ${event}\ndata: ${json}\n\n`;
    for (const c of clients) c.write(msg);
  }

  /** Coalesce rapid broadcasts of large boards so node bursts don't flood local tabs. */
  private sendBoard(board: Board) {
    if (this.clients.size === 0) return;
    const json = JSON.stringify(board);
    if (json === this.lastBoardJson) return;
    this.lastBoardJson = json;
    this.lastBoardHash = sseHash(json);
    const id = this.sseId();
    if (json.length < LARGE_SSE_BYTES) {
      this.writeClients(this.clients, "board", json, id);
      return;
    }
    const now = Date.now();
    const wait = LARGE_LOCAL_GAP_MS - (now - this.lastBoardLocalAt);
    if (wait <= 0) {
      clearTimeout(this.timers.get("board-sse-local"));
      this.lastBoardLocalAt = now;
      this.writeClients(this.clients, "board", json, id);
    } else {
      this.later("board-sse-local", wait, () => {
        this.lastBoardLocalAt = Date.now();
        this.writeClients(this.clients, "board", this.lastBoardJson, this.sseId());
      });
    }
  }

  private sendSnaps() {
    if (this.clients.size === 0) return;
    const snapsJson = JSON.stringify(this.snaps.map());
    const staleJson = JSON.stringify(this.snaps.stale());
    if (staleJson !== this.lastStaleJson) {
      this.lastStaleJson = staleJson;
      this.writeClients(this.clients, "stale", staleJson);
    }
    if (snapsJson === this.lastSnapsJson) return;
    this.lastSnapsJson = snapsJson;
    this.lastSnapsHash = sseHash(snapsJson);
    const id = this.sseId();
    this.writeClients(this.clients, "snaps", snapsJson, id);
  }

  ping() {
    for (const c of this.clients) c.write(": ping\n\n");
  }

  private resnap() {
    this.later("resnap", 100, () =>
      this.safe(() => {
        const board = readBoard(this.root);
        this.snaps.sync(board.nodes.filter(hasSrc));
        this.syncFileWatch(board); // a page that now refers to other files
      }),
    );
  }

  private statStamp(abs: string): string | null {
    try {
      const st = fs.statSync(abs, { throwIfNoEntry: false });
      if (!st?.isFile()) return null; // a folder with a file's name (`v1.2/`) is not one
      return `${st.ino}:${st.mtimeMs}:${st.size}`;
    } catch {
      return null;
    }
  }

  /** The watch tells of this file: written, removed, back, or a folder on its way moved. */
  private fileTouched(abs: string) {
    if (!this.watched.has(abs)) return;
    const stamp = this.statStamp(abs);
    const prev = this.fileStamps.get(abs);
    if (stamp === (prev ?? null)) return;
    if (!stamp) {
      this.droppedFiles.add(abs);
      this.fileStamps.delete(abs);
      this.sendMissing();
      this.scheduleFileRecheck(0); // a build that empties its folder first: the file may come back without a word
      return;
    }
    if (this.loadedOnly.has(abs) && this.tooOften(abs)) {
      this.fileStamps.set(abs, stamp);
      this.later(`often:${abs}`, OFTEN_QUIET_MS, () => this.notifyFile(abs));
      return;
    }
    this.notifyFile(abs); // and the watch again for what the page refers to now (resnap)
    if (prev === undefined) this.sendMissing();
  }

  /**
   * A file that only the page's script loads and that some program writes all the time (a status file the page asks for
   * again and again): the page reads it by itself, and a reload each time would throw away its state. After OFTEN
   * changes in a minute the page loads again only when the file is quiet.
   */
  private tooOften(abs: string): boolean {
    const now = Date.now();
    const times = [...(this.changedAt.get(abs) ?? []).filter((t) => now - t < 60_000), now].slice(-OFTEN - 1);
    this.changedAt.set(abs, times);
    return times.length > OFTEN;
  }

  private notifyFile(abs: string) {
    this.droppedFiles.delete(abs);
    const stamp = this.statStamp(abs);
    if (stamp) this.fileStamps.set(abs, stamp);
    // An HTML page's sha goes with it: the Edit tool skips the reload of its own write.
    const srcs = this.watched.get(abs);
    for (const src of srcs ?? [])
      this.later(`file:${src}`, 60, () => {
        let fileSha: string | undefined;
        if (/\.html?$/i.test(abs)) {
          try {
            fileSha = sha(fs.readFileSync(abs, "utf8"));
          } catch {
            /* gone already */
          }
        }
        this.broadcast("file", { src, sha: fileSha });
      });
    if (srcs) this.resnap();
  }

  private scheduleFileRecheck(attempt = 0) {
    const delays = [400, 1500, 4000];
    if (attempt >= delays.length || !this.droppedFiles.size) return;
    this.later("file-recheck", delays[attempt], () => {
      this.recheckFiles();
      if (this.droppedFiles.size) this.scheduleFileRecheck(attempt + 1);
    });
  }

  /** A file that a page names and that was not there: here now? */
  private lateFiles() {
    for (const f of this.droppedFiles) if (this.watched.has(f) && this.statStamp(f)) return this.recheckFiles();
  }

  /** The files again without the watch: an event that never came, a file that returns or is replaced by a new inode. */
  private recheckFiles() {
    this.safe(() => {
      let htmlRecovered = false;
      let anyChanged = false;
      for (const abs of [...this.watched.keys()]) {
        const stamp = this.statStamp(abs);
        if (!stamp) {
          this.droppedFiles.add(abs);
          this.fileStamps.delete(abs);
          continue;
        }
        const prev = this.fileStamps.get(abs);
        const prevIno = prev?.split(":")[0];
        const ino = stamp.split(":")[0];
        const reattach = this.droppedFiles.has(abs) || (prevIno !== undefined && prevIno !== ino);
        if (reattach) {
          this.droppedFiles.delete(abs);
          this.notifyFile(abs);
          anyChanged = true;
          if (/\.html?$/i.test(abs)) htmlRecovered = true;
        } else if (prev === undefined) {
          this.fileStamps.set(abs, stamp);
        } else if (stamp !== prev) {
          this.notifyFile(abs);
          anyChanged = true;
        }
      }
      if (htmlRecovered) this.syncFileWatch(this.readBoardCached());
      else if (anyChanged) this.fileWatch.set(this.watched.keys()); // a folder that was made again
      if (anyChanged) this.sendMissing();
    });
  }

  /** The board file as this server last sent it on (`boardAgain` compares with it). */
  private boardSeen: string | null = null;

  private boardChanged() {
    this.safe(() => {
      this.boardSeen = this.statStamp(this.paths.file); // before the read: a write after it counts as new
      this.boardCache = null;
      const board = this.readBoardCached();
      this.sendBoard(board);
      this.sendMissing(board);
      this.sendProgress();
      this.syncFileWatch(board);
      this.snaps.sync(board.nodes.filter(hasSrc), true);
    });
  }

  /**
   * A second look: chokidar drops each further change of a file for 50 ms after an event. A write 30 to
   * 50 ms after the event of the one before it came after the read and had no event of its own: each open canvas
   * showed the old board until the next write.
   */
  private boardAgain() {
    const stamp = this.statStamp(this.paths.file);
    if (stamp && stamp !== this.boardSeen) this.boardChanged(); // also after board.json was away
  }

  private syncFileWatch(board: Board) {
    const next = new Map<string, Set<string>>();
    const use = (abs: string, src: string) => (next.get(abs) ?? next.set(abs, new Set()).get(abs)!).add(src);
    const loaded: [string, string][] = [];
    for (const n of board.nodes.filter(hasSrc)) {
      const file = nodeFile(this.root, n);
      if (!file) continue;
      use(file, n.src);
      const root = nodeRoot(this.root, n);
      for (const ref of [...directRefs(file, root), ...missingRefs(file, root)]) use(ref, n.src);
      for (const abs of loadedRefs(this.root, n)) loaded.push([abs, n.src]);
      for (const abs of this.askedFrom(file)) loaded.push([abs, n.src]);
    }
    // What a page loaded for its picture and its text does not name (src/loads.ts).
    this.loadedOnly = new Set(loaded.map(([abs]) => abs).filter((abs) => !next.has(abs)));
    for (const abs of this.changedAt.keys()) if (!this.loadedOnly.has(abs)) this.changedAt.delete(abs);
    for (const [abs, src] of loaded) use(abs, src);
    const added = [...next.keys()].filter((k) => !this.watched.has(k));
    const removed = [...this.watched.keys()].filter((k) => !next.has(k));
    for (const abs of removed) {
      this.fileStamps.delete(abs);
      this.droppedFiles.delete(abs);
    }
    for (const abs of added) {
      const stamp = this.statStamp(abs);
      if (stamp) this.fileStamps.set(abs, stamp);
      else this.droppedFiles.add(abs);
    }
    this.watched = next;
    if (added.length || removed.length) this.fileWatch.set(next.keys());
  }

  /**
   * A page (or a frame, a style or a script in it) asked for this file. What it loads after its picture (a scroll, a
   * step of a demo) is not in the picture's list (src/loads.ts), and a change of it must reach the live page too. It
   * does not touch the picture's name.
   */
  private noteAsk(req: http.IncomingMessage, abs: string) {
    const from = req.headers.referer;
    if (!from?.startsWith(`${this.files}/`)) return;
    const by = URL.canParse(from) ? this.fileOf(new URL(from).pathname) : null;
    if (!by || by === abs) return;
    const had = this.asks.get(by) ?? new Set<string>();
    if (had.has(abs) || had.size >= MAX_ASKS || (!had.size && this.asks.size >= MAX_ASKS * 10)) return;
    this.asks.set(by, had.add(abs));
    if (!this.watched.has(abs)) this.later("asks", 1000, () => this.safe(() => this.syncFileWatch(this.readBoardCached())));
  }

  /** All that this page asked for, itself or through what it asked for. */
  private askedFrom(page: string): Set<string> {
    const out = new Set<string>();
    const queue = [page];
    for (const f of queue)
      for (const abs of this.asks.get(f) ?? [])
        if (abs !== page && !out.has(abs) && out.size < MAX_ASKS) {
          out.add(abs);
          queue.push(abs);
        }
    return out;
  }

  /** The file behind a path of the files origin (`/<path>`, `/~<id>/<path>`), or null. */
  private fileOf(pathname: string): string | null {
    const ext = /^\/~([\w-]+)(\/.*)?$/.exec(pathname);
    const node = ext && this.readBoardCached().nodes.filter(hasSrc).find((n) => n.id === ext[1] && path.isAbsolute(n.src));
    if (ext && !node) return null;
    const r = node ? resolveArtifact(node.root ?? path.dirname(node.src), ext![2] ?? "/") : resolveArtifact(this.root, pathname);
    return "file" in r ? r.file : null;
  }

  private readBoardCached(): Board {
    const stamp = this.statStamp(this.paths.file);
    if (stamp && this.boardCache?.stamp === stamp) return this.boardCache.board;
    const board = readBoard(this.root);
    this.boardCache = stamp ? { stamp, board } : null;
    return board;
  }

  private commentsSourceStamp(): string {
    const cf = this.statStamp(path.join(this.paths.dir, "comments.json")) ?? "-";
    return cf;
  }

  private activeManagedSessions(): ReadonlySet<string> {
    return this.agentRunner.activeSessionIds(this.root);
  }

  /** Trigger an immediate SSE comments refresh (e.g. after auto-resuming held comments on startup). */
  notifyCommentsChanged(): void {
    this.sendComments();
  }

  /** Comments plus current owner activity, without persisting the process check. */
  private sendComments(fromPoll = false) {
    if (!fromPoll) this.commentsStamp = "";
    if (this.clients.size === 0) return;
    this.later("comments", 30, () =>
      this.safe(() => {
        if (this.clients.size === 0) return;
        const stamp = this.commentsSourceStamp();
        // `workActive` only flips true→false as time passes or a PID exits, so unchanged files with none active cannot change.
        if (fromPoll && stamp === this.commentsStamp && !this.commentsHasActive) return;
        const data = readCommentActivity(this.root, Date.now(), this.activeManagedSessions());
        this.commentsStamp = stamp;
        this.commentsHasActive = data.comments.some((c) => c.workActive);
        const json = JSON.stringify(data);
        if (json === this.commentsSent) return;
        this.commentsSent = json;
        this.lastCommentsHash = sseHash(json);
        const id = this.sseId();
        this.writeClients(this.clients, "comments", json, id);
      }),
    );
  }

  /** `missing` to the canvases, only when it changed (storage plan §10). */
  private sendMissing(board?: Board) {
    if (this.clients.size === 0) return;
    this.later("missing", 200, () =>
      this.safe(() => {
        if (this.clients.size === 0) return;
        const ids = missingNodes(this.root, board ?? this.readBoardCached());
        const json = JSON.stringify(ids);
        if (json === this.missingSent) return;
        this.missingSent = json;
        this.broadcast("missing", ids);
      }),
    );
  }

  /** `watch` to the canvases, only when it changed. */
  private sendWatch() {
    if (this.clients.size === 0) return;
    this.later("watch", 100, () =>
      this.safe(() => {
        if (this.clients.size === 0) return;
        const json = JSON.stringify(watchState(this.root));
        if (json === this.watchSent) return;
        this.watchSent = json;
        this.broadcast("watch", JSON.parse(json));
      }),
    );
  }

  /** `agents` to the canvases, only when live agent progress changed. */
  private sendAgents() {
    if (this.clients.size === 0) return;
    this.later("agents", 150, () =>
      this.safe(() => {
        if (this.clients.size === 0) return;
        const list = readAgents(this.root);
        const json = JSON.stringify(list);
        if (json === this.agentsSent) return;
        this.agentsSent = json;
        this.broadcast("agents", list);
      }),
    );
  }

  /** `progress` to the canvases, only when it changed: each board write comes here too. */
  private sendProgress() {
    if (this.progressTimer) return;
    this.progressTimer = setTimeout(
      () => {
        this.progressTimer = undefined;
        this.progressSent = Date.now();
        this.safe(() => {
          const progress = readProgress(this.root);
          const json = JSON.stringify(progress);
          if (json !== this.progressJson) this.broadcast("progress", progress);
          this.progressJson = json;
        });
      },
      Math.max(30, 1000 - (Date.now() - this.progressSent)),
    );
  }

  /** The file a mark is drawn on: the node's picture, an image file, or a sketch. */
  /**
   * A settings node drawn as the canvas draws it (src/settingspanel.ts): its rows with its values now, at its size,
   * in the frame page; the PNG in the comment's folder, or null (no build of the panel, no wired page, no Chrome).
   */
  private async settingsShot(n: BoardNode, commentId: string, name: string): Promise<string | null> {
    if (n.kind !== "settings") return null;
    const shot = path.join(contextDir(this.root, commentId), name);
    fs.mkdirSync(path.dirname(shot), { recursive: true });
    if (!(await settingsPanelPage(this.root, readBoard(this.root), n.id))) return null;
    return (await pageShot(frameUrl(this.files, PANEL_PATH + n.id, n.w, n.h), Math.round(n.w), Math.round(n.h), shot, 1)) ? shot : null;
  }

  private basePicture(n: BoardNode): string | null {
    if (n.kind === "sketch") return sketchFile(this.root, n.id);
    if (!n.src) return null;
    const file = nodeFile(this.root, n as BoardNode & { src: string });
    if (file && mediaKind(n.src) === "image") return file;
    const snap = this.snaps.map()[n.id];
    // The sharp picture when there is one ("#hd"), else the small overview (including "#tiles=...").
    const m = snap ? /^\/snap\/([0-9a-f]+)\.jpg(#hd|#tiles=\d+,\d+)?$/.exec(snap) : null;
    return m ? (this.snaps.file(`${m[1]}${m[2] === "#hd" ? ".hd" : ""}.jpg`) ?? this.snaps.file(`${m[1]}.jpg`)) : null;
  }

  /**
   * Draws the pin and the marks, then says so (the watch waits for it before it prints
   * the comment).
   */
  private async drawMarks(commentId: string) {
    // One drawing of a comment at a time; a second ask while it runs (the pin moved) draws once more after it.
    if (this.drawing.has(commentId)) {
      this.drawAgain.add(commentId);
      return;
    }
    this.drawing.add(commentId);
    try {
      await this.drawMarksNow(commentId);
    } finally {
      this.drawing.delete(commentId);
      if (this.drawAgain.delete(commentId)) void this.drawMarks(commentId).catch((e) => this.log(String(e)));
      else setMarksDrawn(this.root, commentId);
    }
  }

  /**
   * A comment that came back (reopened, «Send to the agent») whose pictures the sweep took: drawn
   * again from its strokes and pin in comments.json, over the node as it is now (storage plan §6). The
   * watch waits for them as for a new comment's (drawingSince). One runner draws them one at a time, and
   * checks each again just before its draw (another change may have drawn it meanwhile).
   */
  private redrawGone() {
    this.later("redraw", 300, () =>
      this.safe(() => {
        for (const c of this.redrawWanted()) this.redrawQueue.add(c.id);
        if (this.redrawing || !this.redrawQueue.size) return;
        this.redrawing = true;
        void (async () => {
          try {
            for (let id = this.redrawQueue.values().next().value; id !== undefined; id = this.redrawQueue.values().next().value) {
              this.redrawQueue.delete(id);
              if (this.redrawWanted().some((c) => c.id === id)) await this.drawMarks(id).catch((e) => this.log(String(e)));
            }
          } finally {
            this.redrawing = false;
          }
        })();
      }),
    );
  }

  /**
   * Open, sent comments with pictures to draw that have none (and none on the way). A folder from before
   * the `drawn` mark that holds its crop gets the mark, so the watch does not wait for it.
   */
  private redrawWanted(): Comment[] {
    let list: Comment[];
    try {
      list = readComments(this.root).comments;
    } catch {
      return []; // half written: the next change reads it again
    }
    const open = list.filter((c) => c.status === "open" && isSent(c) && hasContext(c) && !this.drawing.has(c.id));
    for (const c of open) {
      const dir = contextDir(this.root, c.id);
      if (!contextGone(this.root, c.id) && !fs.existsSync(path.join(dir, "drawn")) && fs.existsSync(path.join(dir, "crop.png"))) setMarksDrawn(this.root, c.id);
    }
    return open.filter((c) => contextGone(this.root, c.id));
  }

  /** Comment pictures closed (or gone) for a day go (src/context.ts sweepContext); a reopen draws them again. */
  private sweepContext() {
    this.safe(() => {
      const gone = sweepContext(this.root);
      if (gone.length) this.log(`${this.project.slug}: removed the pictures of ${gone.length} comment${gone.length === 1 ? "" : "s"} closed for a day (.board/context/)`);
    });
  }

  /** A pin dragged to another place (POST /api/comments op "move"): the comments move, their pictures are drawn again. */
  private async moveRequest(res: http.ServerResponse, body: Record<string, unknown>, req?: http.IncomingMessage) {
    const moved = await moveComments(this.root, body.ids, typeof body.nodeId === "string" ? body.nodeId : null, {
      page: body.page,
      pin: body.pin,
      marks: body.marks,
      markScroll: body.markScroll,
    });
    for (const c of moved) {
      clearMarksDrawn(this.root, c.id);
      if (hasContext(c)) void this.drawMarks(c.id).catch((e) => this.log(String(e)));
    }
    return sendJson(res, 200, { ok: true, comments: moved }, req);
  }

  /** A drawing on the empty canvas (board px): the strokes and the pin, over the nodes that lie there. */
  private async drawCanvasNow(c: Comment) {
    const pin = c.pin;
    const pts = [...(c.marks ?? []).flatMap((s) => s.points), ...(pin ? [[pin.x, pin.y, 0.5] as [number, number, number]] : [])];
    if (!pts.length) return;
    const x0 = Math.floor(Math.min(...pts.map((p) => p[0])));
    const y0 = Math.floor(Math.min(...pts.map((p) => p[1])));
    // The place of the drawing, as a box on the board (at least 40 px, what renderMarks draws).
    const w = Math.max(40, Math.ceil(Math.max(...pts.map((p) => p[0])) - x0));
    const h = Math.max(40, Math.ceil(Math.max(...pts.map((p) => p[1])) - y0));
    const box = { id: "canvas", title: "", page: c.page ?? "", x: x0, y: y0, w, h, createdAt: c.at } as BoardNode;
    const unit = (c.marks ?? []).map((s) => ({ ...s, points: s.points.map(([x, y, p]) => [(x - x0) / w, (y - y0) / h, p] as [number, number, number]) }));
    const opts = { canvas: true, pin: pin && { x: (pin.x - x0) / w, y: (pin.y - y0) / h }, near: this.near() };
    if (!(await renderMarks(this.root, c.id, box, unit, null, [], opts))) this.log(`${this.project.slug}: the drawing of ${c.id} has no picture (is Chrome installed?)`);
  }

  /** The nodes a drawing may go over, past its own node, and their pictures as they are now. */
  private near() {
    return { nodes: readBoard(this.root).nodes, baseOf: (n: BoardNode) => this.basePicture(n) };
  }

  /** A task's drawing (board px, it may cross nodes): the whole drawing and a crop per node it touches. */
  private async drawTaskNow(c: Comment) {
    if (!c.marks?.length || !c.page) return;
    const nodes = readBoard(this.root).nodes;
    // The node's picture; a page with no picture yet (a new node) is shot now, at its size. A page in another
    // state than its first screen (src/pagestate.ts: another address, settings, the DOM the user saw) is
    // shot in that state: its picture is of the first screen.
    const baseOf = async (n: BoardNode) => {
      if (n.kind === "settings") return this.settingsShot(n, c.id, `page-${n.id}.png`);
      const state = isLocalPage(n) ? stateSrc(this.root, c.id, n, c.state?.[n.id]) : null;
      const pic = state ? null : this.basePicture(n);
      if (pic || !n.src || n.kind || mediaKind(n.src) !== null) return pic;
      const shot = path.join(contextDir(this.root, c.id), `page-${n.id}.png`);
      fs.mkdirSync(path.dirname(shot), { recursive: true });
      const local = !/^https?:\/\//i.test(n.src);
      const url = local ? frameUrl(this.files, state?.src ?? artifactPath(n as BoardNode & { src: string }), n.w, n.h, state?.more ?? {}) : n.src;
      return (await pageShot(url, Math.round(n.w), Math.round(n.h), shot, 1)) ? shot : null;
    };
    if (!(await renderTaskMarks(this.root, c.id, c.page, c.marks, nodes, baseOf))) this.log(`${this.project.slug}: the drawing of ${c.id} has no picture (is Chrome installed?)`);
  }

  private async drawMarksNow(commentId: string) {
    const c = readComments(this.root).comments.find((x) => x.id === commentId);
    if (c?.kind === "task") return this.drawTaskNow(c);
    if (c && !c.nodeId && c.marks?.length) return this.drawCanvasNow(c);
    const boardNodes = c?.nodeId ? readBoard(this.root).nodes : [];
    const n = c?.nodeId ? boardNodes.find((x) => x.id === c.nodeId) : undefined;
    if (!c || !n || !hasContext(c)) return;
    // A pin on a page: shot where the frame was scrolled when the pin went down, or, when the pin
    // is not in that view, with the pin in the middle.
    const pin = c.marks?.length ? undefined : c.pin;
    let view = c.markScroll;
    if (pin?.in === "page") {
      const v = view ?? { x: 0, y: 0 };
      const inView = pin.x >= v.x && pin.x <= v.x + n.w && pin.y >= v.y && pin.y <= v.y + n.h;
      if (!inView) view = { x: Math.max(0, Math.round(pin.x - n.w / 2)), y: Math.max(0, Math.round(pin.y - n.h / 2)) };
    }
    // A web address is shot at its top (no frame script there).
    if (/^https?:\/\//i.test(n.src ?? "")) view = undefined;
    const strokes = c.marks ?? [];
    // A page: a fresh, full-scale shot (the node's thumbnail is half scale, too soft to read). A settings node: its rows.
    let base = n.kind === "settings" ? await this.settingsShot(n, commentId, "page.png") : this.basePicture(n);
    // A video: the frame the user drew on (plan §6), at full width.
    if (n.src && mediaKind(n.src) === "video") {
      const file = nodeFile(this.root, n as BoardNode & { src: string });
      const frame = path.join(contextDir(this.root, commentId), "frame.jpg");
      fs.mkdirSync(path.dirname(frame), { recursive: true });
      if (file && (await videoShot(file, Math.round(n.w), frame, 1, c.markTime))) base = frame;
    }
    const local = Boolean(n.src && !n.kind && mediaKind(n.src) === null && !/^https?:\/\//i.test(n.src));
    // A note: its words are the place (pin.el, ui/App.tsx textAt); a picture of it would be an empty card.
    if (n.kind === "text" && !strokes.length) {
      const dir = contextDir(this.root, commentId);
      fs.mkdirSync(dir, { recursive: true });
      for (const f of ["crop.png", "mark.png"]) fs.rmSync(path.join(dir, f), { force: true });
      writeTarget(dir, { comment: commentId, node: { id: n.id, kind: "text" }, pin, files: { mark: null, crop: null } });
      return;
    }
    // The page in the state the user saw (src/pagestate.ts): one address for the shot and the DOM hint.
    const state = local ? stateSrc(this.root, commentId, n as BoardNode & { src: string }, c.state?.[n.id]) : null;
    const src = local ? (state?.src ?? artifactPath(n as BoardNode & { src: string })) : "";
    const size = { w: String(Math.round(n.w)), h: String(Math.round(n.h)) };
    // A page scrolled in the canvas: the shot and the hint load it in the frame page, scrolled the same.
    const scroll = local && view && (view.x || view.y) ? { sx: String(view.x), sy: String(view.y) } : null;
    let part: ((y: number, h: number) => Promise<string | null>) | undefined;
    const hinted = local ? this.markHint(n, src, { ...size, ...(scroll ?? {}), ...(state?.more ?? {}) }, strokes, c.pin, view) : null;
    if (n.src && !n.kind && mediaKind(n.src) === null) {
      const shot = path.join(contextDir(this.root, commentId), "page.png");
      fs.mkdirSync(path.dirname(shot), { recursive: true });
      // Always in the frame page: a page laid out at the node's size (FRAME_PATH), scrolled as drawn.
      const url = !local ? n.src : frameUrl(this.files, src, n.w, n.h, { ...(scroll ?? {}), ...(state?.more ?? {}) });
      // A small page is shown larger in the crop: two px for one. A long one: only the part that is shown.
      const sharp = n.w < 640 ? 2 : 1;
      if (local && n.h > TALL_PAGE_SIDE) part = async (y, h) => ((await pageShotPart(url, Math.round(n.w), Math.round(n.h), y, h, shot, sharp)) ? shot : null);
      else if (await pageShot(url, Math.round(n.w), Math.round(n.h), shot, sharp)) base = shot;
    }
    const hint = await hinted;
    // The exact point: on the pin's own element where the canvas shows it (the shot may wrap a line in
    // another place than the user's window), else its px of the page.
    const at = c.pin && pinPoint(c.pin, n.w, n.h, (local ? hint?.scroll : undefined) ?? view);
    const onEl = hint?.pin && hint.pin.x >= 0 && hint.pin.x <= n.w && hint.pin.y >= 0 && hint.pin.y <= n.h ? hint.pin : null;
    const ok = await renderMarks(this.root, commentId, n, strokes, base, sketchesOnNode(n, boardNodes), {
      pin: onEl ? { x: onEl.x / n.w, y: onEl.y / n.h } : at,
      el: onEl?.box ?? (pin ? (hint?.box ?? undefined) : undefined),
      near: this.near(),
      part,
    });
    const tf = path.join(contextDir(this.root, commentId), "target.json");
    const addTarget = (more: Record<string, unknown>) => {
      try {
        writeTarget(path.dirname(tf), { ...JSON.parse(fs.readFileSync(tf, "utf8")), ...more });
      } catch {
        /* no picture: the comment in comments.json still has it */
      }
    };
    if (c.markTime !== undefined) addTarget({ time: c.markTime });
    if (c.state?.[n.id]) addTarget({ state: { ...c.state[n.id], drawnFrom: state ? state.src : "the node's file" } });
    if (pin) addTarget({ pin: { ...pin, unit: pin.in === "page" ? "px of the whole page" : "0-1 of the node" } });
    // The scroll the page really took (a page shorter in Chrome than in the canvas stops sooner).
    const got = local ? ((scroll && hint?.scroll) || view) : undefined;
    if (hint?.el) addTarget({ element: hint.el });
    const box = strokesBox(strokes);
    // Where the marks are on the whole page, in CSS px: the box % is of the part that was on screen.
    if (box && got && (got.x || got.y)) {
      const px = (v: number, size: number, off: number) => Math.round(v * size + off);
      addTarget({
        scroll: { ...got, unit: "px the page was scrolled when the marks were drawn" },
        page: { x: [px(box.x0, n.w, got.x), px(box.x1, n.w, got.x)], y: [px(box.y0, n.h, got.y), px(box.y1, n.h, got.y)], unit: "px of the whole page" },
      });
    }
    if (!ok) this.log(`${this.project.slug}: the marks of ${commentId} have no picture (is Chrome installed?)`);
  }

  /**
   * What is at a comment's place in its page, laid out as in its picture: the element under the middle of the
   * drawing (or under the pin: no drawing, or one beside the node), and where the pin's own element is.
   */
  private async markHint(n: BoardNode, src: string, frame: Record<string, string>, strokes: Stroke[], pin: Pin | undefined, view?: { x: number; y: number }): Promise<MarkHint | null> {
    const b = strokesBox(strokes);
    const mid = b && { x: (b.x0 + b.x1) / 2, y: (b.y0 + b.y1) / 2 };
    const at = mid && mid.x >= 0 && mid.x <= 1 && mid.y >= 0 && mid.y <= 1 ? mid : pin && pinPoint(pin, n.w, n.h, view);
    if (!at) return null;
    const q = new URLSearchParams({
      src,
      ...frame,
      x: String(Math.round(at.x * n.w)),
      y: String(Math.round(at.y * n.h)),
      ...(pin?.el ? { sel: pin.el.sel, fx: String(pin.el.fx), fy: String(pin.el.fy) } : {}),
    });
    const dom = await dumpDom(`${this.files}${FRAME_PATH}?${q}`, Math.round(n.w), Math.round(n.h) + 40);
    const raw = dom && /<pre id="out">([\s\S]*?)<\/pre>/.exec(dom)?.[1];
    try {
      return raw ? (JSON.parse(raw.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")) as MarkHint) : null;
    } catch {
      return null; // no hint: the crop is enough
    }
  }

  async handleCanvas(req: http.IncomingMessage, res: http.ServerResponse) {
    const root = this.root;
    const url = new URL(req.url ?? "/", "http://local");

    if (url.pathname === "/api/board" && req.method === "GET") {
      let board: Board;
      try {
        board = readBoard(root);
      } catch (e) {
        // The canvas says which file it is and why.
        if (!(e instanceof BoardError)) throw e;
        this.log(`error: ${e.message}`);
        return sendJson(res, 500, {
          ok: false,
          corrupt: true,
          error: e.message,
          problem: shortFault(root, e.message),
          file: ".board/board.json",
          backup: boardBackupInfo(root),
        });
      }
      return sendJson(
        res,
        200,
        {
          board,
          artifactBase: this.files,
          artifactPort: this.port,
          project: this.project.name,
          // The project's folder, home as "~": the «waiting» panel says where to start an agent.
          folder: tilde(root),
          slug: this.project.slug,
          view: this.viewPage,
          snaps: this.snaps.map(),
          stale: this.snaps.stale(),
          missing: missingNodes(root, board),
          progress: readProgress(root, board),
          agents: readAgents(root),
        },
        req,
      );
    }

    // A picture's name is the hash of its content inputs, so it never changes: cache it.
    const snapName = /^\/snap\/([^/]+)$/.exec(url.pathname)?.[1];
    if (snapName && (req.method === "GET" || req.method === "HEAD")) {
      const file = this.snaps.file(snapName);
      if (file) return sendFile(req, res, file, "public, max-age=31536000, immutable");
      return send(res, 404, "not found");
    }

    // A sketch's picture (.board/ is hidden, so the files origin never serves it).
    const sketch = /^\/sketch\/(n_[0-9a-z]+)\.(svg|png)$/.exec(url.pathname);
    if (sketch && (req.method === "GET" || req.method === "HEAD")) {
      const file = sketchFile(root, sketch[1], "." + sketch[2]);
      if (fs.existsSync(file)) return sendFile(req, res, file);
      return send(res, 404, "not found");
    }

    // Writes come only from this project's canvas page: JSON + Origin.
    const writeAllowed = () =>
      req.headers.origin === this.canvas && (req.headers["content-type"] ?? "").startsWith("application/json");
    const fail = (e: unknown) => {
      if (!(e instanceof BoardError)) throw e;
      const status = e.code === 2 ? 404 : e.code === 1 ? 400 : 503;
      return sendJson(res, status, { ok: false, error: e.message });
    };

    // A picture the user pasted into a task (src/taskpics.ts), for the task's row.
    if (url.pathname === "/api/comments/picture") {
      if (req.method !== "GET") return send(res, 405, "method not allowed");
      const file = taskPicFile(root, url.searchParams.get("id") ?? "", url.searchParams.get("name") ?? "");
      if (!file) return send(res, 404, "not found");
      res.setHeader("Cross-Origin-Resource-Policy", "same-origin"); // a page on the board cannot show it
      return sendFile(req, res, file);
    }

    if (url.pathname === "/api/comments") {
      if (req.method === "GET") return sendJson(res, 200, readCommentActivity(root, Date.now(), this.activeManagedSessions()), req);
      if (req.method !== "POST") return send(res, 405, "method not allowed");
      if (!writeAllowed()) return sendJson(res, 403, { ok: false, error: "forbidden" });
      let body: { op?: string; nodeId?: string; id?: string; text?: string; marks?: unknown; markTime?: unknown; markScroll?: unknown; pin?: unknown; page?: string; nodeIds?: unknown; send?: unknown; kind?: unknown; nodes?: unknown; pictures?: unknown; files?: unknown; state?: unknown; targetProvider?: unknown };
      try {
        body = JSON.parse(await readBody(req, COMMENT_LIMIT));
      } catch (e) {
        return badBody(res, e);
      }
      try {
        if (body?.op === "add" && (typeof body.nodeId === "string" || (body.nodeId == null && typeof body.page === "string"))) {
          // No node: a comment on the empty canvas of `page`, at its pin (the comment tool).
          // From the canvas: sent at once (send: true, Enter), or a draft that waits for "Send N comments" (⌥Enter, Queue).
          const send = body.send === true;
          // kind "task": the task field (its page, its nodes, a drawing in board px; no pin).
          const task = body.kind === "task" ? { nodes: body.nodes, pictures: body.pictures, files: body.files } : undefined;
          const comment = await addComment(root, typeof body.nodeId === "string" && !task ? body.nodeId : null, body.text, "you", { draft: !send, send, marks: body.marks, markTime: body.markTime, markScroll: body.markScroll, pin: body.pin, page: body.page, task, state: body.state, targetProvider: body.targetProvider });
          if (hasContext(comment)) void this.drawMarks(comment.id).catch((e) => this.log(String(e)));
          return sendJson(res, 200, { ok: true, comment });
        }
        if (body?.op === "send") {
          const nodeIds = Array.isArray(body.nodeIds) ? body.nodeIds.filter((x): x is string => typeof x === "string") : undefined;
          const r = await sendDrafts(root, { page: typeof body.page === "string" ? body.page : undefined, nodeIds });
          return sendJson(res, 200, { ok: true, ...r });
        }
        if (body?.op === "rm" && typeof body.id === "string") {
          return sendJson(res, 200, { ok: true, comment: await removeDraft(root, body.id) });
        }
        if ((body?.op === "close" || body?.op === "reopen") && typeof body.id === "string") {
          const comment = await setCommentStatus(root, body.id, body.op === "close" ? "done" : "open");
          return sendJson(res, 200, { ok: true, comment });
        }
        if (body?.op === "answer" && typeof body.id === "string" && typeof body.text === "string") {
          const comment = await answerComment(root, body.id, body.text);
          return sendJson(res, 200, { ok: true, comment });
        }
        if (body?.op === "move") return await this.moveRequest(res, body as Record<string, unknown>);
        return sendJson(res, 400, { ok: false, error: "op must be add, send, rm, close, reopen, answer or move" });
      } catch (e) {
        return fail(e);
      }
    }

    if (url.pathname === "/api/ops") {
      if (req.method !== "POST") return send(res, 405, "method not allowed");
      if (!writeAllowed()) return sendJson(res, 403, { ok: false, error: "forbidden" });
      let raw: unknown;
      try {
        raw = JSON.parse(await readBody(req, STROKES_LIMIT));
      } catch (e) {
        return badBody(res, e);
      }
      const op = canvasOp(raw);
      if (!op) return sendJson(res, 400, { ok: false, error: "the canvas cannot do this op" });
      try {
        const r = await apply(root, op);
        if (r.node?.kind === "sketch" && (op.op === "add" || op.op === "restore")) void renderSketch(root, r.node).catch((e) => this.log(String(e)));
        return sendJson(res, 200, opAnswer(op, r));
      } catch (e) {
        return fail(e);
      }
    }

    // A settings node's controls: what its page declares, read from the file (never from a frame).
    if (url.pathname === "/api/settings") {
      if (req.method !== "GET") return send(res, 405, "method not allowed");
      try {
        return sendJson(res, 200, settingsInfo(root, url.searchParams.get("node")));
      } catch (e) {
        if (e instanceof EditError) return sendJson(res, e.status, { ok: false, error: e.message });
        return fail(e);
      }
    }

    // The Edit tool (E): a hand edit is a `style` attribute on one element of a node's file (handedit.ts).
    if (url.pathname === "/api/edit") {
      if (req.method !== "POST") return send(res, 405, "method not allowed");
      if (!writeAllowed()) return sendJson(res, 403, { ok: false, error: "forbidden" });
      let body: {
        op?: string;
        node?: unknown;
        at?: unknown;
        tag?: unknown;
        sha?: unknown;
        set?: unknown;
        old?: unknown;
        new?: unknown;
        check?: unknown;
        from?: { node?: unknown; at?: unknown; tag?: unknown; sha?: unknown };
        to?: unknown;
        into?: { at?: unknown; tag?: unknown };
        css?: unknown;
        values?: unknown;
        x?: unknown;
        y?: unknown;
      };
      try {
        body = JSON.parse(await readBody(req, 1024 * 1024)); // typed words come old and new
      } catch {
        return sendJson(res, 400, { ok: false, error: "invalid JSON" });
      }
      try {
        if (body?.op === "style") return sendJson(res, 200, await editStyle(root, body));
        if (body?.op === "text") return sendJson(res, 200, await editText(root, body));
        if (body?.op === "undo" || body?.op === "redo") return sendJson(res, 200, await stepEdit(root, body.node, body.op, (body as { kind?: unknown }).kind === "settings" ? "settings" : "hand"));
        // A block copied into another page (or the same one): its copy for the preview, then the write.
        if (body?.op === "clip") return sendJson(res, 200, await clipBlock(root, body));
        if (body?.op === "paste") return sendJson(res, 200, await pasteBlock(root, body));
        if (body?.op === "delete") return sendJson(res, 200, await deleteBlock(root, body));
        // A settings node (src/settingssave.ts): «Make default» and «Clone with these settings».
        if (body?.op === "settings-save") return sendJson(res, 200, await saveSettings(root, body));
        if (body?.op === "settings-clone") return sendJson(res, 200, await cloneSettings(root, body));
        return sendJson(res, 400, { ok: false, error: "op must be style, text, undo, redo, clip, paste, delete, settings-save or settings-clone" });
      } catch (e) {
        if (e instanceof EditError) return sendJson(res, e.status, { ok: false, error: e.message });
        return fail(e);
      }
    }

    // The agent panel (src/agent-stream.ts + src/agent-runner.ts).
    if (url.pathname.startsWith("/api/agents/") && req.method === "GET") {
      // The words, commands and results of the person's own work: no other page may ask, not even for an <img> of one
      // A page on this board has another origin (`<project>.files.localhost`).
      if ((req.headers["sec-fetch-site"] ?? "same-origin") !== "same-origin") return sendJson(res, 403, { ok: false, error: "forbidden" });
      const id = url.searchParams.get("id") ?? "";
      const sub = url.searchParams.get("sub") ?? undefined;
      if (url.pathname === "/api/agents/providers") {
        const force = url.searchParams.get("refresh") === "1";
        const rawProviders = await detectProviders(force);
        const managedSessions = this.agentRunner.listManagedSessions(root);
        const externalSessions = (await listSessions(root).catch(() => [])).filter((s) => s.watch);
        const externalWorking = externalSessions.some((s) => s.state === "busy");
        const providers = rawProviders.map((p) => {
          const working = managedSessions.some((s) => s.provider === p.id && s.state === "busy");
          // The board's own session of this agent hit a limit or crashed: the field's dot is off, as the tab's.
          const stopped = managedSessions.find((s) => s.provider === p.id && s.role === "board")?.stopped;
          const more = { working, ...(stopped ? { stopped } : {}) };
          return { ...p, ...more };
        });
        const trust = getTrust(root);
        return sendJson(res, 200, {
          ok: true,
          providers,
          trusted: Boolean(trust),
          permissionMode: trust?.permissionMode ?? "bypass",
          externalWatch: hasExternalWatch(root),
          externalWorking,
          pending: this.agentRunner.pendingForProject(root),
        });
      }
      if (url.pathname === "/api/agents/sessions") {
        const managed = this.agentRunner.listManagedSessions(root);
        // Only show external sessions that are actively watching this board (`freym watch`);
        // unrelated Claude Code tabs from Orca/Terminal never auto-appear in the sidebar.
        const external = (await listSessions(root)).filter((s) => s.watch);
        return sendJson(res, 200, { ok: true, sessions: [...managed, ...external] });
      }
      if (url.pathname === "/api/agents/team") {
        const team = id.startsWith("managed:") ? this.agentRunner.readTeam(root, id) : await readTeam(root, id);
        return team ? sendJson(res, 200, { ok: true, team }) : sendJson(res, 404, { ok: false, error: "no such session in this project" });
      }
      if (url.pathname === "/api/agents/stream") {
        const since = Number(url.searchParams.get("since")) || 0;
        const r = id.startsWith("managed:") ? this.agentRunner.readStream(root, id, since, sub) : readStream(root, id, { since, sub });
        return r ? sendJson(res, 200, { ok: true, ...r }) : sendJson(res, 404, { ok: false, error: "no such session in this project" });
      }
      if (url.pathname === "/api/agents/picture") {
        const p = picture(root, id, url.searchParams.get("pic") ?? "", { sub });
        if (!p) return send(res, 404, "no such picture");
        res.writeHead(200, { "Content-Type": p.type, "Content-Length": p.body.length, "Cache-Control": "private, max-age=3600", "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "same-origin" });
        return void res.end(p.body);
      }
    }

    if (url.pathname === "/api/board/restore" && req.method === "POST") {
      if (!writeAllowed()) return sendJson(res, 403, { ok: false, error: "forbidden" });
      try {
        const restored = await restoreBoardBackup(root);
        this.boardCache = null;
        this.broadcast("board", restored.board);
        this.log(`restored board backup from ${restored.restoredAt}; saved corrupt copy as ${restored.damagedFile}`);
        return sendJson(res, 200, { ok: true, restoredAt: restored.restoredAt, damagedFile: restored.damagedFile });
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    }
    if (url.pathname === "/api/board/reveal" && req.method === "POST") {
      if (!writeAllowed()) return sendJson(res, 403, { ok: false, error: "forbidden" });
      const file = boardPaths(root).file;
      if (process.platform === "darwin" && fs.existsSync(file)) {
        try {
          spawn("open", ["-R", file], { detached: true, stdio: "ignore" }).unref();
          return sendJson(res, 200, { ok: true, file });
        } catch (e) {
          return sendJson(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) });
        }
      }
      return sendJson(res, 200, { ok: false, file, error: "Reveal in Finder is only available on macOS" });
    }
    // Managed agent controls (never from a page on the board).
    if (
      req.method === "POST" &&
      (url.pathname === "/api/agents/trust" ||
        url.pathname === "/api/agents/login" ||
        url.pathname === "/api/agents/install" ||
        url.pathname === "/api/agents/dispatch" ||
        url.pathname === "/api/agents/sessions/new" ||
        url.pathname === "/api/agents/sessions/close" ||
        url.pathname === "/api/agents/prefs" ||
        url.pathname === "/api/agents/approve" ||
        url.pathname === "/api/agents/answer" ||
        url.pathname === "/api/agents/stop")
    ) {
      if ((req.headers["sec-fetch-site"] ?? "same-origin") !== "same-origin") return sendJson(res, 403, { ok: false, error: "forbidden" });
      if (!writeAllowed()) return sendJson(res, 403, { ok: false, error: "forbidden" });
      let body: Record<string, unknown>;
      try {
        body = JSON.parse(await readBody(req, 64 * 1024)) as Record<string, unknown>;
      } catch {
        return sendJson(res, 400, { ok: false, error: "invalid JSON" });
      }
      const isProvider = (v: unknown): v is ProviderId => typeof v === "string" && (PROVIDERS as readonly string[]).includes(v);

      if (url.pathname === "/api/agents/trust") {
        const mode: PermissionMode = body.permissionMode === "ask" ? "ask" : "bypass";
        const first = body.modeOnly !== true && firstConnection();
        const rec = body.modeOnly === true ? setPermissionMode(root, mode) : trustProject(root, mode);
        return sendJson(res, 200, { ok: true, trusted: true, permissionMode: rec.permissionMode, trustedAt: rec.trustedAt, ...(first ? { first } : {}) });
      }


      if (url.pathname === "/api/agents/login") {
        if (!isProvider(body.provider)) return sendJson(res, 400, { ok: false, error: "provider must be claude, codex, or antigravity" });
        if (body.cancel === true) {
          cancelProviderLogin(body.provider);
          return sendJson(res, 200, { ok: true, cancelled: true });
        }
        const login = await startProviderLogin(body.provider);
        return sendJson(res, 200, { ok: true, provider: body.provider, login });
      }

      if (url.pathname === "/api/agents/install") {
        if (!isProvider(body.provider)) return sendJson(res, 400, { ok: false, error: "provider must be claude, codex, or antigravity" });
        const install = startProviderInstall(body.provider);
        return sendJson(res, 200, { ok: true, provider: body.provider, install });
      }

      if (url.pathname === "/api/agents/dispatch") {
        if (!isProvider(body.provider)) return sendJson(res, 400, { ok: false, error: "provider must be claude, codex, or antigravity" });
        const sessionId = typeof body.sessionId === "string" ? body.sessionId : undefined;
        const commentIds = Array.isArray(body.commentIds) ? body.commentIds.filter((x): x is string => typeof x === "string") : undefined;
        const text = typeof body.text === "string" ? body.text : undefined;
        const page = typeof body.page === "string" ? body.page : undefined;
        const nodes = Array.isArray(body.nodes) ? body.nodes.filter((x): x is string => typeof x === "string") : undefined;
        const pictures = Array.isArray(body.pictures) ? body.pictures.filter((x): x is string => typeof x === "string") : undefined;
        const files = Array.isArray(body.files) ? body.files.filter((x): x is string => typeof x === "string") : undefined;
        const permissionMode: PermissionMode | undefined = body.permissionMode === "ask" ? "ask" : body.permissionMode === "bypass" ? "bypass" : undefined;
        try {
          const result = await this.agentRunner.dispatch(root, { provider: body.provider, sessionId, commentIds, text, page, nodes, pictures, files, permissionMode });
          if (result.ok && result.held?.length) this.sendComments();
          return sendJson(res, result.ok ? 200 : 409, result);
        } catch (e) {
          return sendJson(res, 500, { ok: false, error: (e as Error).message });
        }
      }

      if (url.pathname === "/api/agents/sessions/new") {
        if (!isProvider(body.provider)) return sendJson(res, 400, { ok: false, error: "provider must be claude, codex, or antigravity" });
        const title = typeof body.title === "string" ? body.title : undefined;
        const permissionMode: PermissionMode | undefined = body.permissionMode === "ask" ? "ask" : body.permissionMode === "bypass" ? "bypass" : undefined;
        try {
          const result = await this.agentRunner.createTaskSession(root, { provider: body.provider, title, permissionMode });
          return sendJson(res, result.ok ? 200 : 409, result);
        } catch (e) {
          return sendJson(res, 500, { ok: false, error: (e as Error).message });
        }
      }

      if (url.pathname === "/api/agents/sessions/close") {
        const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
        const ok = sessionId ? await this.agentRunner.closeSession(root, sessionId) : false;
        return ok ? sendJson(res, 200, { ok: true }) : sendJson(res, 404, { ok: false, error: "no active session with that id" });
      }

      if (url.pathname === "/api/agents/prefs") {
        if (!isProvider(body.provider)) return sendJson(res, 400, { ok: false, error: "provider must be claude, codex, or antigravity" });
        const model = typeof body.model === "string" ? body.model : undefined;
        const effort = typeof body.effort === "string" ? body.effort : undefined;
        const models = withSavedModelOption(body.provider, getCachedCatalog(body.provider).models);
        const pref = saveProviderPref(body.provider, { ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}) }, models);
        await this.agentRunner.configureProvider(body.provider, { model: pref.model, effort: pref.effort });
        return sendJson(res, 200, {
          ok: true,
          provider: body.provider,
          model: pref.model,
          ...(pref.effort ? { effort: pref.effort } : {}),
          effortByModel: pref.effortByModel,
        });
      }

      if (url.pathname === "/api/agents/approve") {
        const approvalId = typeof body.approvalId === "string" ? body.approvalId : "";
        const decision: ApprovalDecision = body.decision === "allow" || body.decision === "allow_session" ? body.decision : "deny";
        const reason = typeof body.reason === "string" ? body.reason : undefined;
        const ok = approvalId ? this.agentRunner.approve(root, approvalId, decision, reason) : false;
        return ok ? sendJson(res, 200, { ok: true }) : sendJson(res, 404, { ok: false, error: "no pending approval with that id" });
      }

      if (url.pathname === "/api/agents/answer") {
        const questionId = typeof body.questionId === "string" ? body.questionId : "";
        const answers = body.answers && typeof body.answers === "object" && !Array.isArray(body.answers) ? (body.answers as Record<string, string>) : {};
        const ok = questionId ? this.agentRunner.answer(root, questionId, answers) : false;
        return ok ? sendJson(res, 200, { ok: true }) : sendJson(res, 404, { ok: false, error: "no pending question with that id" });
      }

      if (url.pathname === "/api/agents/stop") {
        const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
        const ok = sessionId ? await this.agentRunner.stop(root, sessionId) : false;
        return ok ? sendJson(res, 200, { ok: true }) : sendJson(res, 404, { ok: false, error: "no active session with that id" });
      }
    }

    // Dismiss a stuck local agent row.
    if (url.pathname === "/api/agents/dismiss") {
      if (req.method !== "POST") return send(res, 405, "method not allowed");
      if (!writeAllowed()) return sendJson(res, 403, { ok: false, error: "forbidden" });
      let body: { id?: unknown; at?: unknown };
      try {
        body = JSON.parse(await readBody(req, 8 * 1024));
      } catch {
        return sendJson(res, 400, { ok: false, error: "invalid JSON" });
      }
      if (typeof body?.id !== "string" || !body.id.trim() || body.id.length > 200) {
        return sendJson(res, 400, { ok: false, error: "id must be a non-empty string" });
      }
      dismissAgent(root, body.id, typeof body.at === "string" ? body.at : undefined);
      const agents = readAgents(root);
      this.agentsSent = JSON.stringify(agents);
      this.broadcast("agents", agents);
      return sendJson(res, 200, { ok: true, agents });
    }
    // An image from the canvas (the image tool, a drop, ⌘V): raw bytes, never a path.
    if (url.pathname === "/api/upload") return this.upload(req, res, url);

    // Local Mac fallback for pasting Finder-copied media files (images/videos) when the browser omits them
    // from `clipboardData.files` (e.g. macOS Ctrl+V, Safari, or multi-file Finder copies).
    if (url.pathname === "/api/paste-clipboard") {
      if (req.method !== "POST") return send(res, 405, "method not allowed");
      if (!writeAllowed()) return sendJson(res, 403, { ok: false, error: "forbidden" });
      let body: { page?: string; x?: number; y?: number; center?: boolean };
      try {
        body = JSON.parse(await readBody(req));
      } catch {
        return sendJson(res, 400, { ok: false, error: "invalid JSON" });
      }
      const files = readMacClipboardFiles().slice(0, 20);
      if (!files.length) return sendJson(res, 200, { ok: true, nodes: [] });
      const nodes: BoardNode[] = [];
      let nextX = typeof body.x === "number" && Number.isFinite(body.x) ? body.x : undefined;
      let nextY = typeof body.y === "number" && Number.isFinite(body.y) ? body.y : undefined;
      let center = body.center === true;
      let error: string | undefined;
      for (const f of files) {
        let st: fs.Stats;
        try {
          st = fs.statSync(f);
          if (!st.isFile()) continue;
        } catch {
          continue;
        }
        const media = sniffMedia(readFileHead(f, 128));
        if (!media) continue;
        const limit = media.kind === "video" ? VIDEO_UPLOAD_LIMIT : UPLOAD_LIMIT;
        if (st.size > limit) {
          error = `${media.kind === "video" ? "a video" : "an image"} can be at most ${limit / 1024 / 1024} MB`;
          continue;
        }
        try {
          const node = await addUploadFile(this.root, f, {
            name: path.basename(f),
            page: typeof body.page === "string" ? body.page : undefined,
            x: nextX,
            y: nextY,
            center,
          });
          nodes.push(node);
          nextX = node.x + node.w + 60;
          nextY = node.y;
          center = false;
        } catch (e) {
          error = e instanceof BoardError ? e.message : "the upload failed";
        }
      }
      return sendJson(res, 200, { ok: nodes.length > 0 || !error, nodes, ...(error ? { error } : {}) });
    }

    // The switches of the settings page (src/preferences.ts), the same on each board of this computer.
    if (url.pathname === "/api/preferences") {
      if (req.method === "GET") return sendJson(res, 200, preferencesView());
      if (req.method !== "POST") return send(res, 405, "method not allowed");
      if (!writeAllowed()) return sendJson(res, 403, { ok: false, error: "forbidden" });
      return setPreference(req, res, this.log);
    }
    
    // The page open in the canvas: new CLI nodes go there, and its pictures are made first.
    if (url.pathname === "/api/view") {
      if (req.method !== "POST") return send(res, 405, "method not allowed");
      if (!writeAllowed()) return sendJson(res, 403, { ok: false, error: "forbidden" });
      try {
        const body = JSON.parse(await readBody(req)) as { page?: unknown; inView?: unknown };
        const page = body.page;
        if (typeof page !== "string" || !readBoard(root).pages.some((p) => p.id === page)) {
          return sendJson(res, 400, { ok: false, error: "no such page" });
        }
        // The nodes in view that wait for a picture: the queue takes them first (src/snaps.ts priority).
        // Only that changes when the open page is the same: no write, no new sync.
        if (Array.isArray(body.inView)) {
          this.inView = new Set(body.inView.filter((id): id is string => typeof id === "string" && /^[\w-]{1,64}$/.test(id)).slice(0, 200));
          this.snaps.retryMissing(this.readBoardCached().nodes.filter(hasSrc), this.inView);
          this.snaps.reprioritize();
          if (page === this.viewPage) return sendJson(res, 200, { ok: true });
        }
        this.viewPage = page;
        fs.writeFileSync(path.join(this.paths.dir, "view.json"), JSON.stringify({ page, at: new Date().toISOString() }) + "\n");
        this.resnap();
        return sendJson(res, 200, { ok: true });
      } catch {
        return sendJson(res, 400, { ok: false, error: "invalid JSON" });
      }
    }

    if (url.pathname === "/events") {
      if (req.method !== "GET") return send(res, 405, "method not allowed"); // else it counts as an open canvas
      const firstClient = this.clients.size === 0;
      const seen = parseLastEventId(req.headers["last-event-id"]);
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
      });
      const boardJson = JSON.stringify(this.readBoardCached());
      const boardHash = sseHash(boardJson);
      const commentsStamp = this.commentsSourceStamp();
      const commentsData = readCommentActivity(root, Date.now(), this.activeManagedSessions());
      const commentsJson = JSON.stringify(commentsData);
      const commentsHash = sseHash(commentsJson);
      const snapsJson = JSON.stringify(this.snaps.map());
      const snapsHash = sseHash(snapsJson);
      const staleJson = JSON.stringify(this.snaps.stale());
      const agentsJson = JSON.stringify(readAgents(root));
      const watchJson = JSON.stringify(watchState(root));
      const progressJson = JSON.stringify(readProgress(root));
      const idVal = `b=${boardHash},c=${commentsHash},s=${snapsHash}`;
      const initParts: string[] = [`retry: ${1000}\n`];
      if (seen.b !== boardHash) initParts.push(`id: ${idVal}\nevent: board\ndata: ${boardJson}\n\n`);
      if (seen.c !== commentsHash) initParts.push(`id: ${idVal}\nevent: comments\ndata: ${commentsJson}\n\n`);
      if (seen.s !== snapsHash) initParts.push(`id: ${idVal}\nevent: snaps\ndata: ${snapsJson}\n\n`);
      initParts.push(`event: stale\ndata: ${staleJson}\n\n`);
      initParts.push(`event: progress\ndata: ${progressJson}\n\n`);
      initParts.push(`event: agents\ndata: ${agentsJson}\n\n`);
      initParts.push(`event: watch\ndata: ${watchJson}\n\n`);
      res.write(initParts.join(""));
      if (firstClient) {
        const now = Date.now();
        this.lastBoardJson = boardJson;
        this.lastBoardHash = boardHash;
        this.lastBoardLocalAt = now;
        this.lastSnapsJson = snapsJson;
        this.lastSnapsHash = snapsHash;
        this.lastStaleJson = staleJson;
        this.commentsSent = commentsJson;
        this.lastCommentsHash = commentsHash;
        this.commentsStamp = commentsStamp;
        this.commentsHasActive = commentsData.comments.some((c) => c.workActive);
        this.missingSent = "";
        this.agentsSent = agentsJson;
        this.watchSent = watchJson;
        this.progressJson = progressJson;
      } else {
        this.lastBoardHash = boardHash;
        this.lastCommentsHash = commentsHash;
        this.lastSnapsHash = snapsHash;
        if (agentsJson !== this.agentsSent) this.sendAgents();
      }
      this.clients.add(res);
      req.on("close", () => {
        this.clients.delete(res);
        if (this.clients.size === 0) {
          this.lastBoardJson = "";
          this.lastBoardHash = "";
          this.lastSnapsJson = "";
          this.lastSnapsHash = "";
          this.lastCommentsHash = "";
          this.lastStaleJson = "";
        }
      });
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "method not allowed");
    if (url.pathname.startsWith("/api/")) return sendJson(res, 404, { ok: false, error: "no such route" });
    return serveUi(req, res, url.pathname);
  }

  /**
   * An image or video upload from the canvas: raw bytes, never a path. The Origin check and a non-form Content-Type keep
   * other sites out, as JSON does for /api/ops. src/upload.ts checks the magic bytes and names the file.
   */
  private async upload(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    if (req.method !== "POST") return send(res, 405, "method not allowed");
    const type = req.headers["content-type"] ?? "";
    if (req.headers.origin !== this.canvas || !(type.startsWith("image/") || type.startsWith("video/") || type.startsWith("application/octet-stream"))) {
      return sendJson(res, 403, { ok: false, error: "forbidden" });
    }
    const name = url.searchParams.get("name");
    const isVideoHint = !type.startsWith("image/") && (type.startsWith("video/") || Boolean(name && /\.(mp4|webm|mov|m4v)$/i.test(name)));
    const forTask = url.searchParams.get("for") === "task";
    const anyFile = forTask && !type.startsWith("image/");
    const limit = isVideoHint || anyFile ? VIDEO_UPLOAD_LIMIT : UPLOAD_LIMIT;
    let tmp: string;
    try {
      tmp = await readToTempFile(req, limit);
    } catch (e) {
      if (!(e instanceof TooLarge)) return sendJson(res, 400, { ok: false, error: "could not read the upload" });
      res.setHeader("Connection", "close");
      return sendJson(res, 413, { ok: false, error: `${anyFile ? "a file" : isVideoHint ? "a video" : "an image"} can be at most ${limit / 1024 / 1024} MB` });
    }
    const num = (k: string) => {
      const v = url.searchParams.get(k);
      return v === null || v === "" ? undefined : Number(v);
    };
    try {
      // Given to the task field: it waits for its task and is no node (src/taskpics.ts).
      if (forTask) return sendJson(res, 200, { ok: true, ...keepTaskFile(this.root, tmp, name) });
      const node = await addUploadFile(this.root, tmp, {
        name,
        page: url.searchParams.get("page") ?? undefined,
        x: num("x"),
        y: num("y"),
        center: url.searchParams.get("center") === "1",
      });
      return sendJson(res, 200, { ok: true, node });
    } catch (e) {
      if (!(e instanceof BoardError)) throw e;
      return sendJson(res, e.code === 2 ? 404 : e.code === 1 ? 400 : 503, { ok: false, error: e.message });
    } finally {
      fs.rmSync(path.dirname(tmp), { recursive: true, force: true });
    }
  }

  handleFiles(req: http.IncomingMessage, res: http.ServerResponse) {
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "method not allowed");
    const pathname = new URL(req.url ?? "/", "http://local").pathname;
    // The DOM hint (plan §6): a page on this origin loads a project page in a same-origin frame and
    // writes which element is at x, y. Only headless Chrome on this machine asks for it.
    if (pathname === FRAME_PATH) {
      const src = new URL(req.url ?? "/", "http://local").searchParams.get("src") ?? "";
      if (!frameSrcOk(src)) return send(res, 400, "src must be a path on this origin");
      return send(res, 200, FRAME_PAGE, "text/html; charset=utf-8");
    }
    // A comment's page as the user saw it (src/pagestate.ts): its DOM, scripts off, for the server's Chrome
    // (the frame page loads it on this origin, so the page's fonts and pictures load).
    // A settings node as a page (src/settingspanel.ts), for a comment's pictures: its rows, no script.
    if (pathname.startsWith(PANEL_PATH)) {
      const id = pathname.slice(PANEL_PATH.length);
      if (!/^n_[0-9a-z]+$/.test(id)) return send(res, 404, "not found");
      return void settingsPanelPage(this.root, readBoard(this.root), id).then((html) => {
        if (!html) return send(res, 404, "not found");
        res.setHeader("Content-Security-Policy", "script-src 'none'; object-src 'none'");
        res.setHeader("Cache-Control", "no-store");
        return send(res, 200, html, "text/html; charset=utf-8");
      }).catch((e) => {
        // Not awaited, so the server's own try does not see it: it ended the server of all projects.
        this.log(`error: ${(e as Error).stack ?? e}`);
        if (!res.headersSent) send(res, 500, "server error");
      });
    }
    const st = /^\/__board\/state\/([ct]_[0-9a-f]{6})\/(state(?:-n_[0-9a-z]+)?\.html)$/.exec(pathname);
    if (st) {
      const file = path.join(contextDir(this.root, st[1]), st[2]);
      if (!fs.existsSync(file)) return send(res, 404, "not found");
      res.setHeader("Content-Security-Policy", "script-src 'none'; object-src 'none'");
      return sendFile(req, res, file);
    }
    // /~<id>/… = a node whose file is outside the project; serve only its folder.
    const ext = /^\/~([\w-]+)(\/.*)?$/.exec(pathname);
    if (ext) {
      const node = readBoard(this.root).nodes.filter(hasSrc).find((n) => n.id === ext[1] && path.isAbsolute(n.src));
      if (!node) return send(res, 404, "not found");
      const baseDir = node.root ?? path.dirname(node.src);
      const r = resolveArtifact(baseDir, ext[2] ?? "/");
      if ("status" in r) {
        if (r.status === 403) return send(res, 403, "forbidden");
        return send(res, 404, missingArtifactMessage(this.root, ext[2] ?? "/", baseDir));
      }
      return this.sendArtifact(req, res, r.file);
    }
    const r = resolveArtifact(this.root, pathname);
    if ("status" in r) {
      if (r.status === 403) return send(res, 403, "forbidden");
      return send(res, 404, missingArtifactMessage(this.root, pathname));
    }
    this.sendArtifact(req, res, r.file);
  }

  /** A file as it is, or an HTML page loaded in a frame with SCROLL_SCRIPT (a new tab gets the file as it is). */
  private sendArtifact(req: http.IncomingMessage, res: http.ServerResponse, file: string) {
    this.noteAsk(req, file);
    const html = /\.html?$/i.test(file);
    if (/\.(svg|png|jpe?g|webp|gif|avif)$/i.test(file)) {
      res.setHeader("Vary", "Origin");
      if (req.headers.origin === this.canvas) {
        res.setHeader("Access-Control-Allow-Origin", this.canvas);
      }
    }
    return html && req.headers["sec-fetch-dest"] === "iframe" ? sendFrameHtml(req, res, file) : sendFile(req, res, file);
  }

  close() {
    clearInterval(this.watchPoll);
    clearInterval(this.agentsPoll);
    clearInterval(this.contextSweep);
    for (const t of this.timers.values()) clearTimeout(t);
    clearTimeout(this.progressTimer);
    clearInterval(this.latePoll);
    this.fileWatch.close();
    void this.boardWatcher.close();
    void this.runsWatcher.close();
    void this.watchesWatcher.close();
    for (const c of this.clients) c.end();
    try {
      const cur = JSON.parse(fs.readFileSync(this.paths.server, "utf8")) as ServerInfo;
      if (cur.pid === process.pid) fs.rmSync(this.paths.server, { force: true });
    } catch {
      /* already gone */
    }
  }
}

/** The switches of the settings page, and the version. */
function preferencesView() {
  return { ok: true, version: pkgVersion(), panFull: panFull(), canvasDots: canvasDots(), ...gpuPrefs() };
}

/** What each switch is in the server's log, and where its value goes. Defaults: src/preferences.ts. */
const PREFERENCES: Record<PreferenceOp, [name: string, set: (on: boolean) => void]> = {
  pan: ["pan at full speed", setPanFull],
  dots: ["canvas dots", setCanvasDots],
  gpu: ["GPU canvas", (on) => setGpuPrefs({ gpuCanvas: on })],
  gpuZoom: ["smoother zoom", (on) => setGpuPrefs({ gpuZoom: on })],
};
/** `POST /api/preferences` after its guards: one switch. */
async function setPreference(req: http.IncomingMessage, res: http.ServerResponse, log: (l: string) => void) {
  let body: { op?: unknown; on?: unknown } = {};
  try {
    body = JSON.parse((await readBody(req, 4 * 1024)) || "{}");
  } catch {
    return sendJson(res, 400, { ok: false, error: "invalid JSON" });
  }
  const op = String(body.op);
  if (!Object.hasOwn(PREFERENCES, op) || typeof body.on !== "boolean")
    return sendJson(res, 400, { ok: false, error: `op must be one of ${Object.keys(PREFERENCES).join(", ")}, with on: true or false` });
  const [name, set] = PREFERENCES[op as PreferenceOp];
  set(body.on);
  log(`${name} ${body.on ? "on" : "off"} from the settings`);
  return sendJson(res, 200, preferencesView());
}

/** The canvas's files. The page gets the GPU choice in itself: an answer that comes later would draw the board twice
 *  (ui/gpuCanvas.ts). */
function serveUi(req: http.IncomingMessage, res: http.ServerResponse, pathname: string) {
  if (!fs.existsSync(path.join(UI_DIR, "index.html"))) {
    return send(res, 500, `The canvas UI is not built: ${rebuildHint()}.`);
  }
  const file = path.resolve(UI_DIR, "." + pathname);
  const inUi = file.startsWith(UI_DIR + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile();
  const cache = inUi && pathname.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-store";
  if (inUi && pathname !== "/index.html") return sendFile(req, res, file, cache);
  let html = fs.readFileSync(path.join(UI_DIR, "index.html"), "utf8");
  html = html.replace("<head>", () => `<head><script>window.__freymMac=${JSON.stringify(gpuPrefs())}</script>`);
  return send(res, 200, html, "text/html; charset=utf-8");
}


/** 404 message for a missing artifact; calls out canvas copies removed outside freym (e.g. by a build). */
export function missingArtifactMessage(root: string, urlPath: string, baseDir?: string): string {
  let rel: string;
  try {
    rel = decodeURIComponent(urlPath).replace(/^\/+/, "");
  } catch {
    return "not found";
  }
  if (!rel) return "not found";
  const abs = baseDir ? path.join(baseDir, rel) : "";
  if (readOwned(root).some((o) => o.kind === "copy" && (o.path === rel || (abs && o.path === abs)))) {
    return "not found — this canvas copy was removed outside freym (for example by a build cleaning its output folder)";
  }
  return "not found";
}

/**
* A promise in one project's background work that nobody caught. The server goes on for the other projects, and the error
* is in its log. An uncaught exception still ends the process, and so does each error before the server listens.
*/
function backgroundErrors(log: (line: string) => void): (reason: unknown) => void {
  return (reason) => log(`error in background work (the server goes on): ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}`);
}

/**
* Run the one server in this process. It refuses to start when another runs or the port is busy:
* there is one server per machine, on a fixed port.
*/
export async function runServer(opts: { port?: number; register?: string } = {}): Promise<{ port: number; close: () => Promise<void> }> {
  let port = opts.port ?? DEFAULT_PORT; // 0 = any free port (tests)
  const other = readDaemon();
  if (other && other.pid !== process.pid) throw new BoardError(`a board server already runs at ${other.url} (pid ${other.pid})`, 1);
  const token = crypto.randomBytes(18).toString("hex");
  const hosts = new Map<string, ProjectHost>();
  const log = (line: string) => console.error(`${new Date().toISOString().slice(11, 19)} ${line}`);
  const agentRunner = new AgentRunner(log);
  const hostFor = (slug: string): ProjectHost | null => {
    const have = hosts.get(slug);
    if (have) return have;
    const p = readProjects().find((x) => x.slug === slug);
    if (!p || !fs.existsSync(boardPaths(p.root).file)) return null;
    const h = new ProjectHost(p, port, log, agentRunner);
    hosts.set(slug, h);
    log(`${slug}: ${p.root}`);
    return h;
  };

  let closePromise: Promise<void> | null = null;
  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      clearInterval(heartbeat);
      for (const h of hosts.values()) h.close();
      await Promise.race([
        agentRunner.closeAll({ preserveForRestart: true }).catch(() => undefined),
        new Promise<void>((r) => setTimeout(r, 3500)),
      ]);
      clearDaemon(process.pid);
      server.close();
    })();
    return closePromise;
  };

  const tokenOk = (req: http.IncomingMessage) => {
    const t = req.headers["x-board-token"];
    return typeof t === "string" && t.length === token.length && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(token));
  };

  // The project list's buttons (src/hubstart.ts): one folder picker at a time.
  let picking = false;
  /** Open a folder from the hub as `freym serve` does: a board (made when missing), registered, its canvas. */
  const openStartFolder = (dir: string, name?: string) => {
    const root = prepareFolder(dir);
    const p = register(root, name);
    const h = hostFor(p.slug);
    if (!h) throw new BoardError(`no board in ${root}`, 2);
    return { ok: true, project: p, url: h.canvas };
  };

  const hub = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://local");
    // Internal loopback bridge for Claude PermissionRequest hooks (ask mode only; per-run random token).
    if (url.pathname === "/api/agents/internal/approval" && req.method === "POST") {
      const hookToken = String(req.headers["x-freym-hook-token"] ?? "");
      if (!hookToken) return sendJson(res, 403, { ok: false, error: "missing hook token" });
      let body: Record<string, unknown> = {};
      try {
        body = JSON.parse(await readBody(req, 64 * 1024)) as Record<string, unknown>;
      } catch {
        return sendJson(res, 400, { ok: false, error: "invalid JSON" });
      }
      const decision = await agentRunner.handleInternalApproval(hookToken, body as { tool_name?: string; tool_input?: Record<string, unknown> });
      if (!decision) return sendJson(res, 403, { ok: false, error: "invalid hook token" });
      return sendJson(res, 200, { ok: true, ...decision });
    }
    if (url.pathname === "/api/health") return sendJson(res, 200, { ok: true, build: BUILD, pid: process.pid, port });
    if (url.pathname === "/api/agents/busy" && req.method === "GET") {
      let clients = 0;
      for (const h of hosts.values()) clients += h.clientCount();
      return sendJson(res, 200, { ok: true, busy: agentRunner.hasActiveTurns(), clients });
    }
    if (url.pathname === "/api/projects" && req.method === "GET") {
      return sendJson(res, 200, {
        projects: readProjects().map((p) => ({ ...p, url: canvasOrigin(p.slug, port), files: filesOrigin(p.slug, port), active: hosts.has(p.slug) })),
      });
    }
    // The CLI only: a web page cannot read the token in ~/.board/daemon.json.
    if (url.pathname === "/api/register" || url.pathname === "/api/forget" || url.pathname === "/api/stop") {
      if (req.method !== "POST") return send(res, 405, "method not allowed");
      if (!tokenOk(req)) return sendJson(res, 403, { ok: false, error: "forbidden" });
      let body: { root?: unknown; slug?: unknown } = {};
      try {
        body = JSON.parse((await readBody(req)) || "{}");
      } catch {
        return sendJson(res, 400, { ok: false, error: "invalid JSON" });
      }
      if (url.pathname === "/api/stop") {
        sendJson(res, 200, { ok: true });
        setTimeout(() => {
          void close().finally(() => process.exit(0));
        }, 50);
        return;
      }
      if (url.pathname === "/api/forget") {
        if (typeof body.slug !== "string") return sendJson(res, 400, { ok: false, error: "slug?" });
        hosts.get(body.slug)?.close();
        hosts.delete(body.slug);
        try {
          return sendJson(res, 200, { ok: true, project: forget(body.slug) });
        } catch (e) {
          return sendJson(res, 404, { ok: false, error: (e as Error).message });
        }
      }
      const root = typeof body.root === "string" ? findRoot(body.root) : null;
      if (!root || path.resolve(root) !== path.resolve(body.root as string)) {
        return sendJson(res, 400, { ok: false, error: "no board in that folder (run `freym init` there)" });
      }
      const { name } = body as { name?: unknown };
      const p = register(root, typeof name === "string" && name.trim() ? name.trim() : undefined);
      const h = hostFor(p.slug);
      return sendJson(res, 200, { ok: true, project: p, url: h!.canvas, files: h!.files });
    }
    if (url.pathname === "/api/preferences" && (req.method === "GET" || req.method === "POST")) {
      if (req.method === "GET") return sendJson(res, 200, preferencesView());
      const bad = startGuard(req, port);
      if (bad) return sendJson(res, bad.status, { ok: false, error: bad.error });
      return setPreference(req, res, log);
    }
    // The buttons of the project list: open a folder, make a project.
    if (url.pathname === "/api/hub/open" || url.pathname === "/api/hub/new") {
      const bad = startGuard(req, port);
      if (bad) return sendJson(res, bad.status, { ok: false, error: bad.error });
      let body: { name?: unknown } = {};
      try {
        body = JSON.parse((await readBody(req, 8 * 1024)) || "{}");
      } catch {
        return sendJson(res, 400, { ok: false, error: "invalid JSON" });
      }
      try {
        if (url.pathname === "/api/hub/new") {
          const made = makeProjectFolder(body.name);
          return sendJson(res, 200, openStartFolder(made.dir, made.name));
        }
        if (picking) return sendJson(res, 409, { ok: false, error: "the folder picker is open already" });
        picking = true;
        let pick;
        try {
          pick = await pickFolder();
        } finally {
          picking = false;
        }
        if ("canceled" in pick) return sendJson(res, 200, { ok: false, canceled: true });
        return sendJson(res, 200, openStartFolder(pick.path));
      } catch (e) {
        if (e instanceof BoardError) return sendJson(res, e.code === 3 ? 500 : 400, { ok: false, error: e.message });
        log(`hub start: ${(e as Error).stack ?? e}`);
        return sendJson(res, 500, { ok: false, error: (e as Error).message });
      }
    }
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "method not allowed");
    if (url.pathname === "/") return send(res, 200, hubHtml(port), "text/html; charset=utf-8");
    // One project by its name: its canvas.
    const proj = /^\/p\/([a-z0-9-]+)\/?$/.exec(url.pathname)?.[1];
    if (proj) {
      if (!readProjects().some((p) => p.slug === proj)) return send(res, 404, "no such project");
      res.writeHead(302, { Location: `${canvasOrigin(proj, port)}/`, "Cache-Control": "no-store" });
      return res.end();
    }
    // The picture of one node (a page picture, an image, a sketch), for the folders.
    const thumb = /^\/thumb\/([a-z0-9-]+)\/(n_[0-9a-z]+)$/.exec(url.pathname);
    if (thumb) {
      const file = thumbFile(thumb[1], thumb[2]);
      // An image node's own file can be an SVG with a script: none runs on the hub's origin.
      res.setHeader("Content-Security-Policy", "script-src 'none'; object-src 'none'");
      return file ? sendFile(req, res, file) : send(res, 404, "not found");
    }
    return send(res, 404, "not found");
  };

  /** The list of projects, for the settings page of a canvas and for the project list. */
  const projectList = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> => {
    const url = new URL(req.url ?? "/", "http://local");
    if (url.pathname === "/api/settings/projects" && req.method === "GET") {
      if ((req.headers["sec-fetch-site"] ?? "same-origin") !== "same-origin") {
        sendJson(res, 403, { ok: false, error: "forbidden" });
        return true;
      }
      const list = readProjects()
        .filter((p) => fs.existsSync(boardPaths(p.root).file))
        .sort((a, b) => (b.openedAt ?? b.addedAt).localeCompare(a.openedAt ?? a.addedAt))
        .map((p) => ({
          slug: p.slug,
          name: p.name,
          folder: tilde(p.root),
          canvasUrl: `${canvasOrigin(p.slug, port)}/`,
        }));
      sendJson(res, 200, { ok: true, projectsHref: `http://localhost:${port}/`, projects: list });
      return true;
    }
    return false;
  };

  let HOST = /^$/; // set when the port is known
  const server = http.createServer(async (req, res) => {
    try {
      const host = (req.headers.host ?? "").toLowerCase();
      if (host === `localhost:${port}` || host === `127.0.0.1:${port}`) {
        if (await projectList(req, res)) return;
        return await hub(req, res);
      }
      const m = HOST.exec(host);
      // A foreign Host header means DNS rebinding or a misrouted request.
      if (!m) return send(res, 403, "forbidden host");
      const h = hostFor(m[1]);
      if (!h) return send(res, 404, `no project "${m[1]}" on this board server (run \`freym serve\` in its folder)`);
      if (m[2]) return h.handleFiles(req, res);
      if (await projectList(req, res)) return;
      return await h.handleCanvas(req, res);
    } catch (e) {
      log(`error: ${(e as Error).stack ?? e}`);
      if (!res.headersSent) send(res, 500, "server error");
      else res.end();
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", (e: NodeJS.ErrnoException) =>
      reject(e.code === "EADDRINUSE" ? new BoardError(`port ${port} is busy: another program uses it (pass --port)`, 3) : e),
    );
    server.listen(port, "127.0.0.1", () => resolve());
  });
  port = (server.address() as AddressInfo).port;
  agentRunner.setServerPort(port);
  agentRunner.setOnCommentsChanged((changedRoot) => {
    const key = canonicalRoot(changedRoot);
    for (const h of hosts.values()) {
      if (canonicalRoot(h.root) === key) h.notifyCommentsChanged();
    }
  });
  HOST = new RegExp(`^([a-z0-9-]+)(\\.files)?\\.localhost:${port}$`);
  const heartbeat = setInterval(() => {
    for (const h of hosts.values()) h.ping();
  }, 25_000);
  writeDaemon({ pid: process.pid, port, token, build: BUILD, version: pkgVersion(), startedAt: new Date().toISOString(), url: `http://localhost:${port}` });
  if (opts.register) {
    hostFor(register(opts.register).slug);
  }
  const restoredSessions = agentRunner.restoreAllProjects(readProjects().map((p) => p.root));
  if (restoredSessions.restored > 0) {
    log(
      `restored ${restoredSessions.restored} agent session${restoredSessions.restored === 1 ? "" : "s"}` +
        (restoredSessions.autoResuming.length ? ` (${restoredSessions.autoResuming.length} auto-resuming)` : ""),
    );
  }
  const shutdown = () => {
    void close().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("unhandledRejection", backgroundErrors(log));
  log(`board server ${BUILD} on http://localhost:${port} (pid ${process.pid})`);
  return { port, close };
}

/** Ask the running server (CLI → server, with the token). */
export async function callServer(pathname: string, body: unknown): Promise<Record<string, unknown>> {
  const d = readDaemon();
  if (!d) throw new BoardError("no board server runs (start it with `freym serve`)", 2);
  const r = await fetch(`http://localhost:${d.port}${pathname}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Board-Token": d.token },
    body: JSON.stringify(body ?? {}),
  });
  const data = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r.ok) throw new BoardError(String(data.error ?? `HTTP ${r.status}`), r.status === 404 ? 2 : r.status === 400 ? 1 : 3);
  return data;
}
