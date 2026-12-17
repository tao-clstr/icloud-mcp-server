/* MIME helpers for the Worker mail client: RFC 2047 encode/decode, RFC 5322 message building,
 * address validation and HTML-to-text. Pure functions, no Node APIs. */

import { UserError, type OutgoingMail } from '../types.js';

/* ---------------- Validation ---------------- */

const ADDRESS_RE = /^[^\s@<>(),;:"\\]+@[^\s@<>(),;:"\\]+\.[^\s@<>(),;:"\\]+$/;

export function isValidAddress(a: string): boolean {
  return typeof a === 'string' && a.length <= 254 && ADDRESS_RE.test(a);
}

/** Rejects CR/LF (header injection) in any header-bound value. */
export function assertNoLineBreaks(label: string, v: string): void {
  if (/[\r\n]/.test(v)) throw new UserError(`${label} must not contain line breaks.`);
}

export function validateOutgoing(m: OutgoingMail): void {
  if (!Array.isArray(m.to) || m.to.length === 0) throw new UserError('At least one recipient is required.');
  for (const [label, list] of [['to', m.to], ['cc', m.cc ?? []], ['bcc', m.bcc ?? []]] as const) {
    for (const a of list) {
      assertNoLineBreaks(`Address in ${label}`, String(a));
      if (!isValidAddress(a)) throw new UserError(`Invalid email address in ${label}: ${String(a).slice(0, 80)}`);
    }
  }
  assertNoLineBreaks('Subject', m.subject ?? '');
  if (m.inReplyTo !== undefined) assertNoLineBreaks('inReplyTo', m.inReplyTo);
}

/* ---------------- RFC 2047 ---------------- */

const utf8 = new TextEncoder();

function bytesToBinary(b: Uint8Array): string {
  let s = '';
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return s;
}

export function base64Encode(b: Uint8Array): string { return btoa(bytesToBinary(b)); }

function decodeBytes(bytes: Uint8Array, charset: string): string {
  try { return new TextDecoder(charset.toLowerCase()).decode(bytes); } catch { return new TextDecoder('utf-8').decode(bytes); }
}

/** Decodes RFC 2047 encoded-words (`=?UTF-8?B?...?=`, `=?iso-8859-1?Q?...?=`). Anything else is returned as is. */
export function decodeMimeWords(s: string): string {
  if (!s.includes('=?')) return s;
  const collapsed = s.replace(/(\?=)\s+(?==\?[^?\s]+\?[bBqQ]\?)/g, '$1');
  return collapsed.replace(/=\?([^?\s]+)\?([bBqQ])\?([^?\s]*)\?=/g, (m, cs: string, enc: string, text: string) => {
    const charset = cs.split('*')[0]!;
    try {
      let bytes: Uint8Array;
      if (enc.toLowerCase() === 'b') {
        const bin = atob(text);
        bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
      } else {
        const out: number[] = [];
        const t = text.replace(/_/g, ' ');
        for (let i = 0; i < t.length; i++) {
          if (t[i] === '=' && /^[0-9a-fA-F]{2}$/.test(t.slice(i + 1, i + 3))) { out.push(parseInt(t.slice(i + 1, i + 3), 16)); i += 2; }
          else out.push(t.charCodeAt(i) & 0xff);
        }
        bytes = Uint8Array.from(out);
      }
      return decodeBytes(bytes, charset);
    } catch { return m; }
  });
}

/** Encodes a header value as RFC 2047 words when it is not printable ASCII. Returns an already folded value. */
export function encodeHeaderText(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  const words: string[] = [];
  let chunk: number[] = [];
  const flush = () => { if (chunk.length) { words.push(`=?UTF-8?B?${base64Encode(Uint8Array.from(chunk))}?=`); chunk = []; } };
  for (const ch of value) {
    const b = utf8.encode(ch);
    if (chunk.length + b.length > 45) flush();
    chunk.push(...b);
  }
  flush();
  return words.join('\r\n ');
}

function foldAscii(prefix: string, value: string): string {
  if ((prefix + value).length <= 76) return prefix + value;
  const words = value.split(' ');
  const out: string[] = [];
  let line = prefix + words[0]!;
  for (const w of words.slice(1)) {
    if (line.length + 1 + w.length > 76) { out.push(line); line = ' ' + w; } else line += ' ' + w;
  }
  out.push(line);
  return out.join('\r\n');
}

/** Builds one header line (folded). `value` must already be free of CR/LF unless pre-folded (encoded words). */
function header(name: string, value: string, preEncoded = false): string {
  if (!preEncoded && /[\r\n]/.test(value)) throw new UserError(`${name} must not contain line breaks.`);
  if (value.includes('\r\n')) return `${name}: ${value}`; // pre-folded encoded words
  return foldAscii(`${name}: `, value);
}

/* ---------------- Body encoding ---------------- */

function normalizeNewlines(s: string): string { return s.replace(/\r\n|\r|\n/g, '\r\n'); }

/** Quoted-printable (RFC 2045) of UTF-8 text with CRLF line breaks, soft-wrapped at 76 columns. */
export function encodeQuotedPrintable(text: string): string {
  const lines = normalizeNewlines(text).split('\r\n');
  const out: string[] = [];
  for (const l of lines) {
    const bytes = utf8.encode(l);
    let cur = '';
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i]!;
      const last = i === bytes.length - 1;
      let tok: string;
      if ((b >= 33 && b <= 126 && b !== 61) || ((b === 32 || b === 9) && !last)) tok = String.fromCharCode(b);
      else tok = '=' + b.toString(16).toUpperCase().padStart(2, '0');
      if (cur.length + tok.length > (last ? 76 : 75)) { out.push(cur + '='); cur = ''; }
      cur += tok;
    }
    out.push(cur);
  }
  return out.join('\r\n');
}

