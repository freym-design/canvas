// Media files (images, videos) on the board: what kind a src is, and the
// natural size of a local file, so `freym add` can give the node its shape.
import fs from "node:fs";
import { execFileSync } from "node:child_process";


export type MediaKind = "image" | "video" | null;

export function mediaKind(src: string): MediaKind {
  const ext = /\.([a-z0-9]+)(?:[?#].*)?$/i.exec(src)?.[1]?.toLowerCase();
  if (!ext) return null;
  if (["png", "jpg", "jpeg", "webp", "gif", "svg", "avif"].includes(ext)) return "image";
  if (["mp4", "webm", "mov", "m4v"].includes(ext)) return "video";
  return null;
}

/** Natural pixel size of a local image or video, or null when it cannot be read. */
export function mediaSize(file: string): { w: number; h: number } | null {
  try {
    const kind = mediaKind(file);
    if (kind === "video") return videoSize(file);
    if (kind === "image") return imageSize(file);
  } catch {
    /* unreadable: the caller falls back to a default size */
  }
  return null;
}

function videoSize(file: string) {
  try {
    const raw = execFileSync(
      "ffprobe",
      ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height:stream_tags=rotate:stream_side_data=rotation", "-of", "json", file],
      { encoding: "utf8", timeout: 5000 },
    );
    const parsed = JSON.parse(raw) as {
      streams?: { width?: number; height?: number; tags?: { rotate?: string }; side_data_list?: { rotation?: number }[] }[];
    };
    const s = parsed.streams?.[0];
    const w = Number(s?.width);
    const h = Number(s?.height);
    if (w > 0 && h > 0) {
      const rot = Number(s?.tags?.rotate ?? s?.side_data_list?.find((d) => typeof d.rotation === "number")?.rotation ?? 0);
      const quarter = Math.abs(Math.round(rot)) % 180 === 90;
      return quarter ? { w: h, h: w } : { w, h };
    }
  } catch {
    /* fall back to plain csv probe */
  }
  try {
    const out = execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", file], {
      encoding: "utf8",
      timeout: 5000,
    });
    const [w, h] = out.trim().split(",").map(Number);
    if (w > 0 && h > 0) return { w, h };
  } catch {
    /* no ffprobe on this Mac */
  }
  return mp4Size(file);
}

/**
 * The size an MP4, MOV or M4V says itself, for a Mac without ffprobe: the track
 * header (`tkhd`) of its video track, turned as a phone's clip is. Reads the box heads only, never the film.
 */
