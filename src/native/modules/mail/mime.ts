// Minimal, defensive RFC 5322 / MIME parser: enough to read what Mail stores in .emlx files.
// Handles RFC 2047 encoded words, RFC 2231 parameters, quoted-printable, base64, multipart trees
// (alternative preferring text/plain, otherwise HTML converted to text), charsets, attachments metadata.
// It never throws on malformed input: it returns what it could read.

export interface ParsedAttachment { filename: string; contentType: string; size: number }

export interface ParsedMime {
  subject: string;
  from: string;
  to: string[];
  cc: string[];
  date?: string;
  messageId?: string;
  text: string;
  /** true when at least one text/plain or text/html body part with content was found. */
  hasBody: boolean;
  attachments: ParsedAttachment[];
}

const MAX_DEPTH = 12;
const MAX_PARTS = 500;

interface Entity { headers: Map<string, string>; body: Buffer }

/* ---------------- charsets ---------------- */

const CHARSET_ALIASES: Record<string, string> = {
  "us-ascii": "windows-1252",
  ascii: "windows-1252",
  latin1: "windows-1252",
  "iso-8859-1": "windows-1252",
  "iso8859-1": "windows-1252",
  "iso_8859-1": "windows-1252",
  "cp1252": "windows-1252",
  utf8: "utf-8",
  "unicode-1-1-utf-8": "utf-8",
};

export function decodeCharset(buf: Uint8Array, charset: string | undefined): string {
  let label = (charset ?? "utf-8").trim().replace(/^["']|["']$/g, "").toLowerCase();
  label = CHARSET_ALIASES[label] ?? label;
  let text: string;
  try {
    text = new TextDecoder(label, { fatal: false, ignoreBOM: false }).decode(buf);
  } catch {
    text = new TextDecoder("utf-8", { fatal: false }).decode(buf);
  }
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** Decode header bytes that were read as latin1: valid UTF-8 wins, otherwise keep latin1. */
function fixRawHeaderText(s: string): string {
  // eslint-disable-next-line no-control-regex
  if (!/[\u0080-\u00ff]/.test(s)) return s;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(s, "latin1"));
  } catch {
    return s;
  }
}

/* ---------------- transfer encodings ---------------- */

export function decodeQuotedPrintable(input: Buffer): Buffer {
  const out: number[] = [];
  const n = input.length;
  for (let i = 0; i < n; i++) {
    const c = input[i]!;
    if (c !== 0x3d) { out.push(c); continue; }
    // "=" followed by line break: soft break
    if (input[i + 1] === 0x0d && input[i + 2] === 0x0a) { i += 2; continue; }
    if (input[i + 1] === 0x0a) { i += 1; continue; }
    const h = input.subarray(i + 1, i + 3).toString("latin1");
    if (/^[0-9A-Fa-f]{2}$/.test(h)) { out.push(parseInt(h, 16)); i += 2; continue; }
    out.push(c);
  }
  return Buffer.from(out);
}

function decodeBase64(input: Buffer): Buffer {
  return Buffer.from(input.toString("latin1").replace(/[^A-Za-z0-9+/_-]/g, ""), "base64");
}

function decodeTransfer(body: Buffer, encoding: string): Buffer {
  const e = encoding.trim().toLowerCase();
  if (e === "base64") return decodeBase64(body);
  if (e === "quoted-printable") return decodeQuotedPrintable(body);
  return body;
}

/** Decoded size without allocating for base64. */
function decodedSize(body: Buffer, encoding: string): number {
  const e = encoding.trim().toLowerCase();
  if (e === "base64") {
    let len = 0;
    let pad = 0;
    for (const b of body) {
      if ((b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) || (b >= 0x30 && b <= 0x39) || b === 0x2b || b === 0x2f) len++;
      else if (b === 0x3d) pad++;
    }
    return Math.max(0, Math.floor(((len + pad) * 3) / 4) - pad);
  }
  if (e === "quoted-printable") return decodeQuotedPrintable(body).length;
  return body.length;
}

/* ---------------- RFC 2047 ---------------- */

const ENCODED_WORD = /=\?([^?\s]+)\?([bBqQ])\?([^?\s]*)\?=/g;

export function decodeEncodedWords(value: string): string {
  // Whitespace between two adjacent encoded words is not significant.
  const collapsed = value.replace(/(=\?[^?\s]+\?[bBqQ]\?[^?\s]*\?=)\s+(?==\?[^?\s]+\?[bBqQ]\?[^?\s]*\?=)/g, "$1");
  return collapsed.replace(ENCODED_WORD, (_m, charset: string, enc: string, text: string) => {
    const cs = charset.split("*")[0]!;
    try {
      const bytes = enc.toLowerCase() === "b"
        ? Buffer.from(text, "base64")
        : decodeQuotedPrintable(Buffer.from(text.replace(/_/g, " "), "latin1"));
      return decodeCharset(bytes, cs);
    } catch {
      return _m;
    }
  });
}

/* ---------------- structure ---------------- */

function indexOfHeaderEnd(buf: Buffer): { end: number; bodyStart: number } {
  if (buf[0] === 0x0a) return { end: 0, bodyStart: 1 };
  if (buf[0] === 0x0d && buf[1] === 0x0a) return { end: 0, bodyStart: 2 };
  const a = buf.indexOf("\r\n\r\n");
  const b = buf.indexOf("\n\n");
  if (a === -1 && b === -1) return { end: buf.length, bodyStart: buf.length };
  if (a !== -1 && (b === -1 || a < b)) return { end: a, bodyStart: a + 4 };
  return { end: b, bodyStart: b + 2 };
}

function parseHeaders(raw: string): Map<string, string> {
  const headers = new Map<string, string>();
  const unfolded = raw.replace(/\r?\n[ \t]+/g, " ");
  for (const line of unfolded.split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i <= 0) continue;
    const name = line.slice(0, i).trim().toLowerCase();
    if (!/^[!-9;-~]+$/.test(name)) continue;
    if (!headers.has(name)) headers.set(name, line.slice(i + 1).trim());
  }
  return headers;
}

