// Read-only access to an iWork document, whether it is a package (a folder) or a single-file zip.
// Nothing is ever written. The zip reader is minimal: stored and deflated entries, no zip64, no encryption.
import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { InvalidInputError } from "../../lib/errors.js";

export interface IworkPackage {
  kind: "directory" | "zip";
  /** Entry names relative to the package root, with "/" separators (files only). */
  names: string[];
  /** Read one entry fully; throws if it is missing or larger than maxBytes once decompressed. */
  read(name: string, maxBytes: number): Buffer;
  has(name: string): boolean;
  close(): void;
}

interface ZipEntry { name: string; method: number; csize: number; usize: number; offset: number }

type ReadAt = (position: number, length: number) => Buffer;

function fdReader(fd: number): ReadAt {
  return (position, length) => {
    const b = Buffer.alloc(length);
    let got = 0;
    while (got < length) {
      const n = readSync(fd, b, got, length - got, position + got);
      if (n === 0) throw new InvalidInputError("unexpected end of zip file");
      got += n;
    }
    return b;
  };
}

function bufferReader(buf: Buffer): ReadAt {
  return (position, length) => {
    if (position < 0 || position + length > buf.length) throw new InvalidInputError("unexpected end of zip data");
    return buf.subarray(position, position + length);
  };
}

function openZip(path: string): IworkPackage {
  const fd = openSync(path, "r");
  try {
    return zipFrom(fdReader(fd), fstatSync(fd).size, () => { try { closeSync(fd); } catch { /* already closed */ } });
  } catch (e) {
    try { closeSync(fd); } catch { /* ignore */ }
    throw e;
  }
}

function zipFrom(readAt: ReadAt, size: number, close: () => void): IworkPackage {
  {
    const tailLen = Math.min(size, 65557);
    const tail = readAt(size - tailLen, tailLen);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new InvalidInputError("not a zip archive (end of central directory not found)");
    const total = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOffset = tail.readUInt32LE(eocd + 16);
    if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new InvalidInputError("zip64 archives are not supported");
    if (cdSize > 64 * 1024 * 1024) throw new InvalidInputError("zip central directory is too large");
    const cd = readAt(cdOffset, cdSize);
    const entries = new Map<string, ZipEntry>();
    let p = 0;
    for (let n = 0; n < total && p + 46 <= cd.length; n++) {
      if (cd.readUInt32LE(p) !== 0x02014b50) throw new InvalidInputError("corrupt zip central directory");
      const method = cd.readUInt16LE(p + 10);
      const csize = cd.readUInt32LE(p + 20);
      const usize = cd.readUInt32LE(p + 24);
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commentLen = cd.readUInt16LE(p + 32);
      const offset = cd.readUInt32LE(p + 42);
      const name = cd.toString("utf8", p + 46, p + 46 + nameLen);
      if (!name.endsWith("/") && !name.startsWith("__MACOSX/")) entries.set(name, { name, method, csize, usize, offset });
      p += 46 + nameLen + extraLen + commentLen;
    }
    return {
      kind: "zip",
      names: [...entries.keys()],
      has: (name) => entries.has(name),
      read(name, maxBytes) {
        const e = entries.get(name);
        if (!e) throw new InvalidInputError(`entry not found: ${name}`);
        if (e.usize > maxBytes) throw new InvalidInputError(`entry ${name} is ${e.usize} bytes, above the ${maxBytes} byte limit`);
        const lh = readAt(e.offset, 30);
        if (lh.readUInt32LE(0) !== 0x04034b50) throw new InvalidInputError("corrupt zip local header");
        const dataStart = e.offset + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
        const raw = readAt(dataStart, e.csize);
        if (e.method === 0) return raw;
        if (e.method === 8) return inflateRawSync(raw, { maxOutputLength: maxBytes });
        throw new InvalidInputError(`unsupported zip compression method ${e.method}`);
      },
      close,
    };
  }
}

/** Directories listed in a package. Data/ (media, can be huge) is deliberately not walked. */
const WALKED = new Set(["Index", "Metadata", "QuickLook"]);

function openDirectory(root: string): IworkPackage {
  const names: string[] = [];
  for (const e of readdirSync(root, { withFileTypes: true })) {
    if (e.isFile()) names.push(e.name);
    else if (e.isDirectory() && WALKED.has(e.name)) {
      const walk = (rel: string, depth: number): void => {
        if (depth > 4 || names.length > 20000) return;
        for (const c of readdirSync(join(root, rel), { withFileTypes: true })) {
          if (c.isFile()) names.push(`${rel}/${c.name}`);
          else if (c.isDirectory()) walk(`${rel}/${c.name}`, depth + 1);
        }
      };
      walk(e.name, 0);
    }
  }
  const set = new Set(names);
  return {
    kind: "directory",
    names,
    has: (name) => set.has(name),
    read(name, maxBytes) {
      // Only names that came from the listing are readable: no path traversal possible.
      if (!set.has(name)) throw new InvalidInputError(`entry not found: ${name}`);
      const full = join(root, name);
      if (statSync(full).size > maxBytes) throw new InvalidInputError(`entry ${name} is larger than the ${maxBytes} byte limit`);
      return readFileSync(full);
    },
    close: () => {},
  };
}

/** Open a .pages / .numbers / .key document (package folder or zip file). */
export function openIworkPackage(path: string): IworkPackage {
  const st = statSync(path);
  let pkg = st.isDirectory() ? openDirectory(path) : openZip(path);
  if (!pkg.names.some((n) => n.startsWith("Index/") && n.endsWith(".iwa")) && pkg.has("Index.zip")) pkg = withNestedIndex(pkg);
  const hasIndex = pkg.names.some((n) => n.startsWith("Index/") && n.endsWith(".iwa"));
  if (!hasIndex) {
    pkg.close();
    if (pkg.names.some((n) => /^index\.(xml|apxl)(\.gz)?$/.test(n))) {
      throw new InvalidInputError("This is an iWork '09 (XML) document, not the .iwa format: not supported. Open it in the app and re-save, or use iwork_export.");
    }
    throw new InvalidInputError("No Index/*.iwa found: not a recent iWork document, or the file is damaged or still downloading from iCloud.");
  }
  return pkg;
}

/** Some documents keep their archives in a nested Index.zip: expose its entries as Index/<name> next to the outer ones. */
function withNestedIndex(outer: IworkPackage): IworkPackage {
  const buf = outer.read("Index.zip", 1024 * 1024 * 1024);
  const inner = zipFrom(bufferReader(buf), buf.length, () => {});
  const map = new Map<string, string>(); // exposed name -> inner name
  for (const n of inner.names) map.set(n.startsWith("Index/") ? n : `Index/${n}`, n);
  const names = [...outer.names.filter((n) => n !== "Index.zip"), ...map.keys()];
  return {
    kind: outer.kind,
    names,
    has: (n) => map.has(n) || (n !== "Index.zip" && outer.has(n)),
    read: (n, max) => (map.has(n) ? inner.read(map.get(n)!, max) : outer.read(n, max)),
    close: () => outer.close(),
  };
}
