// Minimal binary property list (bplist00) reader plus an NSKeyedArchiver resolver. Read-only, no dependency.
// Used to read the CKShare archive stored in ZICCLOUDSYNCINGOBJECT.ZSERVERSHAREDATA (sharing participants / permissions).

export type PlistValue = null | boolean | number | bigint | string | Date | Uint8Array | PlistValue[] | { [k: string]: PlistValue } | PlistUid;
export class PlistUid { constructor(readonly value: number) {} }

export class PlistError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlistError";
  }
}

const MAX_OBJECTS = 200_000;

/** Parse a bplist00 buffer. Throws PlistError on anything unexpected. */
export function parseBplist(buf: Uint8Array): PlistValue {
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (b.length < 40 || b.subarray(0, 8).toString("latin1") !== "bplist00") throw new PlistError("not a bplist00 file");
  const t = b.length - 32;
  const offSize = b[t + 6]!;
  const refSize = b[t + 7]!;
  const count = Number(b.readBigUInt64BE(t + 8));
  const top = Number(b.readBigUInt64BE(t + 16));
  const tableAt = Number(b.readBigUInt64BE(t + 24));
  if (count > MAX_OBJECTS || offSize < 1 || offSize > 8 || refSize < 1 || refSize > 8 || tableAt + count * offSize > t) throw new PlistError("corrupt bplist trailer");
  const uint = (at: number, n: number): number => {
    if (at + n > b.length) throw new PlistError("out of range");
    let v = 0;
    for (let i = 0; i < n; i++) v = v * 256 + b[at + i]!;
    return v;
  };
  const offsets: number[] = [];
  for (let i = 0; i < count; i++) offsets.push(uint(tableAt + i * offSize, offSize));
  const cache = new Map<number, PlistValue>();
  const read = (idx: number, depth: number): PlistValue => {
    if (depth > 200) throw new PlistError("nesting too deep");
    if (idx >= count) throw new PlistError("bad object reference");
    const hit = cache.get(idx);
    if (hit !== undefined) return hit;
    let p = offsets[idx]!;
    const marker = b[p];
    if (marker === undefined) throw new PlistError("bad offset");
    const hi = marker >> 4;
    const lo = marker & 0xf;
    p += 1;
    const len = (): number => {
      if (lo !== 0xf) return lo;
      const sz = 1 << (b[p]! & 0xf);
      const v = uint(p + 1, sz);
      p += 1 + sz;
      return v;
    };
    let v: PlistValue;
    switch (hi) {
      case 0x0: v = marker === 0x08 ? false : marker === 0x09 ? true : null; break;
      case 0x1: { const sz = 1 << lo; v = sz <= 6 ? uint(p, sz) : Number(b.readBigUInt64BE(p + sz - 8)); break; }
      case 0x2: v = lo === 2 ? b.readFloatBE(p) : b.readDoubleBE(p); break;
      case 0x3: v = new Date(Date.UTC(2001, 0, 1) + b.readDoubleBE(p) * 1000); break;
      case 0x4: { const n = len(); v = new Uint8Array(b.subarray(p, p + n)); break; }
      case 0x5: { const n = len(); v = b.subarray(p, p + n).toString("latin1"); break; }
      case 0x6: { const n = len(); v = Buffer.from(b.subarray(p, p + n * 2)).swap16().toString("utf16le"); break; }
      case 0x8: v = new PlistUid(uint(p, lo + 1)); break;
      case 0xa: case 0xc: {
        const n = len();
        const arr: PlistValue[] = [];
        cache.set(idx, arr);
        for (let i = 0; i < n; i++) arr.push(read(uint(p + i * refSize, refSize), depth + 1));
        return arr;
      }
      case 0xd: {
        const n = len();
        const obj: { [k: string]: PlistValue } = {};
        cache.set(idx, obj);
        for (let i = 0; i < n; i++) {
          const k = read(uint(p + i * refSize, refSize), depth + 1);
          obj[String(k)] = read(uint(p + (n + i) * refSize, refSize), depth + 1);
        }
        return obj;
      }
      default: throw new PlistError(`unsupported plist marker 0x${marker.toString(16)}`);
    }
    cache.set(idx, v);
    return v;
  };
  return read(top, 0);
}

/** Resolve an NSKeyedArchiver archive into plain objects. Each object gets a `$class` name; NSArray/NSDictionary become JS arrays/objects. */
export function unarchiveKeyed(root: PlistValue): PlistValue {
  const r = root as { [k: string]: PlistValue } | null;
  if (!r || typeof r !== "object" || Array.isArray(r) || !Array.isArray(r.$objects) || typeof r.$top !== "object" || r.$top === null) throw new PlistError("not an NSKeyedArchiver archive");
  const objects = r.$objects as PlistValue[];
  const seen = new Map<number, PlistValue>();
  const resolve = (v: PlistValue, depth: number): PlistValue => {
    if (depth > 60) return null;
    if (v instanceof PlistUid) {
      const cached = seen.get(v.value);
      if (cached !== undefined) return cached;
      const target = objects[v.value];
      if (target === undefined) return null;
      const placeholder: PlistValue = typeof target === "object" && target !== null && !(target instanceof Date) && !(target instanceof Uint8Array) ? ({} as { [k: string]: PlistValue }) : null;
      if (placeholder) seen.set(v.value, placeholder);
      // NSKeyedArchiver stores nil as the string "$null".
      const out = target === "$null" ? null : resolve(target, depth + 1);
      if (placeholder && out && typeof out === "object" && !Array.isArray(out) && !(out instanceof Date) && !(out instanceof Uint8Array) && !(out instanceof PlistUid)) {
        Object.assign(placeholder, out);
        return placeholder;
      }
      seen.set(v.value, out);
      return out;
    }
    if (Array.isArray(v)) return v.map((x) => resolve(x, depth + 1));
    if (v instanceof Date || v instanceof Uint8Array || v === null || typeof v !== "object") return v;
    const o = v as { [k: string]: PlistValue };
    const cls = o.$class instanceof PlistUid ? (objects[o.$class.value] as { [k: string]: PlistValue } | undefined)?.$classname : undefined;
    const name = typeof cls === "string" ? cls : undefined;
    if (name && Array.isArray(o["NS.objects"]) && Array.isArray(o["NS.keys"])) {
      const keys = (o["NS.keys"] as PlistValue[]).map((k) => resolve(k, depth + 1));
      const vals = (o["NS.objects"] as PlistValue[]).map((x) => resolve(x, depth + 1));
      const d: { [k: string]: PlistValue } = { $class: name };
      keys.forEach((k, i) => { d[String(k)] = vals[i] ?? null; });
      return d;
    }
    if (name && Array.isArray(o["NS.objects"])) return (o["NS.objects"] as PlistValue[]).map((x) => resolve(x, depth + 1));
    const out: { [k: string]: PlistValue } = {};
    if (name) out.$class = name;
    for (const [k, x] of Object.entries(o)) if (k !== "$class") out[k] = resolve(x, depth + 1);
    return out;
  };
  const top = r.$top as { [k: string]: PlistValue };
  // CloudKit archives put their fields directly in $top (no "root" key).
  return resolve(top.root ?? top, 0);
}