function parseEntity(buf: Buffer): Entity {
  const { end, bodyStart } = indexOfHeaderEnd(buf);
  const headers = parseHeaders(buf.subarray(0, end).toString("latin1"));
  return { headers, body: buf.subarray(bodyStart) };
}

export interface HeaderParams { value: string; params: Map<string, string> }

/** Parse `value; name=param; name*=utf-8''enc; name*0=...` (RFC 2045 + RFC 2231). */
export function parseParameterised(raw: string | undefined): HeaderParams {
  const params = new Map<string, string>();
  if (!raw) return { value: "", params };
  const parts: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === "\\" && quoted && i + 1 < raw.length) { cur += raw[i + 1]; i++; continue; }
    if (ch === '"') { quoted = !quoted; cur += ch; continue; }
    if (ch === ";" && !quoted) { parts.push(cur); cur = ""; continue; }
    cur += ch;
  }
  parts.push(cur);
  const value = (parts.shift() ?? "").trim().toLowerCase();
  const simple = new Map<string, string>();
  const ext = new Map<string, { idx: number; encoded: boolean; v: string }[]>();
  for (const p of parts) {
    const eq = p.indexOf("=");
    if (eq <= 0) continue;
    let name = p.slice(0, eq).trim().toLowerCase();
    let v = p.slice(eq + 1).trim();
    if (v.startsWith('"')) v = v.replace(/^"/, "").replace(/"$/, "");
    const m = /^([^*]+)\*(\d+)?(\*)?$/.exec(name);
    if (m) {
      name = m[1]!;
      const list = ext.get(name) ?? [];
      list.push({ idx: m[2] ? parseInt(m[2], 10) : 0, encoded: Boolean(m[3]) || (!m[2] && !m[3]), v });
      ext.set(name, list);
    } else {
      simple.set(name, v);
    }
  }
  for (const [k, v] of simple) params.set(k, decodeEncodedWords(fixRawHeaderText(v)));
  for (const [name, list] of ext) {
    list.sort((a, b) => a.idx - b.idx);
    let charset = "utf-8";
    let out = "";
    list.forEach((seg, i) => {
      let v = seg.v;
      if (seg.encoded) {
        if (i === 0) {
          const m = /^([^']*)'[^']*'(.*)$/.exec(v);
          if (m) { charset = m[1] || "utf-8"; v = m[2]!; }
        }
        out += decodeCharset(Buffer.from(v.replace(/%([0-9A-Fa-f]{2})/g, (_x, h: string) => String.fromCharCode(parseInt(h, 16))), "latin1"), charset);
      } else {
        out += v;
      }
    });
    params.set(name, out);
  }
  return { value, params };
}

/* ---------------- addresses ---------------- */

function splitAddressList(raw: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  let angle = 0;
  let paren = 0;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === "\\" && (quoted || paren) && i + 1 < raw.length) { cur += ch + raw[i + 1]; i++; continue; }
    if (ch === '"' && !paren) quoted = !quoted;
    else if (!quoted && ch === "(") paren++;
    else if (!quoted && ch === ")" && paren > 0) paren--;
    else if (!quoted && !paren && ch === "<") angle++;
    else if (!quoted && !paren && ch === ">" && angle > 0) angle--;
    if ((ch === "," || ch === ";") && !quoted && !angle && !paren) { out.push(cur); cur = ""; continue; }
    cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

/** Format one address token as `Name <addr>` or `addr`, decoding encoded words. */
function formatAddress(token: string): string {
  const t = decodeEncodedWords(fixRawHeaderText(token)).trim();
  const m = /^(.*?)<\s*([^<>]*?)\s*>\s*$/.exec(t);
  if (!m) return t.replace(/^"|"$/g, "").replace(/\s*\([^)]*\)\s*$/, "").trim();
  const name = m[1]!.trim().replace(/^"(.*)"$/s, "$1").replace(/\\(.)/g, "$1").trim();
  const addr = m[2]!.trim();
  return name && name !== addr ? `${name} <${addr}>` : addr;
}

export function parseAddressList(raw: string | undefined): string[] {
  if (!raw) return [];
  // Group syntax "name: a@b, c@d;" is flattened.
  return splitAddressList(raw.replace(/^[^<>"@,;]+:(?=[^:]*@)/, "")).map(formatAddress).filter(Boolean);
}

/* ---------------- HTML to text ---------------- */

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", copy: "(c)", reg: "(R)", hellip: "...", mdash: "-", ndash: "-",
  lsquo: "'", rsquo: "'", ldquo: '"', rdquo: '"', laquo: "<<", raquo: ">>", euro: "EUR", eacute: "\u00e9",
  egrave: "\u00e8", agrave: "\u00e0", ccedil: "\u00e7", ecirc: "\u00ea", ocirc: "\u00f4", ucirc: "\u00fb", icirc: "\u00ee", acirc: "\u00e2",
  uuml: "\u00fc", ouml: "\u00f6", auml: "\u00e4", szlig: "\u00df", bull: "\u2022", middot: "\u00b7", trade: "(TM)",
};

export function htmlToText(html: string): string {
  let s = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(head|style|script|title)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|h[1-6]|li|ul|ol|table|blockquote|pre|section|article)\s*>/gi, "\n")
    .replace(/<(p|div|h[1-6]|li|tr|blockquote|pre)\b[^>]*>/gi, "\n")
    .replace(/<\/t[dh]\s*>/gi, "\t")
    .replace(/<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a\s*>/gi, (_m, href: string, inner: string) => {
      const label = inner.replace(/<[^>]+>/g, "").trim();
      return /^https?:/i.test(href) && label && label !== href ? `${label} (${href})` : label || href;
    })
    .replace(/<[^>]+>/g, "");
  s = s.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1]!.toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m; } catch { return m; }
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
  return s
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\u00a0]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

