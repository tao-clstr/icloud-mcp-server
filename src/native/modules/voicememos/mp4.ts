// Minimal MP4/QuickTime atom reader used to pull the Voice Memos transcript out of a recording.
// No dependency; reads only the atom headers and the `moov` atom (never the audio payload in `mdat`).
//
// Where the transcript lives (observed on macOS 26 with .qta recordings): moov/trak/meta holds `hdlr`, `keys`
// (key "com.apple.VoiceMemos.tsrp") and `ilst`; the ilst item whose index points at that key has a `data` atom
// carrying UTF-8 JSON: { attributedString: { runs: [text, tableIndex, text, tableIndex, ...],
// attributeTable: [{ timeRange: [startSeconds, endSeconds] }, ...] }, locale: {...} }.
// Older/other layouts put an ilst item typed `tsrp` directly (moov/udta/meta/ilst/tsrp). Both are handled.
// The format is Apple-private and can change; anything not matching is reported as "unsupported", never guessed.
import { closeSync, fstatSync, openSync, readSync } from "node:fs";

export interface TranscriptSegment {
  text: string;
  /** Seconds from the start of the recording; null when the table has no time range for the run. */
  start: number | null;
  end: number | null;
}

export type TranscriptResult =
  | { status: "found"; segments: TranscriptSegment[]; locale?: string }
  | { status: "absent" }
  | { status: "unsupported"; reason: string };

interface Atom {
  type: string;
  /** Offset of the atom's payload (after its header). */
  start: number;
  /** Offset just after the atom. */
  end: number;
}

/** Upper bound for the moov atom we are willing to load (a 2-hour memo has well under 5 MB). */
const MAX_MOOV_BYTES = 64 * 1024 * 1024;

function readAt(fd: number, pos: number, len: number): Buffer {
  const b = Buffer.alloc(len);
  const n = readSync(fd, b, 0, len, pos);
  return n === len ? b : b.subarray(0, n);
}

/** Parse the child atoms found in buf[from, to). Stops on a malformed size instead of throwing. */
function childAtoms(buf: Buffer, from: number, to: number): Atom[] {
  const out: Atom[] = [];
  let p = from;
  while (p + 8 <= to) {
    let size = buf.readUInt32BE(p);
    const type = buf.toString("latin1", p + 4, p + 8);
    let header = 8;
    if (size === 1) {
      if (p + 16 > to) break;
      size = Number(buf.readBigUInt64BE(p + 8));
      header = 16;
    } else if (size === 0) size = to - p;
    if (size < header || p + size > to) break;
    out.push({ type, start: p + header, end: p + size });
    p += size;
  }
  return out;
}

/** Locate the moov atom by walking top-level headers with positioned reads, then load only that atom. */
function loadMoov(fd: number): Buffer | null {
  const total = fstatSync(fd).size;
  let pos = 0;
  while (pos + 8 <= total) {
    const h = readAt(fd, pos, 16);
    if (h.length < 8) return null;
    let size = h.readUInt32BE(0);
    const type = h.toString("latin1", 4, 8);
    let header = 8;
    if (size === 1) {
      if (h.length < 16) return null;
      size = Number(h.readBigUInt64BE(8));
      header = 16;
    } else if (size === 0) size = total - pos;
    if (size < header) return null;
    if (type === "moov") {
      const len = Math.min(size, total - pos) - header;
      if (len > MAX_MOOV_BYTES) throw new Error("moov atom is unreasonably large; refusing to read it");
      return readAt(fd, pos + header, len);
    }
    pos += size;
  }
  return null;
}

/** The payload of an ilst item's `data` atom (after its 8-byte type/locale prefix), or null. */
function itemData(buf: Buffer, item: Atom): Buffer | null {
  const d = childAtoms(buf, item.start, item.end).find((a) => a.type === "data");
  if (!d || d.end - d.start < 8) return null;
  return buf.subarray(d.start + 8, d.end);
}

/** All `meta` containers that may hold a transcript: moov/meta, moov/udta/meta, moov/trak/meta, moov/trak/udta/meta. */
function metaAtoms(moov: Buffer): Atom[] {
  const top = childAtoms(moov, 0, moov.length);
  const metas: Atom[] = [];
  const scan = (parents: Atom[]) => {
    for (const p of parents) for (const c of childAtoms(moov, p.start, p.end)) if (c.type === "meta") metas.push(c);
  };
  const moovLevel: Atom = { type: "moov", start: 0, end: moov.length };
  scan([moovLevel, ...top.filter((a) => a.type === "udta")]);
  for (const trak of top.filter((a) => a.type === "trak")) {
    scan([trak]);
    scan(childAtoms(moov, trak.start, trak.end).filter((a) => a.type === "udta"));
  }
  return metas;
}

/** Children of a `meta` atom; QuickTime metas have no version/flags prefix, ISO ones have 4 bytes. */
function metaChildren(buf: Buffer, meta: Atom): Atom[] {
  const direct = childAtoms(buf, meta.start, meta.end);
  if (direct.some((a) => a.type === "hdlr" || a.type === "keys" || a.type === "ilst")) return direct;
  return childAtoms(buf, meta.start + 4, meta.end);
}

