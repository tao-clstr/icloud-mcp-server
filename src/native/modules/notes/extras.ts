// Read-only extras for Notes: sharing info (CKShare archive), attachment files (copy / JPEG view), inline attachments
// (hashtags, mentions, calculation results). No write to Notes; files are only ever copied into a dedicated folder.
import { execFile } from "node:child_process";
import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { InvalidInputError, NotFoundError } from "../../lib/errors.js";
import { parseBplist, unarchiveKeyed, PlistError, type PlistValue } from "./bplist.js";
import type { ShareParticipant, SharingInfo } from "./backend.js";
import type { DecodedNote } from "./protobuf.js";

// ---- sharing ---------------------------------------------------------------------------------------------------------

type Obj = { [k: string]: PlistValue };
const isObj = (v: PlistValue | undefined): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Date) && !(v instanceof Uint8Array);
const asStr = (v: PlistValue | undefined): string | null => (typeof v === "string" && v !== "" && v !== "$null" ? v : null);

const PERMISSION: Record<number, ShareParticipant["permission"]> = { 1: "none", 2: "read_only", 3: "read_write" };
const ACCEPTANCE: Record<number, ShareParticipant["acceptance"]> = { 1: "pending", 2: "accepted", 3: "removed" };
const ROLE: Record<number, ShareParticipant["role"]> = { 1: "owner", 2: "private_user", 3: "public_user" };

function participantOf(p: Obj): ShareParticipant {
  const id = isObj(p.UserIdentity) ? p.UserIdentity : {};
  const nc = isObj(id.NameComponents) && isObj(id.NameComponents["NS.nameComponentsPrivate"]) ? (id.NameComponents["NS.nameComponentsPrivate"] as Obj) : {};
  const name = ["NS.givenName", "NS.middleName", "NS.familyName"].map((k) => asStr(nc[k])).filter((x): x is string => x !== null).join(" ") || asStr(nc["NS.nickname"]);
  const lookup = isObj(id.LookupInfo) ? id.LookupInfo : {};
  const num = (v: PlistValue | undefined): number => (typeof v === "number" ? v : -1);
  return {
    name,
    email: asStr(lookup.EmailAddress),
    phone: asStr(lookup.PhoneNumber),
    permission: PERMISSION[num(p.Permission)] ?? "unknown",
    acceptance: ACCEPTANCE[num(p.AcceptanceStatus)] ?? "unknown",
    role: ROLE[num(p.Type)] ?? "unknown",
    isCurrentUser: p.IsCurrentUser === true,
  };
}

/** Decode ZSERVERSHAREDATA (an NSKeyedArchiver bplist of a CKShare). Throws PlistError when the format is not the expected one. */
export function parseShare(blob: Uint8Array): SharingInfo {
  const root = unarchiveKeyed(parseBplist(blob));
  if (!isObj(root)) throw new PlistError("unexpected share archive");
  const list = [root.Participants, root.LastFetchedParticipants].find((x) => Array.isArray(x) && x.length > 0) as PlistValue[] | undefined;
  const participants = (list ?? []).filter(isObj).map(participantOf);
  const owner = participants.find((p) => p.role === "owner") ?? null;
  const pub = typeof root.PublicPermission === "number" ? root.PublicPermission : -1;
  return {
    participants,
    owner,
    ownedByMe: owner ? owner.isCurrentUser : null,
    publicPermission: PERMISSION[pub] ?? "unknown",
    hasShareUrl: asStr(root.URL) !== null,
  };
}

// ---- attachment files ------------------------------------------------------------------------------------------------

export const SIPS = "/usr/bin/sips";
export const VIEW_MAX_DIMENSION = 1568;

/** A single path component taken from the database: refuse anything that could climb out of the Media folder. */
function component(s: string | null | undefined): string | null {
  if (!s || s === "." || s === ".." || /[\\/\0]/.test(s)) return null;
  return s;
}

/**
 * Locate the stored file of an attachment: `<container>/Accounts/<account>/Media/<media id>/<generation>/<file name>`
 * (or `<container>/Media/...` for the local account). Returns the real path, only if it stays inside the container.
 */
