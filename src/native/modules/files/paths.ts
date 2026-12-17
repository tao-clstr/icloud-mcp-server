// Path confinement for the files module. Every path an agent gives is RELATIVE to the configured root;
// it is resolved segment by segment with realpath so that "..", absolute paths and symlinks pointing out of
// the root can never reach a file outside it.
import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { InvalidInputError, NotFoundError, PermissionNeededError } from "../../lib/errors.js";

export const DEFAULT_ROOT_SUFFIX = "Library/Mobile Documents/com~apple~CloudDocs";
export const FDA_FIX = "Grant Full Disk Access to the terminal or app running this server (System Settings > Privacy & Security > Full Disk Access), or allow it under Files & Folders > iCloud Drive, then restart it.";

export function defaultRoot(home = homedir()): string {
  return join(home, DEFAULT_ROOT_SUFFIX);
}

/** Root from config (`apps.files.root`, with `~` expanded) or the default iCloud Drive folder. */
export function configuredRoot(appConfig: Record<string, unknown>, home = homedir()): string {
  const r = typeof appConfig.root === "string" && appConfig.root.trim() !== "" ? appConfig.root.trim() : undefined;
  if (!r) return defaultRoot(home);
  if (r === "~") return home;
  if (r.startsWith("~/")) return join(home, r.slice(2));
  return r;
}

/** `@apps/<bundle>/...` addresses an app container (`<root>/../<bundle>/Documents`); only for the default iCloud Drive root. */
export function appsEnabled(root: string): boolean {
  return basename(root) === "com~apple~CloudDocs";
}

export function isInside(base: string, p: string): boolean {
  return p === base || p.startsWith(base.endsWith(sep) ? base : base + sep);
}

/** Map EPERM/EACCES to a PermissionNeededError carrying the fix; ENOENT to NotFoundError. Other errors pass through. */
export function mapFsError(err: unknown, what = "the path"): never {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (err instanceof InvalidInputError || err instanceof NotFoundError || err instanceof PermissionNeededError) throw err;
  if (code === "EPERM" || code === "EACCES") {
    throw new PermissionNeededError("files", FDA_FIX, `macOS denied access to ${what} (${code}). ${FDA_FIX}`);
  }
  if (code === "ENOENT" || code === "ENOTDIR") throw new NotFoundError(`${what} does not exist`);
  throw err;
}

export interface Resolved {
  /** Real absolute path. For an evicted file this is the path the real file will have once downloaded. */
  abs: string;
  /** Real root of the scope (the confinement boundary). */
  realBase: string;
  /** Path relative to the scope, as given (normalized), prefixed by `@apps/<bundle>` for app containers. */
  display: string;
  /** Absolute path of the `.name.icloud` placeholder when the file is evicted. */
  placeholder?: string;
  /** True when the target does not exist yet (only with allowMissingLast). */
  missing?: boolean;
}

export interface ResolveOptions {
  includeHidden?: boolean;
  allowMissingLast?: boolean;
}

export function splitRel(rel: string, includeHidden: boolean): string[] {
  if (typeof rel !== "string") throw new InvalidInputError("path must be a string");
  if (rel.includes("\0")) throw new InvalidInputError("path contains a NUL byte");
  if (rel.startsWith("/") || rel.startsWith("~")) throw new InvalidInputError("path must be relative to the iCloud Drive root (no leading '/' or '~')");
  const segs = rel.split("/").filter((s) => s !== "" && s !== ".");
  for (const s of segs) {
    if (s === "..") throw new InvalidInputError("'..' is not allowed in paths");
    if (s.startsWith(".") && !includeHidden) throw new InvalidInputError(`hidden entries (starting with '.') are not accessible by default: "${s}"`);
  }
  return segs;
}

function realOf(p: string, what: string): string {
  try { return realpathSync(p); } catch (e) { return mapFsError(e, what); }
}

function exists(p: string): boolean {
  try { lstatSync(p); return true; } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    return mapFsError(e, "a path under the iCloud Drive root");
  }
}

/** Resolve a root-relative path safely. Throws InvalidInputError on escape attempts. */
export function resolveSafe(root: string, rel: string, opts: ResolveOptions = {}): Resolved {
  let segs = splitRel(rel, opts.includeHidden ?? false);
  let baseDir = root;
  let prefix = "";
  if (segs[0] === "@apps") {
    if (!appsEnabled(root)) throw new InvalidInputError("@apps/ is only available with the default iCloud Drive root");
    const bundle = segs[1];
    if (!bundle) throw new InvalidInputError("@apps/<bundle>/... needs a bundle folder name (list '@apps' to see them)");
    if (!/^[A-Za-z0-9~._-]+$/.test(bundle) || bundle.startsWith(".")) throw new InvalidInputError("invalid app bundle folder name");
    baseDir = join(dirname(root), bundle, "Documents");
    prefix = `@apps/${bundle}`;
    segs = segs.slice(2);
  }
  const realBase = realOf(baseDir, prefix ? `the app container ${prefix}` : "the iCloud Drive root");
  let cur = realBase;
  let placeholder: string | undefined;
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]!;
    const last = i === segs.length - 1;
    const cand = join(cur, seg);
    if (!exists(cand)) {
      const ph = join(cur, `.${seg}.icloud`);
      if (last && exists(ph)) { placeholder = ph; cur = cand; break; }
      if (last && opts.allowMissingLast) return { abs: cand, realBase, display: [prefix, ...segs].filter(Boolean).join("/"), missing: true };
      throw new NotFoundError(`"${[prefix, ...segs.slice(0, i + 1)].filter(Boolean).join("/")}" does not exist`);
    }
    const rp = realOf(cand, "a path under the iCloud Drive root");
    if (!isInside(realBase, rp)) throw new InvalidInputError("path resolves outside the iCloud Drive root (symbolic link) and is refused");
    cur = rp;
  }
  return { abs: cur, realBase, display: [prefix, ...segs].filter(Boolean).join("/"), placeholder };
}

/** `.name.icloud` -> `name`, else null. */
export function placeholderName(entry: string): string | null {
  const m = /^\.(.+)\.icloud$/.exec(entry);
  return m ? m[1]! : null;
}

/** Validate a new file or folder name (one path segment). */
export function checkNewName(name: string): void {
  if (name === "" || name === "." || name === "..") throw new InvalidInputError("invalid name");
  if (name.includes("/") || name.includes("\0")) throw new InvalidInputError("a name cannot contain '/' or NUL");
  if (name.startsWith(".")) throw new InvalidInputError("names starting with '.' are refused (hidden / iCloud placeholder names)");
  if (name.endsWith(".icloud")) throw new InvalidInputError("names ending with '.icloud' are refused");
  if (Buffer.byteLength(name) > 255) throw new InvalidInputError("name too long (255 bytes max)");
}
