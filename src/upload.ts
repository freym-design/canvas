// Images and videos the user adds on the canvas (the image/video tools, a drop from Finder, ⌘V/Ctrl+V):
// the server checks the magic bytes, writes the file into the project's `uploads/` folder and adds a node.
// The canvas never names a path: the server makes the file name and the add op.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { BoardError } from "./errors.js";
import { apply, MIN_H, MIN_W, type BoardNode } from "./store.js";
import { fitSize, mediaSize } from "./media.js";
import { uploadsDir } from "./storage.js";
import { recordOwned } from "./owned.js";

/** Image byte limit (40 MB: Retina screenshots & iPhone HEICs fit). */
export const UPLOAD_LIMIT = 40 * 1024 * 1024;
/** Video byte limit (250 MB: screen recordings & phone clips fit without exhausting RAM). */
export const VIDEO_UPLOAD_LIMIT = 250 * 1024 * 1024;

export type ImageType = "png" | "jpg" | "gif" | "webp" | "avif" | "heic";
export type VideoType = "mp4" | "webm" | "mov" | "m4v";
export type MediaType = ImageType | VideoType;

const ISO_VIDEO_BRANDS = new Set([
  "isom", "iso2", "iso3", "iso4", "iso5", "iso6",
  "mp41", "mp42", "avc1", "hev1", "hvc1", "mp71",
  "dash", "MSNV", "3gp4", "3gp5", "3gp6", "M4V ", "M4VH", "M4VP", "qt  ",
]);

/** Sound (.m4a, .m4b, .m4p) and Canon's raw pictures: the same container, often with `isom` or `mp42` beside their own brand. */
const NOT_VIDEO_MAJORS = new Set(["M4A ", "M4B ", "M4P ", "crx "]);

/** Extract ISO BMFF `ftyp` major + compatible brands (skipping a leading `free`/`wide`/`skip` box if present). */
function readFtypBrands(b: Buffer): string[] | null {
  let off = 0;
  for (let hop = 0; hop < 3 && off + 12 <= b.length; hop++) {
    const size = b.readUInt32BE(off);
    const box = b.toString("latin1", off + 4, off + 8);
    if (box === "ftyp") {
      const end = Math.min(off + (size >= 12 ? size : 64), b.length, off + 64);
      const brands = [b.toString("latin1", off + 8, off + 12)];
      for (let i = off + 16; i + 4 <= end; i += 4) brands.push(b.toString("latin1", i, i + 4));
      return brands;
    }
    if ((box === "free" || box === "wide" || box === "skip") && size >= 8 && off + size <= b.length) {
      off += size;
      continue;
    }
    break;
  }
  return null;
}

/** The type from the first bytes (never from the name or the Content-Type). No SVG: it can hold script. */
export function sniffImage(b: Buffer): ImageType | null {
  if (b.length < 12) return null;
  if (b[0] === 0x89 && b.toString("latin1", 1, 4) === "PNG") return "png";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
  if (b.toString("latin1", 0, 4) === "GIF8") return "gif";
  if (b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "webp";
  if (b.toString("latin1", 4, 8) === "ftyp") {
    const brands = readFtypBrands(b);
    if (brands?.some((x) => x === "avif" || x === "avis")) return "avif";
    if (brands?.some((x) => ["heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1"].includes(x))) return "heic";
  }
  return null;
}

/** Video type from magic bytes (MP4, MOV, M4V, WebM). Never matches image `ftyp` (AVIF/HEIC). */
export function sniffVideo(b: Buffer): VideoType | null {
  if (b.length < 12) return null;
  if (sniffImage(b)) return null;
  // WebM: EBML header (1A 45 DF A3) with "webm" DocType in the opening header.
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) {
    if (b.subarray(0, Math.min(b.length, 64)).includes(Buffer.from("webm", "latin1"))) return "webm";
    return null;
  }
  const brands = readFtypBrands(b);
  if (brands && !NOT_VIDEO_MAJORS.has(brands[0]) && brands.some((x) => ISO_VIDEO_BRANDS.has(x))) {
    const major = brands[0];
    if (major === "qt  ") return "mov";
    if (major === "M4V " || major === "M4VH" || major === "M4VP") return "m4v";
    return "mp4";
  }
  return null;
}

/** Sniff an uploadable image or video from its opening bytes (128 bytes is enough). */
export function sniffMedia(b: Buffer): { kind: "image"; type: ImageType } | { kind: "video"; type: VideoType } | null {
  const img = sniffImage(b);
  if (img) return { kind: "image", type: img };
  const vid = sniffVideo(b);
  if (vid) return { kind: "video", type: vid };
  return null;
}

