// Locating and reading Mail's `.emlx` files (read-only).
// Layout (macOS 13+, `V*` folder): <root>/<ACCOUNT-UUID>/<Box>.mbox[/<Sub>.mbox]/<STORE-UUID>/Data/<d>/<d>/Messages/<ROWID>.emlx
// where <d>/<d> are the digits of floor(ROWID / 1000) from least to most significant (none when ROWID < 1000).
// A message whose body was not fully downloaded is stored as `<ROWID>.partial.emlx`.
import { closeSync, openSync, readSync, readdirSync, statSync, fstatSync } from "node:fs";
import { join, resolve, sep } from "node:path";

/** Reads at most this many bytes of a message; the rest (huge attachments) is ignored. */
export const MAX_EMLX_BYTES = 25 * 1024 * 1024;

export interface EmlxFile { path: string; partial: boolean }

export function shardDirs(rowid: number): string {
  const k = Math.floor(rowid / 1000);
  return k === 0 ? "" : `${String(k).split("").reverse().join("/")}/`;
}

function isSafeSegment(s: string): boolean {
  return s.length > 0 && s !== "." && s !== ".." && !s.includes("/") && !s.includes("\\") && !s.includes("\0");
}

function fileExists(p: string): boolean {
  try { return statSync(p).isFile(); } catch { return false; }
}

export class EmlxLocator {
  private storeCache = new Map<string, string | null>();
  constructor(private readonly root: string) {}

  private mailboxDir(accountKey: string, segments: string[]): string | null {
    if (!isSafeSegment(accountKey) || segments.length === 0 || !segments.every(isSafeSegment)) return null;
    const dir = resolve(this.root, accountKey, ...segments.map((s) => `${s}.mbox`));
    return dir.startsWith(resolve(this.root) + sep) ? dir : null;
  }

  private storeDir(mbox: string): string | null {
    const hit = this.storeCache.get(mbox);
    if (hit !== undefined) return hit;
    let store: string | null = null;
    try {
      const name = readdirSync(mbox).find((n) => /^[0-9A-Fa-f]{8}-[0-9A-Fa-f-]{27}$/.test(n));
      if (name) store = join(mbox, name);
    } catch {
      store = null;
    }
    this.storeCache.set(mbox, store);
    return store;
  }

  /** Find the .emlx / .partial.emlx of a message. Returns null when no copy is on disk. */
  find(accountKey: string, segments: string[], rowid: number): EmlxFile | null {
    const mbox = this.mailboxDir(accountKey, segments);
    if (!mbox) return null;
    const store = this.storeDir(mbox);
    const bases = [store ? join(store, "Data", shardDirs(rowid), "Messages") : null, join(mbox, "Messages")].filter((x): x is string => x !== null);
    for (const dir of bases) {
      const full = join(dir, `${rowid}.emlx`);
      if (fileExists(full)) return { path: full, partial: false };
      const part = join(dir, `${rowid}.partial.emlx`);
      if (fileExists(part)) return { path: part, partial: true };
    }
    return store ? this.scan(store, rowid, 0) : null;
  }

  /** Fallback when the sharding rule does not hold: bounded walk of the store. */
  private scan(dir: string, rowid: number, depth: number): EmlxFile | null {
    if (depth > 8) return null;
    let entries: import("node:fs").Dirent[];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return null; }
    for (const e of entries) {
      if (e.isFile()) {
        if (e.name === `${rowid}.emlx`) return { path: join(dir, e.name), partial: false };
        if (e.name === `${rowid}.partial.emlx`) return { path: join(dir, e.name), partial: true };
      }
    }
    for (const e of entries) {
      if (e.isDirectory() && !e.name.endsWith(".mbox")) {
        const r = this.scan(join(dir, e.name), rowid, depth + 1);
        if (r) return r;
      }
    }
    return null;
  }
}

/** Read up to `max` bytes of a file. */
export function readCapped(path: string, max = MAX_EMLX_BYTES): { data: Buffer; capped: boolean } {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(size, max);
    const data = Buffer.alloc(len);
    let off = 0;
    while (off < len) {
      const n = readSync(fd, data, off, len - off, off);
      if (n <= 0) break;
      off += n;
    }
    return { data: off === len ? data : data.subarray(0, off), capped: size > max };
  } finally {
    closeSync(fd);
  }
}

/**
 * An .emlx file is: a decimal byte count, a newline, that many bytes of RFC 822 message, then an XML plist
 * (flags, dates) that is ignored. Tolerates a wrong or missing count.
 */
export function extractEmlxMessage(buf: Buffer): Buffer {
  const nl = buf.indexOf(0x0a);
  if (nl > 0 && nl <= 12) {
    const head = buf.subarray(0, nl).toString("latin1").trim();
    if (/^\d+$/.test(head)) {
      const n = parseInt(head, 10);
      const start = nl + 1;
      if (n > 0 && start + n <= buf.length) return buf.subarray(start, start + n);
      return stripPlist(buf.subarray(start));
    }
  }
  return stripPlist(buf);
}

function stripPlist(buf: Buffer): Buffer {
  const i = buf.lastIndexOf("<?xml version");
  return i > 0 && buf.length - i < 64 * 1024 ? buf.subarray(0, i) : buf;
}
