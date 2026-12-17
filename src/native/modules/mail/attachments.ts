// Attachment helpers: file-name sanitising, the export folder, and the JPEG conversion used by mail_view_attachment.
// Nothing here writes outside the export folder or the private temporary folder created for one conversion.
import { execFile } from "node:child_process";
import { closeSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { InvalidInputError } from "../../lib/errors.js";

/** Extensions per coarse attachment kind, used by mail_list_attachments `kind`. */
export const KIND_EXTENSIONS: Record<string, string[]> = {
  image: ["jpg", "jpeg", "png", "gif", "heic", "heif", "tif", "tiff", "bmp", "webp", "svg"],
  pdf: ["pdf"],
  document: ["doc", "docx", "odt", "rtf", "txt", "pages", "md"],
  spreadsheet: ["xls", "xlsx", "csv", "ods", "numbers"],
  presentation: ["ppt", "pptx", "key", "odp"],
  audio: ["mp3", "m4a", "wav", "aac", "aiff", "flac", "ogg"],
  video: ["mov", "mp4", "m4v", "avi", "mkv", "webm"],
  archive: ["zip", "rar", "7z", "tar", "gz", "tgz", "dmg"],
  calendar: ["ics"],
};

export const ATTACHMENT_KINDS = Object.keys(KIND_EXTENSIONS) as [string, ...string[]];

const VIEWABLE_TYPES = new Set(["image/jpeg", "image/jpg", "image/png", "image/gif", "image/heic", "image/heif", "image/tiff", "image/bmp", "image/webp"]);

export function isViewableImage(contentType: string, fileName: string): boolean {
  const t = contentType.toLowerCase();
  if (VIEWABLE_TYPES.has(t)) return true;
  if (t === "application/octet-stream" || t === "") return /\.(jpe?g|png|gif|heic|heif|tiff?|bmp|webp)$/i.test(fileName);
  return false;
}

/** A plain file name: no directory part, no control or reserved characters, no leading dot, at most 100 characters (extension kept). */
export function sanitizeFileName(raw: string): string {
  // eslint-disable-next-line no-control-regex
  let n = raw.normalize("NFC").replace(/[\u0000-\u001f\u007f]/g, "");
  n = basename(n.replace(/\\/g, "/"));
  n = n.replace(/[<>:"|?*\u202a-\u202e\u2066-\u2069]/g, "_").replace(/\s+/g, " ").trim().replace(/^\.+/, "").replace(/[. ]+$/, "");
  if (n.length > 100) {
    const dot = n.lastIndexOf(".");
    const ext = dot > 0 && n.length - dot <= 12 ? n.slice(dot) : "";
    n = `${n.slice(0, 100 - ext.length)}${ext}`;
  }
  return n === "" ? "attachment" : n;
}

export function resolveMailExportDir(configured?: string): { dir: string; isDefault: boolean } {
  const raw = configured && configured.trim() !== "" ? configured.trim() : "";
  if (!raw) return { dir: join(tmpdir(), "apple-mcp-mail-export"), isDefault: true };
  const expanded = raw === "~" ? homedir() : raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw;
  return { dir: resolve(expanded), isDefault: false };
}

/** Create the export folder (0700) if needed and refuse a symlinked or foreign-owned default folder. Returns its real path. */
export function prepareExportDir(dir: string, isDefault: boolean): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (isDefault) {
    if (st.isSymbolicLink() || !st.isDirectory()) throw new InvalidInputError("The default export folder is not a plain directory; remove it or set apps.mail.exportDir.");
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new InvalidInputError("The default export folder belongs to another user; set apps.mail.exportDir.");
  }
  const real = realpathSync(dir);
  if (!lstatSync(real).isDirectory()) throw new InvalidInputError("apps.mail.exportDir is not a directory.");
  return real;
}

/** Write `data` as a new file `<uid>-<index>-<name>` inside `dir` (never overwrites; mode 0600). Returns the path and final name. */
export function writeExport(dir: string, uid: number, index: number, name: string, data: Buffer): { path: string; fileName: string } {
  const safe = sanitizeFileName(name);
  const base = resolve(dir);
  for (let n = 0; n < 100; n++) {
    const fileName = `${uid}-${index}-${n === 0 ? "" : `${n + 1}-`}${safe}`;
    const path = resolve(base, fileName);
    if (path !== join(base, fileName) || !path.startsWith(base + sep)) throw new InvalidInputError("Refusing a file name that leaves the export folder.");
    try {
      const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try { writeSync(fd, data); } finally { closeSync(fd); }
      return { path, fileName };
    } catch (err) {
      if ((err as { code?: string }).code === "EEXIST") continue;
      throw err;
    }
  }
  throw new InvalidInputError("Too many exported files with the same name; clean the export folder.");
}

/* ---------------- JPEG conversion (sips) ---------------- */

const SIPS = "/usr/bin/sips";

function runSips(args: string[]): Promise<string> {
  return new Promise((res, rej) => {
    execFile(SIPS, args, { timeout: 30_000, maxBuffer: 1024 * 1024 }, (err, stdout) => (err ? rej(new Error("The image could not be converted (sips failed): it may be corrupt or in an unsupported format.")) : res(stdout)));
  });
}

function extFor(contentType: string, fileName: string): string {
  const m = /\.([a-z0-9]{2,5})$/i.exec(fileName);
  if (m) return m[1]!.toLowerCase();
  const t = contentType.toLowerCase().split("/")[1] ?? "img";
  return t === "jpeg" ? "jpg" : t.replace(/[^a-z0-9]/g, "").slice(0, 5) || "img";
}

export interface JpegResult { data: Buffer; width: number; height: number; originalWidth: number; originalHeight: number }

/**
 * Convert image bytes to JPEG with the system `sips`, longest side at most `maxDimension`, output at most `maxBytes`
 * (quality and size are lowered step by step). The private temporary folder is always removed.
 */
export async function toJpeg(data: Buffer, contentType: string, fileName: string, maxDimension: number, maxBytes: number): Promise<JpegResult> {
  if (!existsSync(SIPS)) throw new InvalidInputError("Image conversion needs /usr/bin/sips, which is present on macOS only.");
  const dir = mkdtempSync(join(tmpdir(), "apple-mcp-mail-view-"));
  try {
    const input = join(dir, `in.${extFor(contentType, fileName)}`);
    writeFileSync(input, data, { mode: 0o600 });
    const dims = async (file: string): Promise<[number, number]> => {
      const out = await runSips(["-g", "pixelWidth", "-g", "pixelHeight", file]);
      const w = /pixelWidth:\s*(\d+)/.exec(out)?.[1];
      const h = /pixelHeight:\s*(\d+)/.exec(out)?.[1];
      if (!w || !h) throw new Error("The image has no readable dimensions.");
      return [Number(w), Number(h)];
    };
    const [ow, oh] = await dims(input);
    const steps: [number, number][] = [[maxDimension, 80], [Math.min(maxDimension, 1200), 60], [Math.min(maxDimension, 800), 50], [Math.min(maxDimension, 512), 40]];
    for (const [side, quality] of steps) {
      const out = join(dir, `out-${side}-${quality}.jpg`);
      const args = ["-s", "format", "jpeg", "-s", "formatOptions", String(quality)];
      if (Math.max(ow, oh) > side) args.push("-Z", String(side));
      await runSips([...args, input, "--out", out]);
      const bytes = readFileSync(out);
      if (bytes.length <= maxBytes) {
        const [w, h] = await dims(out);
        return { data: bytes, width: w, height: h, originalWidth: ow, originalHeight: oh };
      }
    }
    throw new InvalidInputError(`The image is still larger than ${maxBytes} bytes after reducing it to 512 px; raise maxBytes or use mail_export_attachment.`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