function mp4Size(file: string): { w: number; h: number } | null {
  const fd = fs.openSync(file, "r");
  try {
    const read = (at: number, n: number) => {
      const b = Buffer.alloc(n);
      return b.subarray(0, fs.readSync(fd, b, 0, n, at));
    };
    const boxes = (from: number, to: number) => {
      const out: { type: string; at: number; end: number }[] = [];
      for (let at = from; at + 8 <= to && out.length < 1000; ) {
        const head = read(at, 16);
        if (head.length < 8) break;
        let size = head.readUInt32BE(0);
        let skip = 8;
        if (size === 1 && head.length === 16) {
          size = Number(head.readBigUInt64BE(8));
          skip = 16;
        } else if (size === 0) size = to - at; // to the end
        if (size < skip || at + size > to) break;
        out.push({ type: head.toString("latin1", 4, 8), at: at + skip, end: at + size });
        at += size;
      }
      return out;
    };
    const inside = (list: ReturnType<typeof boxes>, type: string) => list.filter((b) => b.type === type).flatMap((b) => boxes(b.at, b.end));
    for (const trak of inside(boxes(0, fs.fstatSync(fd).size), "moov").filter((b) => b.type === "trak")) {
      const parts = boxes(trak.at, trak.end);
      const hdlr = inside(parts, "mdia").find((b) => b.type === "hdlr");
      const tkhd = parts.find((b) => b.type === "tkhd");
      if (!tkhd || !hdlr || read(hdlr.at + 8, 4).toString("latin1") !== "vide") continue;
      const b = read(tkhd.at, 96);
      const m = b[0] === 1 ? 52 : 40; // the matrix: version 1 has 64-bit times before it
      if (b.length < m + 44) continue;
      const w = Math.round(b.readUInt32BE(m + 36) / 65536);
      const h = Math.round(b.readUInt32BE(m + 40) / 65536);
      const quarter = b.readInt32BE(m) === 0 && b.readInt32BE(m + 4) !== 0;
      if (w > 0 && h > 0) return quarter ? { w: h, h: w } : { w, h };
    }
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

const shown = new Map<string, { at: string; size: { w: number; h: number } | null }>();

/**
 * The size at which a browser shows a local image: a photo turned by its EXIF tag is turned here too. Kept per version
 * of the file, and only the head of the file is read: the project list asks for each picture on each load.
 */
export function shownSize(file: string): { w: number; h: number } | null {
  try {
    const st = fs.statSync(file);
    const at = `${st.mtimeMs}:${st.size}`;
    const hit = shown.get(file);
    if (hit?.at === at) return hit.size;
    const fd = fs.openSync(file, "r");
    let head: Buffer;
    try {
      const b = Buffer.alloc(Math.min(st.size, 128 * 1024));
      head = b.subarray(0, fs.readSync(fd, b, 0, b.length, 0));
    } finally {
      fs.closeSync(fd);
    }
    const found = sizeIn(head) ?? (st.size > head.length ? imageSize(file) : null);
    const size = found && jpegOrientation(head) >= 5 ? { w: found.h, h: found.w } : found;
    if (shown.size > 2000) shown.clear();
    shown.set(file, { at, size });
    return size;
  } catch {
    return null;
  }
}

const imageSize = (file: string) => sizeIn(fs.readFileSync(file));

function sizeIn(b: Buffer): { w: number; h: number } | null {
  // PNG: IHDR width/height, big-endian
  if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47) return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
  // GIF: logical screen size, little-endian
  if (b.toString("ascii", 0, 3) === "GIF") return { w: b.readUInt16LE(6), h: b.readUInt16LE(8) };
  // JPEG: the first SOFn segment
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return null;
      const m = b[i + 1];
      const len = b.readUInt16BE(i + 2);
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
        return { w: b.readUInt16BE(i + 7), h: b.readUInt16BE(i + 5) };
      }
      i += 2 + len;
    }
    return null;
  }
  // WebP: VP8 / VP8L / VP8X
  if (b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") {
    const chunk = b.toString("ascii", 12, 16);
    if (chunk === "VP8 ") return { w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff };
    if (chunk === "VP8L") {
      const bits = b.readUInt32LE(21);
      return { w: (bits & 0x3fff) + 1, h: ((bits >> 14) & 0x3fff) + 1 };
    }
    if (chunk === "VP8X") return { w: 1 + b.readUIntLE(24, 3), h: 1 + b.readUIntLE(27, 3) };
  }
  // SVG: width/height attributes, else the viewBox
  const head = b.toString("utf8", 0, 2048);
  if (/<svg[\s>]/i.test(head)) {
    const w = Number(/\bwidth="([\d.]+)(?:px)?"/i.exec(head)?.[1]);
    const h = Number(/\bheight="([\d.]+)(?:px)?"/i.exec(head)?.[1]);
    if (w > 0 && h > 0) return { w, h };
    const vb = /viewBox="[\d.\s-]*?([\d.]+)[\s,]+([\d.]+)"/i.exec(head);
    if (vb) return { w: Number(vb[1]), h: Number(vb[2]) };
  }
  return null;
}

/** The EXIF orientation of a JPEG (1 when it has none or it cannot be read). */
export function jpegOrientation(buf: Buffer): number {
  try {
    let i = 2;
    while (i + 4 <= buf.length && buf[i] === 0xff) {
      const m = buf[i + 1];
      if (m === 0xda || m === 0xd9) break;
      const len = buf.readUInt16BE(i + 2);
      if (m === 0xe1 && buf.toString("latin1", i + 4, i + 10) === "Exif\0\0") {
        const t = i + 10; // the TIFF header
        const le = buf.toString("latin1", t, t + 2) === "II";
        const u16 = (o: number) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
        const u32 = (o: number) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
        const ifd = t + u32(t + 4);
        for (let k = 0, n = u16(ifd); k < n; k++) {
          const e = ifd + 2 + k * 12;
          if (u16(e) === 0x0112) {
            const v = u16(e + 8);
            return v >= 1 && v <= 8 ? v : 1;
          }
        }
        return 1;
      }
      i += 2 + len;
    }
  } catch {
    /* a short or odd file: no turn */
  }
  return 1;
}

/** Scales a natural size down so its long side is at most `max`. */
export function fitSize(size: { w: number; h: number }, max = 960): { w: number; h: number } {
  const k = Math.min(1, max / Math.max(size.w, size.h));
  return { w: Math.round(size.w * k), h: Math.round(size.h * k) };
}