/** "IMG_0042 (1).HEIC" → "img-0042-1"; empty → fallback. */
function stem(name: string | null | undefined, fallback = "image"): string {
  const base = path.basename(name ?? "").replace(/\.[^.]*$/, "");
  return (
    base
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || fallback
  );
}

/** The node's title: the file name as the user knows it, without the extension. */
function titleOf(name: string | null | undefined, fallback = "Image"): string {
  const t = path.basename(name ?? "").replace(/\.[^.]*$/, "").trim();
  return t.slice(0, 80) || fallback;
}

function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** Writes `bytes` as a new file (never over an old one); returns its path. */
function writeNew(dir: string, base: string, ext: string, bytes: Buffer): string {
  for (let i = 1; i < 1000; i++) {
    const file = path.join(dir, `${base}${i === 1 ? "" : `-${i}`}.${ext}`);
    try {
      fs.writeFileSync(file, bytes, { flag: "wx" });
      return file;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
  throw new BoardError(`could not find a free file name in ${dir}`, 3);
}

/** Copies (or clones via APFS COW) `sourceFile` into a new file in `dir` without overwriting. */
function copyNew(dir: string, base: string, ext: string, sourceFile: string): string {
  const flags = fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE;
  for (let i = 1; i < 1000; i++) {
    const file = path.join(dir, `${base}${i === 1 ? "" : `-${i}`}.${ext}`);
    try {
      fs.copyFileSync(sourceFile, file, flags);
      return file;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
  throw new BoardError(`could not find a free file name in ${dir}`, 3);
}

/** Reads up to `n` leading bytes from a file on disk for magic-byte sniffing. */
export function readFileHead(file: string, n = 128): Buffer {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.allocUnsafe(n);
    const got = fs.readSync(fd, buf, 0, n, 0);
    return buf.subarray(0, got);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** HEIC/HEIF (iPhone photos) → JPEG with macOS sips: browsers other than Safari cannot show HEIC. */
export function heicToJpeg(bytes: Buffer, ext = "heic"): Buffer {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "board-heic-"));
  try {
    const src = path.join(dir, `in.${ext}`);
    const out = path.join(dir, "out.jpg");
    fs.writeFileSync(src, bytes);
    try {
      execFileSync("sips", ["-s", "format", "jpeg", "-s", "formatOptions", "90", src, "--out", out], { stdio: "ignore", timeout: 60_000 });
    } catch {
      throw new BoardError(`could not convert the ${ext.toUpperCase()} photo to JPEG (sips, macOS only)`, 1);
    }
    return fs.readFileSync(out);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The EXIF orientation of a JPEG (1 when there is none). A phone stores a portrait photo
 * sideways with orientation 6 or 8; the browser turns it upright, so 5–8 swap width and height.
 */
export function jpegOrientation(b: Buffer): number {
  try {
    if (b[0] !== 0xff || b[1] !== 0xd8) return 1;
    let i = 2;
    while (i + 4 <= b.length && b[i] === 0xff) {
      const m = b[i + 1];
      if (m === 0xda || m === 0xd9) break; // the picture data starts: no EXIF before it
      const len = b.readUInt16BE(i + 2);
      if (m === 0xe1 && b.toString("latin1", i + 4, i + 10) === "Exif\0\0") {
        const t = i + 10;
        const le = b.toString("latin1", t, t + 2) === "II";
        const u16 = (o: number) => (le ? b.readUInt16LE(o) : b.readUInt16BE(o));
        const u32 = (o: number) => (le ? b.readUInt32LE(o) : b.readUInt32BE(o));
        const ifd = t + u32(t + 4);
        const n = u16(ifd);
        for (let k = 0; k < n; k++) {
          const e = ifd + 2 + k * 12;
          if (u16(e) === 0x0112) {
            const o = u16(e + 8);
            return o >= 1 && o <= 8 ? o : 1;
          }
        }
        return 1;
      }
      i += 2 + len;
    }
  } catch {
    /* a broken EXIF block: show it as stored */
  }
  return 1;
}

/** AVIF has no size reader in media.ts: ask sips (macOS); null elsewhere. */
function sipsSize(file: string): { w: number; h: number } | null {
  try {
    const out = execFileSync("sips", ["-g", "pixelWidth", "-g", "pixelHeight", file], { encoding: "utf8", timeout: 10_000 });
    const w = Number(/pixelWidth:\s*(\d+)/.exec(out)?.[1]);
    const h = Number(/pixelHeight:\s*(\d+)/.exec(out)?.[1]);
    return w > 0 && h > 0 ? { w, h } : null;
  } catch {
    return null;
  }
}

export type UploadPlace = {
  name?: string | null;
  page?: string;
  /** Flow coordinates. With center, the node's centre goes there; else its top-left corner. */
  x?: number;
  y?: number;
  center?: boolean;
};

async function finishMediaNode(
  root: string,
  file: string,
  media: { kind: "image"; type: ImageType } | { kind: "video"; type: VideoType },
  place: UploadPlace,
  turned = false,
): Promise<BoardNode> {
  recordOwned(root, "upload", file);
  const stored = mediaSize(file) ?? (media.kind === "image" ? sipsSize(file) : null) ?? { w: 800, h: 600 };
  const fitted = fitSize(turned ? { w: stored.h, h: stored.w } : stored);
  // A tiny picture or clip grows to the smallest node size with its own proportions (never stretched).
  const up = Math.max(1, MIN_W / fitted.w, MIN_H / fitted.h);
  const size = { w: Math.round(fitted.w * up), h: Math.round(fitted.h * up) };
  const finite = (n: number | undefined): n is number => typeof n === "number" && Number.isFinite(n);
  const at =
    finite(place.x) && finite(place.y)
      ? place.center
        ? { x: Math.round(place.x - size.w / 2), y: Math.round(place.y - size.h / 2) }
        : { x: Math.round(place.x), y: Math.round(place.y) }
      : {};
  try {
    const { node } = await apply(root, {
      op: "add",
      src: path.relative(root, file).split(path.sep).join("/"),
      title: titleOf(place.name, media.kind === "video" ? "Video" : "Image"),
      page: place.page,
      meta: { upload: { name: path.basename(place.name ?? "") || null, type: media.type } },
      own: true,
      ...at,
      w: size.w,
      h: size.h,
    });
    return node!;
  } catch (e) {
    fs.rmSync(file, { force: true }); // no node, no orphan file
    throw e;
  }
}

/** Checks the bytes, writes uploads/<stamp>-<name>.<ext> and adds an image or video node for it. */
export async function addUpload(root: string, bytes: Buffer, place: UploadPlace): Promise<BoardNode> {
  const media = sniffMedia(bytes);
  if (!media) throw new BoardError("not an image or video (PNG, JPEG, GIF, WebP, AVIF, HEIC, MP4, MOV or WebM)", 1);
  if (media.kind === "image" && bytes.length > UPLOAD_LIMIT) {
    throw new BoardError(`an image can be at most ${UPLOAD_LIMIT / 1024 / 1024} MB`, 1);
  }
  if (media.kind === "video" && bytes.length > VIDEO_UPLOAD_LIMIT) {
    throw new BoardError(`a video can be at most ${VIDEO_UPLOAD_LIMIT / 1024 / 1024} MB`, 1);
  }
  let data = bytes;
  let ext: string = media.type;
  if (media.type === "heic") {
    data = heicToJpeg(bytes);
    ext = "jpg";
  }
  // freym/uploads/ (the work folder, storage plan §7); a project with a freym/ of its own keeps uploads/.
  const dir = uploadsDir(root);
  fs.mkdirSync(dir, { recursive: true });
  const file = writeNew(dir, `${stamp()}-${stem(place.name, media.kind)}`, ext, data);
  const turned = ext === "jpg" && jpegOrientation(data) >= 5;
  return finishMediaNode(root, file, media, place, turned);
}

/**
 * Adds an uploaded image or video from a file on disk without buffering large videos in RAM.
 * Clones videos via APFS copy-on-write when possible; converts HEIC images to JPEG as usual.
 */
export async function addUploadFile(root: string, sourceFile: string, place: UploadPlace): Promise<BoardNode> {
  const st = fs.statSync(sourceFile);
  if (!st.isFile()) throw new BoardError("not a file", 1);
  const head = readFileHead(sourceFile, 128);
  const media = sniffMedia(head);
  if (!media) throw new BoardError("not an image or video (PNG, JPEG, GIF, WebP, AVIF, HEIC, MP4, MOV or WebM)", 1);
  if (media.kind === "image") {
    if (st.size > UPLOAD_LIMIT) throw new BoardError(`an image can be at most ${UPLOAD_LIMIT / 1024 / 1024} MB`, 1);
    return addUpload(root, fs.readFileSync(sourceFile), place);
  }
  if (st.size > VIDEO_UPLOAD_LIMIT) {
    throw new BoardError(`a video can be at most ${VIDEO_UPLOAD_LIMIT / 1024 / 1024} MB`, 1);
  }
  const dir = uploadsDir(root);
  fs.mkdirSync(dir, { recursive: true });
  const file = copyNew(dir, `${stamp()}-${stem(place.name, "video")}`, media.type, sourceFile);
  return finishMediaNode(root, file, media, place, false);
}