/* ---------------- walking the tree ---------------- */

interface WalkState { parts: number; attachments: ParsedAttachment[]; hasBody: boolean; raw?: AttachmentRaw[] }
interface Extracted { kind: "plain" | "html" | "none"; text: string }

function isAttachmentEntity(ctype: HeaderParams, dispo: HeaderParams): boolean {
  const filename = dispo.params.get("filename") ?? ctype.params.get("name");
  if (dispo.value === "attachment") return true;
  if (filename && !ctype.value.startsWith("text/")) return true;
  return false;
}

function bodyText(e: Entity, ctype: HeaderParams): string {
  const decoded = decodeTransfer(e.body, e.headers.get("content-transfer-encoding") ?? "7bit");
  return decodeCharset(decoded, ctype.params.get("charset")).replace(/\r\n?/g, "\n");
}

function walk(e: Entity, depth: number, st: WalkState): Extracted {
  if (++st.parts > MAX_PARTS || depth > MAX_DEPTH) return { kind: "none", text: "" };
  const ctype = parseParameterised(e.headers.get("content-type") ?? "text/plain");
  const dispo = parseParameterised(e.headers.get("content-disposition"));
  const type = ctype.value || "text/plain";
  const encoding = e.headers.get("content-transfer-encoding") ?? "7bit";

  if (type.startsWith("multipart/")) {
    const boundary = ctype.params.get("boundary");
    const children = boundary ? splitMultipart(e.body, boundary).map(parseEntity) : [];
    if (type === "multipart/alternative") {
      const results = children.map((c) => walk(c, depth + 1, st));
      const plain = results.find((r) => r.kind === "plain" && r.text.trim() !== "");
      if (plain) return plain;
      const html = results.find((r) => r.kind === "html" && r.text.trim() !== "");
      return html ?? results.find((r) => r.kind !== "none") ?? { kind: "none", text: "" };
    }
    const texts: Extracted[] = children.map((c) => walk(c, depth + 1, st)).filter((r) => r.kind !== "none" && r.text.trim() !== "");
    if (texts.length === 0) return { kind: "none", text: "" };
    return { kind: texts.every((t) => t.kind === "html") ? "html" : "plain", text: texts.map((t) => t.text).join("\n\n") };
  }

  const filename = dispo.params.get("filename") ?? ctype.params.get("name");
  if (type === "message/rfc822") {
    const inner = parseEntity(e.body);
    const subj = decodeEncodedWords(fixRawHeaderText(inner.headers.get("subject") ?? "")).trim();
    st.attachments.push({ filename: filename ?? (subj ? `${subj}.eml` : "message.eml"), contentType: type, size: decodedSize(e.body, encoding) });
    st.raw?.push({ body: e.body, encoding });
    return { kind: "none", text: "" };
  }
  if ((type === "text/plain" || type === "text/html") && !isAttachmentEntity(ctype, dispo)) {
    const t = bodyText(e, ctype);
    if (t.trim() !== "") st.hasBody = true;
    return type === "text/html" ? { kind: "html", text: htmlToText(t) } : { kind: "plain", text: t.replace(/[ \t]+$/gm, "").trim() };
  }
  if (type === "message/disposition-notification" || type === "message/delivery-status") {
    const t = bodyText(e, ctype);
    return { kind: "plain", text: t.trim() };
  }
  // Everything else is an attachment (or inline resource): metadata only.
  st.attachments.push({
    filename: filename ?? "",
    contentType: type,
    size: decodedSize(e.body, encoding),
  });
  st.raw?.push({ body: e.body, encoding });
  return { kind: "none", text: "" };
}