function encodePart(text: string, contentType: string): string {
  const body = normalizeNewlines(text);
  const plain = /^[\x20-\x7e\r\n\t]*$/.test(body) && body.split('\r\n').every((l) => l.length <= 78);
  const cte = plain ? '7bit' : 'quoted-printable';
  return [`Content-Type: ${contentType}; charset=UTF-8`, `Content-Transfer-Encoding: ${cte}`, '', plain ? body : encodeQuotedPrintable(body)].join('\r\n');
}

/* ---------------- Message building ---------------- */

export interface BuiltMessage { raw: string; messageId: string }

function rfc5322Date(d: Date): string { return d.toUTCString().replace('GMT', '+0000'); }

function wrapMessageId(v: string): string {
  const t = v.trim();
  return t.startsWith('<') ? t : `<${t}>`;
}

/** Builds a complete RFC 5322 message (CRLF line endings, 7-bit clean). Bcc is deliberately not written. */
export function buildMessage(from: string, m: OutgoingMail, now: Date = new Date()): BuiltMessage {
  validateOutgoing(m);
  assertNoLineBreaks('From', from);
  if (!isValidAddress(from)) throw new UserError('iCloud only sends from an iCloud address or alias; set ICLOUD_SEND_FROM');
  for (const a of [from, ...m.to, ...(m.cc ?? []), ...(m.bcc ?? [])]) {
    if (!/^[\x21-\x7e]+$/.test(a)) throw new UserError(`Only ASCII email addresses are supported: ${a.slice(0, 80)}`);
  }
  const domain = from.split('@')[1]!;
  const messageId = `<${crypto.randomUUID()}@${domain}>`;
  const lines: string[] = [
    header('Date', rfc5322Date(now)),
    header('Message-ID', messageId),
    header('From', from),
    header('To', m.to.join(', ')),
  ];
  if (m.cc && m.cc.length) lines.push(header('Cc', m.cc.join(', ')));
  lines.push(header('Subject', encodeHeaderText(m.subject ?? ''), true));
  if (m.inReplyTo) {
    const id = wrapMessageId(m.inReplyTo);
    if (/\s/.test(id)) throw new UserError('inReplyTo must be a single Message-ID.');
    lines.push(header('In-Reply-To', id), header('References', id));
  }
  lines.push('MIME-Version: 1.0');
  let body: string;
  if (m.html) {
    const boundary = `=_${crypto.randomUUID().replace(/-/g, '')}`;
    lines.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
    body = [
      `--${boundary}`, encodePart(m.text, 'text/plain'),
      `--${boundary}`, encodePart(m.html, 'text/html'),
      `--${boundary}--`, '',
    ].join('\r\n');
  } else {
    body = encodePart(m.text, 'text/plain');
    // encodePart emits Content-Type/CTE headers first; move them into the header block.
    const sep = body.indexOf('\r\n\r\n');
    lines.push(body.slice(0, sep));
    body = body.slice(sep + 4);
  }
  let raw = lines.join('\r\n') + '\r\n\r\n' + body;
  if (!raw.endsWith('\r\n')) raw += '\r\n';
  return { raw, messageId };
}

/* ---------------- HTML to text ---------------- */

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function htmlToText(html: string): string {
  let s = html;
  s = s.replace(/<(script|style|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
  s = s.replace(/<!--[\s\S]*?-->/g, '');
  s = s.replace(/<br\s*\/?>/gi, '\n');
  s = s.replace(/<\/(p|div|tr|li|h[1-6]|table|blockquote)\s*>/gi, '\n');
  s = s.replace(/<[^>]*>/g, '');
  s = s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return Number.isFinite(code) ? String.fromCodePoint(code) : m; } catch { return m; }
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
  s = s.replace(/[ \t\u00a0]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n');
  return s.trim();
}
