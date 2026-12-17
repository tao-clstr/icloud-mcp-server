// Attachment export and image viewing for Messages. Reads files under the Messages attachments folder only, writes only
// into a dedicated export folder (0700). Image conversion/resizing uses macOS `sips` (no extra dependency).
import { execFile } from "node:child_process";
import { chmodSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, extname, join, resolve, sep } from "node:path";
import { InvalidInputError, NotFoundError } from "../../lib/errors.js";
import type { AttachmentInfo } from "./backend.js";

export const SIPS = "/usr/bin/sips";
export const DEFAULT_MAX_BYTES = 50 * 1024 * 1024;
/** Longest side of images returned to the model. */
export const VIEW_MAX_DIMENSION = 1568;

/** Root folder attachments must live in. `APPLE_MCP_MESSAGES_ATTACHMENTS_DIR` overrides it (tests only). */
export function attachmentsRoot(): string {
  const o = process.env.APPLE_MCP_MESSAGES_ATTACHMENTS_DIR;
  return o && o.trim() ? resolve(o) : join(homedir(), "Library", "Messages", "Attachments");
}

export function sipsAvailable(): boolean { return existsSync(SIPS); }

/**
 * Validate that an attachment's file is a regular file inside the attachments root (symlinks resolved, so a link
 * pointing outside is refused) and return its real path.
 */
export function safeAttachmentPath(info: AttachmentInfo): string {
  if (!info.path) throw new NotFoundError("This attachment has no file path (it may not have been downloaded).");
  let root: string, real: string;
  try { root = realpathSync(attachmentsRoot()); } catch { throw new NotFoundError("The Messages attachments folder does not exist."); }
  try { real = realpathSync(info.path); } catch { throw new NotFoundError("The attachment file is not on this Mac (it may have been evicted by iCloud or deleted)."); }
  if (real !== root && !real.startsWith(root + sep)) throw new InvalidInputError("Refused: the attachment path is outside the Messages attachments folder.");
  if (!statSync(real).isFile()) throw new InvalidInputError("The attachment path is not a regular file.");
  return real;
}

export function resolveExportDir(configured?: string): string {
  const raw = configured && configured.trim() ? configured.trim() : join(tmpdir(), "apple-mcp-messages-export");
  return resolve(raw === "~" ? homedir() : raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw);
}

function ensureDir(dir: string): void {
  if (!existsSync(dir)) { mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700); }
  else if (!statSync(dir).isDirectory()) throw new InvalidInputError("The export folder path is not a directory.");
}

/** A plain file name: no directories, no dot-dot, no control characters. */
export function plainName(name: string): string {
  const n = name.trim();
  if (!n || n === "." || n === ".." || /[\\/\0-\x1f]/.test(n) || n.includes("..")) throw new InvalidInputError("fileName must be a plain file name without directories.");
  if (n.length > 120) throw new InvalidInputError("fileName is too long (120 characters max).");
  return n;
}

function sanitize(name: string): string {
  return basename(name).replace(/[^\p{L}\p{N}._ -]/gu, "_").replace(/^\.+/, "_").slice(0, 100) || "attachment";
}

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((res, rej) => {
    execFile(cmd, args, { timeout: 30_000, maxBuffer: 1 << 20 }, (err, stdout) => (err ? rej(new Error(`sips failed: ${err.message.split("\n")[0]}`)) : res(stdout)));
  });
}

async function dims(file: string): Promise<{ width: number; height: number } | null> {
  try {
    const out = await run(SIPS, ["-g", "pixelWidth", "-g", "pixelHeight", file]);
    const w = /pixelWidth:\s*(\d+)/.exec(out)?.[1], h = /pixelHeight:\s*(\d+)/.exec(out)?.[1];
    return w && h ? { width: Number(w), height: Number(h) } : null;
  } catch { return null; }
}

const isImage = (i: AttachmentInfo, file: string): boolean =>
  (i.mimeType ?? "").startsWith("image/") || /^public\.(jpeg|png|heic|heif|tiff|gif)$/.test(i.uti ?? "") || /\.(jpe?g|png|heic|heif|tiff?|gif|webp)$/i.test(file);

export interface ExportResult { path: string; fileName: string; bytes: number; mimeType: string | null; converted: boolean; width?: number; height?: number }

