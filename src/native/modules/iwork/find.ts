// Spotlight search for iWork documents (mdfind). Read-only; never launches an app.
import { execFile } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join, resolve } from "node:path";
import { InvalidInputError } from "../../lib/errors.js";

export type IworkApp = "pages" | "numbers" | "keynote";

export const APPS: Record<IworkApp, { appName: string; ext: string; types: string[] }> = {
  pages: { appName: "Pages", ext: ".pages", types: ["com.apple.iwork.pages.sffpages", "com.apple.iwork.pages.pages"] },
  numbers: { appName: "Numbers", ext: ".numbers", types: ["com.apple.iwork.numbers.sffnumbers", "com.apple.iwork.numbers.numbers"] },
  keynote: { appName: "Keynote", ext: ".key", types: ["com.apple.iwork.keynote.sffkey", "com.apple.iwork.keynote.key"] },
};

/** `mdfind`, or the executable named by APPLE_MCP_MDFIND (tests point it at a fake). */
export function mdfindPath(): string {
  return process.env.APPLE_MCP_MDFIND || "/usr/bin/mdfind";
}

export function expandHome(p: string): string {
  return p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
}

export function appForPath(path: string): IworkApp {
  const ext = extname(path).toLowerCase();
  for (const [id, a] of Object.entries(APPS)) if (a.ext === ext) return id as IworkApp;
  throw new InvalidInputError("path must end with .pages, .numbers or .key");
}

export function icloudRoots(): string[] {
  const lib = join(homedir(), "Library", "Mobile Documents");
  return [join(lib, "com~apple~CloudDocs"), join(lib, "com~apple~Pages"), join(lib, "com~apple~Numbers"), join(lib, "com~apple~Keynote")];
}

/** Quote a value for a Spotlight query string (double quotes). */
export function mdQuote(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function buildQuery(apps: IworkApp[], name?: string): string {
  const types = apps.flatMap((a) => APPS[a].types).map((t) => `kMDItemContentType == ${mdQuote(t)}`);
  let q = `(${types.join(" || ")})`;
  if (name && name.trim() !== "") q += ` && kMDItemFSName == ${mdQuote(`*${name.trim()}*`)}cd`;
  return q;
}

function runMdfind(args: string[]): Promise<string[]> {
  return new Promise((res, rej) => {
    const child = execFile(mdfindPath(), args, { timeout: 30000, maxBuffer: 16 * 1024 * 1024, encoding: "utf8" }, (err, stdout, stderr) => {
      if (err) return rej(new Error(`mdfind failed: ${(stderr || err.message).trim()}`));
      res(stdout.split("\n").filter((l) => l !== ""));
    });
    child.stdin?.end();
  });
}

/** Approximate on-disk size: file size, or for a package the sum of its files (bounded walk). */
export function sizeOf(path: string): number {
  const st = statSync(path);
  if (!st.isDirectory()) return st.size;
  let total = 0;
  let seen = 0;
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (++seen > 5000) return;
      const p = join(dir, e.name);
      if (e.isFile()) total += statSync(p).size;
      else if (e.isDirectory()) walk(p);
    }
  };
  walk(path);
  return total;
}

/** A single-file document must be a zip ("PK\x03\x04"). Spotlight types every *.key by extension, so SSH/TLS key files show up as Keynote. */
function looksLikeZip(path: string): boolean {
  let fd = -1;
  try {
    fd = openSync(path, "r");
    const b = Buffer.alloc(4);
    return readSync(fd, b, 0, 4, 0) === 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;
  } catch { return false; } finally { if (fd >= 0) closeSync(fd); }
}

export interface FoundDoc {
  path: string;
  name: string;
  app: IworkApp;
  kind: "package" | "file";
  sizeBytes: number;
  modified: string | null;
  created: string | null;
}

export interface FindQuery {
  apps: IworkApp[];
  name?: string;
  folder?: string;
  scope: "icloud" | "all";
  sort: "modified" | "name" | "size";
  limit: number;
  offset: number;
}

export async function findDocuments(q: FindQuery): Promise<{ ignoredNotIwork: number; total: number; documents: FoundDoc[]; hasMore: boolean; searched: string[]; elapsedMs: number }> {
  const t0 = Date.now();
  let roots: string[];
  if (q.folder) {
    const f = resolve(expandHome(q.folder));
    if (!existsSync(f) || !statSync(f).isDirectory()) throw new InvalidInputError("folder does not exist or is not a directory");
    roots = [f];
  } else if (q.scope === "icloud") {
    roots = icloudRoots().filter((d) => existsSync(d));
  } else roots = [];
  const args = [...roots.flatMap((r) => ["-onlyin", r]), buildQuery(q.apps, q.name)];
  const paths = q.scope === "icloud" && !q.folder && roots.length === 0 ? [] : await runMdfind(args);
  const seen = new Set<string>();
  const docs: FoundDoc[] = [];
  let ignoredNotIwork = 0;
  for (const p of paths) {
    if (seen.has(p) || p.includes("/.Trash/")) continue;
    seen.add(p);
    let app: IworkApp;
    try { app = appForPath(p); } catch { continue; }
    try {
      const st = statSync(p);
      if (!st.isDirectory() && !looksLikeZip(p)) { ignoredNotIwork++; continue; }
      docs.push({
        path: p,
        name: p.slice(p.lastIndexOf("/") + 1),
        app,
        kind: st.isDirectory() ? "package" : "file",
        sizeBytes: sizeOf(p),
        modified: Number.isFinite(st.mtimeMs) ? st.mtime.toISOString() : null,
        created: st.birthtimeMs > 0 ? st.birthtime.toISOString() : null,
      });
    } catch { /* vanished or unreadable: skip */ }
  }
  docs.sort((a, b) => q.sort === "name" ? a.name.localeCompare(b.name) : q.sort === "size" ? b.sizeBytes - a.sizeBytes : (b.modified ?? "").localeCompare(a.modified ?? ""));
  const page = docs.slice(q.offset, q.offset + q.limit);
  return { ignoredNotIwork, total: docs.length, documents: page, hasMore: q.offset + q.limit < docs.length, searched: roots.length ? roots : ["(whole Spotlight index)"], elapsedMs: Date.now() - t0 };
}