export function locateMediaFile(dbPath: string, media: { id: string | null; generation: string | null; fileName: string | null }): string | null {
  const mid = component(media.id);
  if (!mid) return null;
  let container: string;
  try { container = realpathSync(dirname(dbPath)); } catch { return null; }
  const bases: string[] = [join(container, "Media", mid)];
  const accounts = join(container, "Accounts");
  try {
    for (const a of readdirSync(accounts)) bases.push(join(accounts, a, "Media", mid));
  } catch { /* no Accounts folder */ }
  for (const base of bases) {
    if (!existsSync(base)) continue;
    const gen = component(media.generation);
    const dirs = gen && existsSync(join(base, gen)) ? [join(base, gen)] : [base, ...safeDirs(base)];
    for (const dir of dirs) {
      const name = component(media.fileName);
      const file = name && existsSync(join(dir, name)) ? join(dir, name) : null;
      const cands = file ? [file] : safeFiles(dir).map((f) => join(dir, f));
      for (const c of cands) {
        let real: string;
        try { real = realpathSync(c); } catch { continue; }
        if (!real.startsWith(container + sep)) continue; // symlink pointing out of the Notes container
        if (statSync(real).isFile()) return real;
      }
    }
  }
  return null;
}
function safeDirs(d: string): string[] {
  try { return readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(d, e.name)); } catch { return []; }
}
function safeFiles(d: string): string[] {
  try { return readdirSync(d, { withFileTypes: true }).filter((e) => e.isFile() && !e.name.startsWith(".")).map((e) => e.name); } catch { return []; }
}

export function resolveExportDir(configured?: string): { dir: string; isDefault: boolean } {
  const raw = configured && configured.trim() ? configured.trim() : "";
  if (!raw) return { dir: join(tmpdir(), "icloud-mcp-notes-export"), isDefault: true };
  return { dir: resolve(raw === "~" ? homedir() : raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw), isDefault: false };
}

function ensureDir(dir: string, isDefault: boolean): void {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    return;
  }
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new InvalidInputError("The export folder is not a plain directory.");
  if (isDefault) {
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new InvalidInputError("The default export folder belongs to another user; set apps.notes.exportDir.");
    chmodSync(dir, 0o700);
  }
}

/** A file name safe to create inside the export folder: no directories, no control characters, no leading dot. */
export function plainFileName(name: string): string {
  const n = name.trim();
  if (!n || n === "." || n === ".." || /[\\/\0-\x1f]/.test(n) || n.includes("..")) throw new InvalidInputError("fileName must be a plain file name without directories.");
  if (n.length > 120) throw new InvalidInputError("fileName is too long (120 characters max).");
  return n;
}
function sanitize(name: string): string {
  return basename(name).replace(/[^\p{L}\p{N}._ -]/gu, "_").replace(/^\.+/, "_").slice(0, 100) || "attachment";
}

const MIME: Record<string, string> = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif", ".heic": "image/heic", ".tiff": "image/tiff", ".tif": "image/tiff",
  ".pdf": "application/pdf", ".mov": "video/quicktime", ".mp4": "video/mp4", ".m4a": "audio/mp4", ".txt": "text/plain",
};
export const mimeFor = (file: string): string | null => MIME[extname(file).toLowerCase()] ?? null;
export const isImageFile = (file: string, uti: string | null): boolean => /^public\.(jpeg|png|heic|heif|tiff|gif)$/.test(uti ?? "") || /\.(jpe?g|png|heic|heif|tiff?|gif)$/i.test(file);

export interface ExportedFile { path: string; fileName: string; bytes: number; mimeType: string | null; exportDir: string }

/** Copy `src` (already validated) into the export folder under a plain, non-colliding name. Never overwrites. */
export function copyToExportDir(src: string, o: { exportDir?: string; fileName?: string; defaultName: string; maxBytes: number }): ExportedFile {
  const size = statSync(src).size;
  if (size > o.maxBytes) throw new InvalidInputError(`The attachment is ${size} bytes, above maxBytes (${o.maxBytes}).`);
  const { dir, isDefault } = resolveExportDir(o.exportDir);
  ensureDir(dir, isDefault);
  const stem = o.fileName ? plainFileName(o.fileName) : sanitize(o.defaultName);
  const ext = extname(stem) ? "" : extname(src);
  const withExt = `${stem}${ext}`;
  const pick = (n: number): string => (n === 0 ? join(dir, withExt) : join(dir, withExt.replace(/(\.[^./]*)?$/, `-${n}$1`)));
  let dest = pick(0);
  for (let n = 1; existsSync(dest) && n < 1000; n++) dest = pick(n);
  if (!dest.startsWith(dir + sep)) throw new InvalidInputError("Refused: destination outside the export folder.");
  copyFileSync(src, dest, constants.COPYFILE_EXCL);
  chmodSync(dest, 0o600);
  return { path: dest, fileName: basename(dest), bytes: statSync(dest).size, mimeType: mimeFor(dest), exportDir: dir };
}