export async function exportAttachment(info: AttachmentInfo, o: { exportDir?: string; fileName?: string; format: "original" | "jpeg"; maxDimension?: number; maxBytes: number }): Promise<ExportResult> {
  const src = safeAttachmentPath(info);
  const size = statSync(src).size;
  if (size > o.maxBytes) throw new InvalidInputError(`The attachment is ${size} bytes, above maxBytes (${o.maxBytes}).`);
  const dir = resolveExportDir(o.exportDir);
  ensureDir(dir);
  const wantJpeg = o.format === "jpeg" || o.maxDimension !== undefined;
  if (wantJpeg && !isImage(info, src)) throw new InvalidInputError("format=jpeg / maxDimension only apply to image attachments.");
  const stem = o.fileName ? plainName(o.fileName) : `${info.id}-${sanitize(info.fileName ?? basename(src))}`;
  const ext = wantJpeg ? ".jpg" : extname(stem) ? "" : extname(src);
  const base = wantJpeg ? stem.replace(/\.[A-Za-z0-9]{1,5}$/, "") : stem;
  const pick = (n: number): string => {
    const suffix = n === 0 ? "" : `-${n}`;
    const full = ext ? `${base}${suffix}${ext}` : base.replace(/(\.[^.]*)?$/, `${suffix}$1`);
    return join(dir, full);
  };
  let dest = pick(0);
  for (let n = 1; existsSync(dest) && n < 1000; n++) dest = pick(n); // never overwrite
  if (!dest.startsWith(dir + sep)) throw new InvalidInputError("Refused: destination outside the export folder.");
  if (wantJpeg) {
    if (!sipsAvailable()) throw new InvalidInputError("JPEG conversion needs macOS `sips`, which is not available here. Use format=original.");
    const args = ["-s", "format", "jpeg", "-s", "formatOptions", "85"];
    const sd = await dims(src);
    if (o.maxDimension && (!sd || Math.max(sd.width, sd.height) > o.maxDimension)) args.push("-Z", String(o.maxDimension)); // sips -Z also enlarges, so only shrink
    await run(SIPS, [...args, src, "--out", dest]);
  } else {
    copyFileSync(src, dest, constants.COPYFILE_EXCL);
  }
  chmodSync(dest, 0o600);
  const d = wantJpeg || isImage(info, src) ? await dims(dest) : null;
  return { path: dest, fileName: basename(dest), bytes: statSync(dest).size, mimeType: wantJpeg ? "image/jpeg" : info.mimeType, converted: wantJpeg, ...(d ?? {}) };
}

export interface ViewResult { base64: string; mimeType: "image/jpeg"; bytes: number; width?: number; height?: number; attempts: number }

/** Re-encode an image as a JPEG of at most `maxDimension` px and `maxBytes` bytes (lowering quality/size if needed). Temp files are removed. */
export async function viewAttachment(info: AttachmentInfo, o: { maxBytes: number; maxDimension?: number }): Promise<ViewResult> {
  const src = safeAttachmentPath(info);
  if (!isImage(info, src)) throw new InvalidInputError(`Not an image (${info.mimeType ?? "unknown type"}). Use messages_export_attachment to copy other files.`);
  if (statSync(src).size > 200 * 1024 * 1024) throw new InvalidInputError("The image is too large to process (over 200 MiB).");
  if (!sipsAvailable()) throw new InvalidInputError("Viewing images needs macOS `sips`, which is not available here.");
  const tmp = mkdtempSync(join(tmpdir(), "apple-mcp-msgview-"));
  chmodSync(tmp, 0o700);
  try {
    const out = join(tmp, "view.jpg");
    const start = Math.min(o.maxDimension ?? VIEW_MAX_DIMENSION, VIEW_MAX_DIMENSION);
    const steps: [number, number][] = [[start, 80], [start, 60], [Math.min(start, 1024), 55], [Math.min(start, 768), 45], [Math.min(start, 512), 40]];
    let attempts = 0;
    const sd = await dims(src);
    const longest = sd ? Math.max(sd.width, sd.height) : Infinity;
    for (const [dim, q] of steps) {
      attempts++;
      await run(SIPS, ["-s", "format", "jpeg", "-s", "formatOptions", String(q), ...(longest > dim ? ["-Z", String(dim)] : []), src, "--out", out]); // never enlarge
      const bytes = statSync(out).size;
      if (bytes <= o.maxBytes) {
        const d = await dims(out);
        return { base64: readFileSync(out).toString("base64"), mimeType: "image/jpeg", bytes, ...(d ?? {}), attempts };
      }
    }
    throw new InvalidInputError(`The image could not be reduced under maxBytes (${o.maxBytes}). Raise maxBytes or export it with messages_export_attachment.`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
