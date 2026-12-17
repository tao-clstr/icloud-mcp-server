// Contact photos. contacts_get_photo: the Swift helper writes a recompressed JPEG into a private temporary folder, this code
// reads it into memory and ALWAYS deletes the folder (nothing is written to the repository). contacts_set_photo: validates a
// user-given image file, the helper re-encodes it and saves it on the contact. The source file is never modified or removed.
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import { InvalidInputError } from "../../lib/errors.js";
import { jpegSize } from "../photos/view.js";

export const PHOTO_DEFAULT_DIMENSION = 512;
export const PHOTO_MAX_DIMENSION = 1024;
export const PHOTO_MAX_BYTES = 2 * 1024 * 1024;
export const SET_PHOTO_MAX_BYTES = 25 * 1024 * 1024;
export const IMAGE_EXTENSIONS = [".jpg", ".jpeg", ".png", ".heic", ".heif", ".tif", ".tiff", ".gif", ".bmp", ".webp"] as const;

export type HelperCall = <T>(cmd: string, payload?: unknown) => Promise<T>;

export interface PhotoOptions { maxDimension?: number; quality?: number; full?: boolean }
export interface ContactPhoto {
  id: string;
  mimeType: "image/jpeg";
  bytes: number;
  width: number;
  height: number;
  source: "thumbnail" | "full";
  /** Base64 JPEG. Never put this in structured output. */
  data: string;
}

interface HelperPhoto { id: string; ok: boolean; path?: string; bytes?: number; source?: "thumbnail" | "full" }

export async function fetchContactPhoto(call: HelperCall, id: string, opts: PhotoOptions = {}): Promise<ContactPhoto> {
  const maxDimension = Math.round(Math.min(PHOTO_MAX_DIMENSION, Math.max(16, opts.maxDimension ?? PHOTO_DEFAULT_DIMENSION)));
  const quality = Math.min(1, Math.max(0.1, opts.quality ?? 0.85));
  const dir = mkdtempSync(join(tmpdir(), "icloud-mcp-contact-"));
  try {
    chmodSync(dir, 0o700);
    const res = await call<HelperPhoto>("photo", { id, maxDimension, quality, dir, full: opts.full ?? false });
    if (!res?.path) throw new Error("The helper returned no photo file.");
    const abs = resolve(res.path);
    const rel = relative(dir, abs);
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) throw new Error("The helper wrote outside the temporary folder; photo refused.");
    if (statSync(abs).size > PHOTO_MAX_BYTES) throw new InvalidInputError(`The photo is larger than ${PHOTO_MAX_BYTES} bytes; lower maxDimension.`);
    const buf = readFileSync(abs);
    const size = jpegSize(buf);
    if (!size) throw new Error("The helper did not produce a valid JPEG.");
    return { id, mimeType: "image/jpeg", bytes: buf.length, width: size.width, height: size.height, source: res.source ?? "thumbnail", data: buf.toString("base64") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function setContactPhoto(call: HelperCall, id: string, path: string): Promise<{ id: string; ok: boolean }> {
  if (typeof path !== "string" || !isAbsolute(path)) throw new InvalidInputError("path must be an absolute path to an image file.");
  const ext = extname(path).toLowerCase();
  if (!(IMAGE_EXTENSIONS as readonly string[]).includes(ext)) {
    throw new InvalidInputError(`Unsupported file extension "${ext}". Allowed: ${IMAGE_EXTENSIONS.join(", ")}.`);
  }
  let st;
  try { st = statSync(path); } catch { throw new InvalidInputError("The image file does not exist or cannot be read."); }
  if (!st.isFile()) throw new InvalidInputError("path must be a regular file.");
  if (st.size === 0 || st.size > SET_PHOTO_MAX_BYTES) throw new InvalidInputError(`The image file must be between 1 byte and ${SET_PHOTO_MAX_BYTES} bytes.`);
  return call<{ id: string; ok: boolean }>("setPhoto", { id, path });
}