/** Split a multipart body into raw part buffers. Tolerates a missing closing boundary. */
export function splitMultipart(body: Buffer, boundary: string): Buffer[] {
  const delim = Buffer.from(`--${boundary}`, "latin1");
  const parts: Buffer[] = [];
  let pos = 0;
  let start = -1;
  while (pos <= body.length) {
    const i = body.indexOf(delim, pos);
    if (i === -1) break;
    const atLineStart = i === 0 || body[i - 1] === 0x0a;
    if (!atLineStart) { pos = i + delim.length; continue; }
    if (start !== -1) {
      let end = i;
      if (body[end - 1] === 0x0a) end--;
      if (body[end - 1] === 0x0d) end--;
      parts.push(body.subarray(start, end));
    }
    const after = i + delim.length;
    if (body[after] === 0x2d && body[after + 1] === 0x2d) { start = -1; break; }
    const nl = body.indexOf(0x0a, after);
    if (nl === -1) { start = -1; break; }
    start = nl + 1;
    pos = start;
    if (parts.length > MAX_PARTS) break;
  }
  if (start !== -1 && start <= body.length) parts.push(body.subarray(start));
  return parts;
}

/* ---------------- public API ---------------- */

function toIsoDate(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const d = new Date(raw.replace(/\s*\([^)]*\)\s*$/, ""));
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

export function parseMime(buf: Buffer): ParsedMime {
  return parseMimeImpl(buf, false).parsed;
}

/** Raw (still transfer-encoded) body of one attachment part, in the same order as `ParsedMime.attachments`. */
export interface AttachmentRaw { body: Buffer; encoding: string }

/** Like parseMime, but also returns the raw bytes of each attachment part (same index as `parsed.attachments`). */
export function parseMimeWithParts(buf: Buffer): { parsed: ParsedMime; parts: AttachmentRaw[] } {
  return parseMimeImpl(buf, true);
}

/** Decode the transfer encoding (base64, quoted-printable, 7bit/8bit/binary) of an attachment part. Other encodings (uuencode) are returned as is. */
export function decodeAttachmentBody(part: AttachmentRaw): Buffer {
  return decodeTransfer(part.body, part.encoding);
}

function parseMimeImpl(buf: Buffer, collect: boolean): { parsed: ParsedMime; parts: AttachmentRaw[] } {
  const root = parseEntity(buf);
  const h = root.headers;
  const st: WalkState = { parts: 0, attachments: [], hasBody: false, ...(collect ? { raw: [] } : {}) };
  let extracted: Extracted = { kind: "none", text: "" };
  try {
    extracted = walk(root, 0, st);
  } catch {
    // Malformed input: keep what the headers gave.
  }
  const messageId = h.get("message-id")?.trim();
  const parsed: ParsedMime = {
    subject: decodeEncodedWords(fixRawHeaderText(h.get("subject") ?? "")).replace(/\s+/g, " ").trim(),
    from: parseAddressList(h.get("from")).join(", "),
    to: parseAddressList(h.get("to")),
    cc: parseAddressList(h.get("cc")),
    date: toIsoDate(h.get("date")),
    ...(messageId ? { messageId } : {}),
    text: extracted.text,
    hasBody: st.hasBody,
    attachments: st.attachments.map((a) => ({ ...a, filename: a.filename || "attachment" })),
  };
  return { parsed, parts: st.raw ?? [] };
}