function run(cmd: string, args: string[]): Promise<string> {
  return new Promise((res, rej) => {
    execFile(cmd, args, { timeout: 30_000, maxBuffer: 1 << 20 }, (err, stdout) => (err ? rej(new Error(`sips failed: ${err.message.split("\n")[0]}`)) : res(stdout)));
  });
}

async function dims(file: string): Promise<{ width: number; height: number } | null> {
  try {
    const out = await run(SIPS, ["-g", "pixelWidth", "-g", "pixelHeight", file]);
    const w = /pixelWidth:\s*(\d+)/.exec(out)?.[1];
    const h = /pixelHeight:\s*(\d+)/.exec(out)?.[1];
    return w && h ? { width: Number(w), height: Number(h) } : null;
  } catch { return null; }
}

export interface ViewedFile { base64: string; mimeType: "image/jpeg"; bytes: number; width: number | null; height: number | null; attempts: number }

/** Re-encode an image as JPEG, longest side <= maxDimension (never enlarged) and <= maxBytes (quality/size lowered in steps). Temp files are always removed. */
export async function viewImageFile(src: string, o: { maxBytes: number; maxDimension: number }): Promise<ViewedFile> {
  if (!existsSync(SIPS)) throw new InvalidInputError("Viewing images needs macOS `sips`, which is not available here.");
  if (statSync(src).size > 200 * 1024 * 1024) throw new InvalidInputError("The image is too large to process (over 200 MiB).");
  const tmp = mkdtempSync(join(tmpdir(), "icloud-mcp-notes-view-"));
  try {
    chmodSync(tmp, 0o700);
    const out = join(tmp, "view.jpg");
    const start = Math.min(o.maxDimension, VIEW_MAX_DIMENSION);
    const steps: [number, number][] = [[start, 80], [start, 60], [Math.min(start, 1024), 55], [Math.min(start, 768), 45], [Math.min(start, 512), 40]];
    const sd = await dims(src);
    const longest = sd ? Math.max(sd.width, sd.height) : Infinity;
    let attempts = 0;
    for (const [dim, q] of steps) {
      attempts++;
      await run(SIPS, ["-s", "format", "jpeg", "-s", "formatOptions", String(q), ...(longest > dim ? ["-Z", String(dim)] : []), src, "--out", out]);
      const bytes = statSync(out).size;
      if (bytes <= o.maxBytes) {
        const d = await dims(out);
        return { base64: readFileSync(out).toString("base64"), mimeType: "image/jpeg", bytes, width: d?.width ?? null, height: d?.height ?? null, attempts };
      }
    }
    throw new InvalidInputError(`The image could not be reduced under maxBytes (${o.maxBytes}). Raise maxBytes or export it with notes_export_attachment.`);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export function notFoundFile(): NotFoundError {
  return new NotFoundError("The attachment file is not on this Mac (not downloaded from iCloud yet, or Notes only keeps a preview of it).");
}

// ---- inline attachments (hashtags, mentions, calculation results) -----------------------------------------------------

export const INLINE_PREFIX = "com.apple.notes.inlinetextattachment.";

/** Replace the object-replacement placeholders of inline attachments (hashtag, mention, ...) by their text, keeping run lengths consistent. */
export function substituteInline(note: DecodedNote, alt: ReadonlyMap<string, string>): DecodedNote {
  if (alt.size === 0) return note;
  const text = note.text;
  let offset = 0;
  let out = "";
  const runs = note.runs.map((r) => ({ ...r }));
  for (const run of runs) {
    const piece = text.slice(offset, offset + run.length);
    offset += run.length;
    const replacement = run.attachmentId !== undefined && run.attachmentType?.startsWith(INLINE_PREFIX) ? alt.get(run.attachmentId) : undefined;
    if (replacement !== undefined && piece === "\uFFFC") {
      out += replacement;
      run.length = replacement.length;
      delete run.attachmentId;
      delete run.attachmentType;
    } else {
      out += piece;
    }
  }
  if (offset < text.length) out += text.slice(offset);
  return { text: out, runs };
}