function findTranscriptPayload(moov: Buffer): Buffer | null {
  for (const meta of metaAtoms(moov)) {
    const kids = metaChildren(moov, meta);
    const ilst = kids.find((a) => a.type === "ilst");
    if (!ilst) continue;
    // Style 1: item typed `tsrp`.
    const items = childAtoms(moov, ilst.start, ilst.end);
    const direct = items.find((i) => i.type === "tsrp");
    if (direct) {
      const d = itemData(moov, direct);
      if (d) return d;
    }
    // Style 2: items indexed into `keys`.
    const keys = kids.find((a) => a.type === "keys");
    if (!keys || keys.end - keys.start < 8) continue;
    const count = moov.readUInt32BE(keys.start + 4);
    let p = keys.start + 8;
    for (let i = 1; i <= count && p + 8 <= keys.end; i++) {
      const size = moov.readUInt32BE(p);
      if (size < 8 || p + size > keys.end) break;
      const name = moov.toString("utf8", p + 8, p + size); // after the 4-byte namespace ("mdta")
      if (/(^|\.)tsrp$/.test(name)) {
        const item = items.find((it) => it.start >= 4 && moov.readUInt32BE(it.start - 4) === i);
        const d = item ? itemData(moov, item) : null;
        if (d) return d;
      }
      p += size;
    }
  }
  return null;
}

/** Turn the tsrp JSON into ordered segments. Throws on a shape we do not recognise. */
export function parseTsrpJson(payload: Buffer | string): { segments: TranscriptSegment[]; locale?: string } {
  const json = JSON.parse(typeof payload === "string" ? payload : payload.toString("utf8")) as {
    attributedString?: string | unknown[] | { runs?: unknown; attributeTable?: unknown };
    locale?: { identifier?: unknown };
  };
  const locId = json.locale?.identifier;
  // Observed for memos with no recognised speech: attributedString is a plain (usually empty) string, no timings.
  if (typeof json.attributedString === "string") {
    return { segments: json.attributedString === "" ? [] : [{ text: json.attributedString, start: null, end: null }], locale: typeof locId === "string" ? locId : undefined };
  }
  // Compact variant: [text, {timeRange}, text, {timeRange}, ...] (attributes inline instead of a table).
  if (Array.isArray(json.attributedString)) {
    const arr = json.attributedString;
    const segs: TranscriptSegment[] = [];
    for (let i = 0; i < arr.length; i++) {
      if (typeof arr[i] !== "string") continue;
      const attrs = arr[i + 1] as { timeRange?: unknown } | undefined;
      const r = attrs && typeof attrs === "object" ? attrs.timeRange : undefined;
      const good = Array.isArray(r) && typeof r[0] === "number" && typeof r[1] === "number";
      segs.push({ text: arr[i] as string, start: good ? (r as number[])[0]! : null, end: good ? (r as number[])[1]! : null });
    }
    return { segments: segs, locale: typeof locId === "string" ? locId : undefined };
  }
  const runs = json.attributedString?.runs;
  if (!Array.isArray(runs)) throw new Error("no attributedString.runs array");
  const table = Array.isArray(json.attributedString?.attributeTable) ? (json.attributedString!.attributeTable as Array<{ timeRange?: unknown }>) : [];
  const segments: TranscriptSegment[] = [];
  for (let i = 0; i < runs.length; i++) {
    const run = runs[i];
    if (typeof run !== "string") continue;
    const idx = runs[i + 1];
    const range = typeof idx === "number" ? table[idx]?.timeRange : undefined;
    const ok = Array.isArray(range) && typeof range[0] === "number" && typeof range[1] === "number";
    segments.push({ text: run, start: ok ? (range as number[])[0]! : null, end: ok ? (range as number[])[1]! : null });
  }
  return { segments, locale: typeof locId === "string" ? locId : undefined };
}

/** Read the transcript of one recording file (.m4a or .qta). Never throws for format problems. */
export function readTranscript(path: string): TranscriptResult {
  const fd = openSync(path, "r");
  try {
    const moov = loadMoov(fd);
    if (!moov) return { status: "unsupported", reason: "no moov atom: not an MP4/QuickTime file or truncated" };
    const payload = findTranscriptPayload(moov);
    if (!payload) return { status: "absent" };
    try {
      const { segments, locale } = parseTsrpJson(payload);
      return { status: "found", segments, locale };
    } catch (e) {
      return { status: "unsupported", reason: `tsrp payload not understood (${e instanceof Error ? e.message : String(e)}); the format may have changed in this macOS version` };
    }
  } finally {
    closeSync(fd);
  }
}

/** Plain text of the segments (runs carry their own leading spaces). */
export function segmentsToText(segments: TranscriptSegment[]): string {
  return segments.map((s) => s.text).join("").replace(/\s+/g, " ").trim();
}

function stamp(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(r).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Group word runs into timestamped lines: a new line after a pause over `gap` seconds or `maxLine` characters. */
export function segmentsToTimedText(segments: TranscriptSegment[], gap = 1.5, maxLine = 200): string {
  const lines: string[] = [];
  let cur = "";
  let curStart: number | null = null;
  let lastEnd: number | null = null;
  const flush = () => {
    const t = cur.replace(/\s+/g, " ").trim();
    if (t) lines.push(curStart === null ? t : `[${stamp(curStart)}] ${t}`);
    cur = "";
    curStart = null;
  };
  for (const s of segments) {
    const pause = s.start !== null && lastEnd !== null && s.start - lastEnd > gap;
    if (cur && (pause || cur.length >= maxLine)) flush();
    if (curStart === null && s.start !== null) curStart = s.start;
    cur += s.text;
    if (s.end !== null) lastEnd = s.end;
  }
  flush();
  return lines.join("\n");
}
