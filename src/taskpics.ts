import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { BoardError } from "./errors.js";
import { boardPaths } from "./store.js";
import { heicToJpeg, readFileHead, sniffImage, sniffVideo, UPLOAD_LIMIT, VIDEO_UPLOAD_LIMIT } from "./upload.js";

/** On one task, pictures and other files together. */
export const TASK_PICS_MAX = 8;
/** The server's own names: nothing a client sends is a path. */
const NAME = /^p_[0-9a-f]{12}\.(png|jpg|gif|webp)$/;
/** Not a picture: our id, then the user's name for it (safeName). It is never served: an .html or .svg could run on the canvas. */
const FILE = /^f_[0-9a-f]{12}-[\p{L}\p{N}][\p{L}\p{M}\p{N}._-]{0,79}$/u;
/** A picture or a file of the user's. */
export const isTaskFile = (name: string) => NAME.test(name) || FILE.test(name);

const contextBase = (root: string) => path.join(boardPaths(root).dir, "context");
/** Uploaded, and no task names it yet (src/context.ts sweepContext removes one after a day). */
export const pastedDir = (root: string) => path.join(contextBase(root), "pasted");

/** Checks the bytes of an uploaded picture and keeps it until its task comes; its name. */
export function keepTaskPic(root: string, sourceFile: string): string {
  const type = sniffImage(readFileHead(sourceFile, 128));
  if (!type) throw new BoardError("not a picture (PNG, JPEG, GIF, WebP, AVIF or HEIC)", 1);
  if (fs.statSync(sourceFile).size > UPLOAD_LIMIT) throw new BoardError(`a picture can be at most ${UPLOAD_LIMIT / 1024 / 1024} MB`, 1);
  // An agent reads PNG, JPEG, GIF and WebP.
  const other = type === "heic" || type === "avif";
  const name = `p_${crypto.randomBytes(6).toString("hex")}.${other ? "jpg" : type}`;
  fs.mkdirSync(pastedDir(root), { recursive: true });
  const file = path.join(pastedDir(root), name);
  if (other) fs.writeFileSync(file, heicToJpeg(fs.readFileSync(sourceFile), type));
  else fs.copyFileSync(sourceFile, file, fs.constants.COPYFILE_EXCL);
  return name;
}

/** «Отчёт Q3 (final).PDF» → «Отчёт-Q3-final.pdf»: one word for a shell and for the agent's line, still the user's name. */
export function safeName(raw: string | null | undefined, video?: string | null): string {
  const base = (raw ?? "").normalize("NFC").split(/[\\/]/).pop()!;
  const clean = base.replace(/[^\p{L}\p{M}\p{N}._-]+/gu, "-").replace(/^[^\p{L}\p{N}]+/u, "");
  const ext = /\.([a-z0-9]{1,8})$/i.exec(clean)?.[0] ?? "";
  const stem = [...clean.slice(0, clean.length - ext.length)].slice(0, 60).join("").replace(/-*\.-*/g, ".").replace(/-{2,}/g, "-").replace(/[-.]+$/, "");
  const known = video && !/^\.(mp4|mov|m4v|webm)$/i.test(ext) ? `${ext}.${video}` : ext;
  return `${stem || "file"}${known.toLowerCase()}`;
}

/** Keeps what the user gave the task field until its task comes: a picture as above, any other file as it is. */
export function keepTaskFile(root: string, sourceFile: string, name: string | null): { picture: string } | { file: string } {
  const head = readFileHead(sourceFile, 128);
  if (sniffImage(head)) return { picture: keepTaskPic(root, sourceFile) };
  if (fs.statSync(sourceFile).size > VIDEO_UPLOAD_LIMIT) throw new BoardError(`a file can be at most ${VIDEO_UPLOAD_LIMIT / 1024 / 1024} MB`, 1);
  const file = `f_${crypto.randomBytes(6).toString("hex")}-${safeName(name, sniffVideo(head))}`;
  fs.mkdirSync(pastedDir(root), { recursive: true });
  fs.copyFileSync(sourceFile, path.join(pastedDir(root), file), fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE);
  return { file };
}

/** The names a new task sends: each one is uploaded and has no task yet. */
export function checkTaskFiles(root: string, raw: { pictures?: unknown; files?: unknown } | undefined): { pictures: string[]; files: string[] } {
  const read = (list: unknown, ok: RegExp, what: string) => {
    if (list === undefined || list === null) return [];
    if (!Array.isArray(list) || !list.every((x) => typeof x === "string" && ok.test(x))) throw new BoardError(`${what}s must be a list of uploaded ${what}s`, 1);
    return [...new Set(list as string[])];
  };
  const pictures = read(raw?.pictures, NAME, "picture");
  const files = read(raw?.files, FILE, "file");
  if (pictures.length + files.length > TASK_PICS_MAX) throw new BoardError(`a task takes at most ${TASK_PICS_MAX} ${files.length ? "files" : "pictures"}`, 1);
  const here = (n: string) => fs.existsSync(path.join(pastedDir(root), n));
  if (!pictures.every(here)) throw new BoardError("a picture is not here any more: paste it again", 1);
  if (!files.every(here)) throw new BoardError("a file is not here any more: add it again", 1);
  return { pictures, files };
}

/** The pictures and files go into the task's own folder. */
export function giveTaskFiles(root: string, taskId: string, names: string[]) {
  if (!names.length) return;
  const dir = path.join(contextBase(root), taskId);
  fs.mkdirSync(dir, { recursive: true });
  for (const n of names) fs.renameSync(path.join(pastedDir(root), n), path.join(dir, n));
}

/** A task's picture on this Mac, or null (a board from git has the names, not the files). The canvas shows this one: pictures only. */
export const taskPicFile = (root: string, taskId: string, name: string): string | null => (NAME.test(name) ? ownFile(root, taskId, name) : null);

function ownFile(root: string, taskId: string, name: string): string | null {
  if (!/^t_[0-9a-f]{6}$/.test(taskId) || !isTaskFile(name)) return null;
  const file = path.join(contextBase(root), taskId, name);
  try {
    return fs.lstatSync(file).isFile() ? file : null;
  } catch {
    return null;
  }
}

/** As the watch line and --json name them (relative to the project). */
export const taskFilePaths = (root: string, taskId: string, names: string[] | undefined): string[] =>
  (names ?? []).flatMap((n) => {
    const f = ownFile(root, taskId, n);
    return f ? [path.relative(root, f).split(path.sep).join("/")] : [];
  });
