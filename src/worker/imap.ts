/* Minimal IMAP4rev1 client for Cloudflare Workers (and any runtime with WHATWG streams).
 * It only speaks through the `SocketLike` abstraction, so it never touches node:net / node:tls.
 * Scope: exactly what the iCloud mail tools need (LOGIN, LIST, STATUS, EXAMINE/SELECT, UID SEARCH/FETCH/STORE/
 * MOVE/COPY/EXPUNGE, APPEND, LOGOUT). Credentials are only ever written to the socket, never to an error. */

import { decodeMimeWords } from './mime.js';

/* ---------------- Transport abstraction ---------------- */

export interface Duplex {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
}

export interface SocketLike extends Duplex {
  /** Upgrades a `starttls` connection to TLS and returns the new streams. */
  startTls?(): Promise<Duplex>;
  close(): Promise<void>;
}

export type ConnectFn = (host: string, port: number, mode: 'tls' | 'starttls') => Promise<SocketLike>;

/* ---------------- Errors ---------------- */

export class ImapAuthError extends Error {
  constructor() { super('authentication failed'); this.name = 'ImapAuthError'; }
}
export class ImapCommandError extends Error {
  constructor(readonly status: string, readonly serverText: string) { super(`${status} ${serverText}`); this.name = 'ImapCommandError'; }
}
export class ConnectionClosedError extends Error {
  constructor(msg = 'connection closed') { super(msg); this.name = 'ConnectionClosedError'; }
}
export class TimeoutError extends Error {
  constructor(msg = 'timeout') { super(msg); this.name = 'TimeoutError'; }
}

/** Rejects with TimeoutError if `p` has not settled after `ms`. Always clears its timer. */
export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new TimeoutError()), ms); });
  return Promise.race([p, t]).finally(() => { if (timer) clearTimeout(timer); });
}

/* ---------------- Byte-level I/O ---------------- */

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8');

/** Buffered reader/writer over a pair of streams. Shared by the IMAP and SMTP clients. */
export class ByteIO {
  private reader!: ReadableStreamDefaultReader<Uint8Array>;
  private writer!: WritableStreamDefaultWriter<Uint8Array>;
  private buf = new Uint8Array(16 * 1024);
  private start = 0;
  private end = 0;

  constructor(d: Duplex) { this.attach(d); }

  attach(d: Duplex): void {
    this.reader = d.readable.getReader();
    this.writer = d.writable.getWriter();
    this.start = 0;
    this.end = 0;
  }

  /** Releases the stream locks (required before `startTls()`). Buffered bytes are dropped. */
  detach(): void {
    try { this.reader.releaseLock(); } catch { /* pending read: ignore */ }
    try { this.writer.releaseLock(); } catch { /* ignore */ }
  }

  private async fill(): Promise<void> {
    const { value, done } = await this.reader.read();
    if (done || !value) throw new ConnectionClosedError();
    if (this.end + value.length > this.buf.length) {
      const used = this.end - this.start;
      const need = used + value.length;
      if (need <= this.buf.length) {
        this.buf.copyWithin(0, this.start, this.end);
      } else {
        const next = new Uint8Array(Math.max(this.buf.length * 2, need));
        next.set(this.buf.subarray(this.start, this.end));
        this.buf = next;
      }
      this.start = 0;
      this.end = used;
    }
    this.buf.set(value, this.end);
    this.end += value.length;
  }

  /** Reads one CRLF-terminated line (without the CRLF), decoded as UTF-8. */
  async readLine(): Promise<string> {
    let scanned = 0; // bytes after `start` already searched
    for (;;) {
      const len = this.end - this.start;
      for (let i = scanned; i + 1 < len; i++) {
        if (this.buf[this.start + i] === 13 && this.buf[this.start + i + 1] === 10) {
          const s = dec.decode(this.buf.subarray(this.start, this.start + i));
          this.start += i + 2;
          return s;
        }
      }
      scanned = Math.max(0, len - 1);
      await this.fill();
    }
  }

  async readBytes(n: number): Promise<Uint8Array> {
    while (this.end - this.start < n) await this.fill();
    const out = this.buf.slice(this.start, this.start + n);
    this.start += n;
    return out;
  }

  async write(data: string | Uint8Array): Promise<void> {
    await this.writer.write(typeof data === 'string' ? enc.encode(data) : data);
  }
}

/* ---------------- Response tokens ---------------- */

/** IMAP data: atom/quoted string, NIL, literal bytes, or parenthesised list. */
export type Tok = string | null | Uint8Array | Tok[];
type Part = string | Uint8Array;

const MAX_LITERAL = 32 * 1024 * 1024;

function tokenize(parts: Part[]): Tok[] {
  const root: Tok[] = [];
  const stack: Tok[][] = [root];
  const cur = (): Tok[] => stack[stack.length - 1]!;
  for (const p of parts) {
    if (typeof p !== 'string') { cur().push(p); continue; }
    let i = 0;
    while (i < p.length) {
      const c = p[i]!;
      if (c === ' ') { i++; continue; }
      if (c === '(') { const l: Tok[] = []; cur().push(l); stack.push(l); i++; continue; }
      if (c === ')') { if (stack.length > 1) stack.pop(); i++; continue; }
      if (c === '"') {
        let s = '';
        i++;
        while (i < p.length && p[i] !== '"') {
          if (p[i] === '\\' && i + 1 < p.length) i++;
          s += p[i];
          i++;
        }
        i++;
        cur().push(s);
        continue;
      }
      let j = i;
      while (j < p.length && p[j] !== ' ' && p[j] !== '(' && p[j] !== ')' && p[j] !== '"') {
        if (p[j] === '[') { while (j < p.length && p[j] !== ']') j++; }
        j++;
      }
      const atom = p.slice(i, j);
      cur().push(atom.toUpperCase() === 'NIL' ? null : atom);
      i = j;
    }
  }
  return root;
}

export class Untagged {
  private cache?: Tok[];
  constructor(readonly parts: Part[]) {}
  /** All text segments joined (literals omitted). */
  get text(): string { return this.parts.filter((p): p is string => typeof p === 'string').join(' '); }
  /** Tokens after the leading `*`. */
  get tokens(): Tok[] {
    if (!this.cache) {
      const first = this.parts[0];
      this.cache = tokenize(typeof first === 'string' ? [first.replace(/^\* ?/, ''), ...this.parts.slice(1)] : this.parts);
    }
    return this.cache;
  }
}

export interface CommandResult { status: 'OK' | 'NO' | 'BAD'; text: string; untagged: Untagged[] }

export function tokStr(t: Tok | undefined): string {
  if (t == null) return '';
  if (typeof t === 'string') return t;
  if (t instanceof Uint8Array) return dec.decode(t);
  return '';
}
export function tokList(t: Tok | undefined): Tok[] { return Array.isArray(t) ? t : []; }

/* ---------------- Quoting & encoding helpers ---------------- */

/** Quotes a string for IMAP. Throws on characters that cannot appear in a quoted string. */
export function quote(s: string): string {
  // eslint-disable-next-line no-control-regex
  if (/[\r\n\0]/.test(s)) throw new Error('invalid character in IMAP string');
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** IMAP search date, e.g. `1-Jan-2026` (UTC calendar day). */
export function imapDate(d: Date): string {
  return `${d.getUTCDate()}-${MONTHS[d.getUTCMonth()]}-${d.getUTCFullYear()}`;
}

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Modified UTF-7 (RFC 3501 §5.1.3) -> string. */
export function decodeMailboxName(s: string): string {
  return s.replace(/&([^-]*)-/g, (m, b: string) => {
    if (b === '') return '&';
    try {
      const bytes = b64ToBytes(b.replace(/,/g, '/'));
      let out = '';
      for (let i = 0; i + 1 < bytes.length; i += 2) out += String.fromCharCode((bytes[i]! << 8) | bytes[i + 1]!);
      return out;
    } catch { return m; }
  });
}

/** string -> modified UTF-7. */
export function encodeMailboxName(s: string): string {
  return s.replace(/&/g, '&-').replace(/[^\x20-\x7e]+/g, (run) => {
    const bytes = new Uint8Array(run.length * 2);
    for (let i = 0; i < run.length; i++) { bytes[i * 2] = run.charCodeAt(i) >> 8; bytes[i * 2 + 1] = run.charCodeAt(i) & 0xff; }
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    return `&${btoa(bin).replace(/=+$/, '').replace(/\//g, ',')}-`;
  });
}

/* ---------------- Session ---------------- */

type RawResponse =
  | { kind: 'cont' }
  | { kind: 'untagged'; u: Untagged }
  | { kind: 'tagged'; tag: string; status: 'OK' | 'NO' | 'BAD'; text: string };

export class ImapSession {
  readonly io: ByteIO;
  private tagN = 0;
  /** Set once a read failed or timed out: the stream position is unknown, so no further commands are safe. */
  broken = false;

  constructor(private readonly sock: SocketLike) { this.io = new ByteIO(sock); }

  private async readResponse(): Promise<RawResponse> {
    let line = await this.io.readLine();
    if (line[0] === '+') return { kind: 'cont' };
    if (line[0] === '*') {
      const parts: Part[] = [];
      const isStatus = /^\* (OK|NO|BAD|BYE|PREAUTH)\b/i.test(line);
      for (;;) {
        const m = isStatus ? null : /\{(\d+)\+?\}$/.exec(line);
        if (!m) { parts.push(line); break; }
        const n = Number(m[1]);
        if (n > MAX_LITERAL) throw new ConnectionClosedError('literal too large');
        parts.push(line.slice(0, m.index));
        parts.push(await this.io.readBytes(n));
        line = await this.io.readLine();
      }
      return { kind: 'untagged', u: new Untagged(parts) };
    }
    const m = /^(\S+) (OK|NO|BAD)\b ?(.*)$/i.exec(line);
    if (!m) throw new ConnectionClosedError('unexpected server line');
    return { kind: 'tagged', tag: m[1]!, status: m[2]!.toUpperCase() as 'OK' | 'NO' | 'BAD', text: m[3] ?? '' };
  }

  /** Reads responses until every tag in `want` has a result, or (untilCont) until a continuation request. */
  private async pump(want: Map<string, CommandResult | undefined>, sink: Untagged[], untilCont = false): Promise<'cont' | 'done'> {
    try {
      for (;;) {
        const r = await this.readResponse();
        if (r.kind === 'untagged') { sink.push(r.u); continue; }
        if (r.kind === 'cont') { if (untilCont) return 'cont'; continue; }
        if (want.has(r.tag)) want.set(r.tag, { status: r.status, text: r.text, untagged: sink });
        if ([...want.values()].every((v) => v !== undefined)) return 'done';
      }
    } catch (e) {
      this.broken = true;
      throw e;
    }
  }

  private nextTag(): string { return `A${String(++this.tagN).padStart(3, '0')}`; }

  /** Reads the server greeting. */
  async greeting(): Promise<void> {
    try {
      const r = await this.readResponse();
      if (r.kind !== 'untagged' || !/^\* (OK|PREAUTH)\b/i.test(r.u.text)) throw new ConnectionClosedError('bad greeting');
    } catch (e) { this.broken = true; throw e; }
  }

  /** Sends one command. Array items that are `Uint8Array` are sent as synchronising literals. */
  async command(parts: Part[]): Promise<CommandResult> {
    const tag = this.nextTag();
    const sink: Untagged[] = [];
    const want = new Map<string, CommandResult | undefined>([[tag, undefined]]);
    try {
      let out = `${tag} `;
      for (const p of parts) {
        if (typeof p === 'string') { out += p; continue; }
        await this.io.write(`${out}{${p.length}}\r\n`);
        out = '';
        const r = await this.pump(want, sink, true);
        if (r === 'done') return want.get(tag)!; // server refused before the literal
        await this.io.write(p);
      }
      await this.io.write(`${out}\r\n`);
    } catch (e) { this.broken = true; throw e; }
    await this.pump(want, sink);
    return want.get(tag)!;
  }

  /** Sends several literal-free commands back to back, then reads all replies. Untagged data is shared. */
  async pipeline(cmds: string[]): Promise<CommandResult[]> {
    const tags = cmds.map(() => this.nextTag());
    const sink: Untagged[] = [];
    const want = new Map<string, CommandResult | undefined>(tags.map((t) => [t, undefined]));
    try {
      await this.io.write(cmds.map((c, i) => `${tags[i]} ${c}\r\n`).join(''));
    } catch (e) { this.broken = true; throw e; }
    await this.pump(want, sink);
    return tags.map((t) => want.get(t)!);
  }

  /** Like `command`, but throws ImapCommandError unless the status is OK. */
  async run(parts: Part[]): Promise<CommandResult> {
    const r = await this.command(parts);
    if (r.status !== 'OK') throw new ImapCommandError(r.status, r.text);
    return r;
  }

  async login(user: string, pass: string): Promise<void> {
    let r: CommandResult;
    try {
      r = await this.command([`LOGIN ${quote(user)} ${quote(pass)}`]);
    } catch (e) {
      if (e instanceof Error && e.message === 'invalid character in IMAP string') throw new ImapAuthError();
      throw e;
    }
    if (r.status !== 'OK') throw new ImapAuthError();
  }

  /** Best-effort LOGOUT (bounded to 1.5 s) then closes the socket. */
  async close(): Promise<void> {
    if (!this.broken) {
      try { await withTimeout(this.command(['LOGOUT']), 1500); } catch { /* ignore */ }
    }
    try { await this.sock.close(); } catch { /* ignore */ }
  }
}

/* ---------------- Response interpreters ---------------- */

export interface ListEntry { path: string; name: string; flags: string[]; delimiter: string | null }

export function parseList(u: Untagged): ListEntry | null {
  const t = u.tokens;
  if (tokStr(t[0]).toUpperCase() !== 'LIST' && tokStr(t[0]).toUpperCase() !== 'LSUB') return null;
  const flags = tokList(t[1]).map((f) => tokStr(f));
  const delimiter = t[2] == null ? null : tokStr(t[2]);
  const path = decodeMailboxName(tokStr(t[3]));
  const name = delimiter ? path.split(delimiter).pop() || path : path;
  return { path, name, flags, delimiter };
}

export function parseStatus(u: Untagged): { path: string; messages?: number; unseen?: number } | null {
  const t = u.tokens;
  if (tokStr(t[0]).toUpperCase() !== 'STATUS') return null;
  const path = decodeMailboxName(tokStr(t[1]));
  const kv = tokList(t[2]);
  const out: { path: string; messages?: number; unseen?: number } = { path };
  for (let i = 0; i + 1 < kv.length; i += 2) {
    const k = tokStr(kv[i]).toUpperCase();
    const n = Number(tokStr(kv[i + 1]));
    if (k === 'MESSAGES') out.messages = n;
    else if (k === 'UNSEEN') out.unseen = n;
  }
  return out;
}

export interface FetchData { seq: number; fields: Map<string, Tok> }

/** Parses `* n FETCH (KEY value KEY value ...)`. Keys are upper-cased; `<partial>` suffixes are dropped. */
export function parseFetch(u: Untagged): FetchData | null {
  const t = u.tokens;
  if (tokStr(t[1]).toUpperCase() !== 'FETCH') return null;
  const items = tokList(t[2]);
  const fields = new Map<string, Tok>();
  for (let i = 0; i + 1 < items.length; i += 2) {
    fields.set(tokStr(items[i]).toUpperCase().replace(/<[^>]*>$/, '').replace('BODY.PEEK', 'BODY'), items[i + 1] ?? null);
  }
  return { seq: Number(tokStr(t[0])), fields };
}

export interface Addr { name: string; address: string }
export interface Envelope { date: string; subject: string; from: Addr[]; to: Addr[]; cc: Addr[]; messageId: string; inReplyTo: string }

function parseAddrs(t: Tok | undefined): Addr[] {
  const out: Addr[] = [];
  for (const a of tokList(t)) {
    const l = tokList(a);
    const mailbox = tokStr(l[2]);
    const host = tokStr(l[3]);
    if (!mailbox || !host) continue; // group start/end markers
    out.push({ name: decodeMimeWords(tokStr(l[0])).trim(), address: `${mailbox}@${host}` });
  }
  return out;
}

export function parseEnvelope(t: Tok | undefined): Envelope {
  const e = tokList(t);
  return {
    date: tokStr(e[0]),
    subject: decodeMimeWords(tokStr(e[1])),
    from: parseAddrs(e[2]),
    to: parseAddrs(e[5]),
    cc: parseAddrs(e[6]),
    inReplyTo: tokStr(e[8]),
    messageId: tokStr(e[9]),
  };
}

/** True if any body part carries a `Content-Disposition: attachment`. */
export function bodyStructureHasAttachment(t: Tok | undefined): boolean {
  if (!Array.isArray(t)) return false;
  if (t.length === 2 && typeof t[0] === 'string' && t[0].toLowerCase() === 'attachment' && (t[1] === null || Array.isArray(t[1]))) return true;
  return t.some((c) => bodyStructureHasAttachment(c));
}
