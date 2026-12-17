/* In-memory fake iCloud mail servers (IMAP on 993, SMTP on 587) wired to the client through TransformStream pairs.
 * No sockets, no network. `connect` has the same shape as the ConnectFn of src/worker/mail.ts. */

import type { ConnectFn } from '../../src/worker/imap.js';

const enc = new TextEncoder();
const dec = new TextDecoder();

export interface FakeMessage { uid: number; flags?: string[]; raw: string }
export interface FakeMailbox { flags?: string[]; messages: FakeMessage[] }

export interface FakeOptions {
  user?: string;
  pass?: string;
  mailboxes?: Record<string, FakeMailbox>;
  /** false: `UID MOVE` answers BAD (server without RFC 6851). Default true. */
  supportMove?: boolean;
  /** Never answers: `greeting` (no banner) or `search` (UID SEARCH hangs). */
  hang?: 'greeting' | 'search';
  /** SMTP: answer 553 to MAIL FROM. */
  smtpRejectFrom?: boolean;
  /** SMTP: addresses answered 550 at RCPT TO. */
  smtpRejectRcpt?: string[];
}

export interface SmtpSession {
  commands: string[];
  tlsActive: boolean;
  startTlsCalled: boolean;
  from?: string;
  rcpts: string[];
  /** DATA payload exactly as received on the wire (dot-stuffed, without the final ".CRLF"). */
  wireData?: string;
  /** DATA payload after removing dot-stuffing. */
  data?: string;
}

class ServerIO {
  private buf = new Uint8Array(0);
  constructor(private reader: ReadableStreamDefaultReader<Uint8Array>, private writer: WritableStreamDefaultWriter<Uint8Array>) {}
  private async fill(): Promise<boolean> {
    const { value, done } = await this.reader.read();
    if (done || !value) return false;
    const n = new Uint8Array(this.buf.length + value.length);
    n.set(this.buf); n.set(value, this.buf.length);
    this.buf = n;
    return true;
  }
  async readLine(): Promise<string | null> {
    for (;;) {
      for (let i = 0; i + 1 < this.buf.length; i++) {
        if (this.buf[i] === 13 && this.buf[i + 1] === 10) {
          const s = dec.decode(this.buf.subarray(0, i));
          this.buf = this.buf.slice(i + 2);
          return s;
        }
      }
      if (!(await this.fill())) return null;
    }
  }
  async readBytes(n: number): Promise<Uint8Array | null> {
    while (this.buf.length < n) if (!(await this.fill())) return null;
    const out = this.buf.slice(0, n);
    this.buf = this.buf.slice(n);
    return out;
  }
  async write(...parts: Array<string | Uint8Array>): Promise<void> {
    const bytes = parts.map((p) => (typeof p === 'string' ? enc.encode(p) : p));
    const out = new Uint8Array(bytes.reduce((a, b) => a + b.length, 0));
    let o = 0;
    for (const b of bytes) { out.set(b, o); o += b.length; }
    await this.writer.write(out);
  }
  async shutdown(): Promise<void> {
    try { await this.reader.cancel(); } catch { /* ignore */ }
    try { await this.writer.close(); } catch { /* ignore */ }
  }
}

/* ---------------- message helpers ---------------- */

function headerOf(raw: string, name: string): string | undefined {
  const head = raw.split(/\r?\n\r?\n/)[0]!.replace(/\r?\n[ \t]+/g, ' ');
  const m = new RegExp(`^${name}:[ \\t]*(.*)$`, 'im').exec(head);
  return m ? m[1]!.trim() : undefined;
}

function imapStr(v: string | undefined): Array<string | Uint8Array> {
  if (v === undefined || v === '') return ['NIL'];
  if (/[^\x20-\x7e]/.test(v)) { const b = enc.encode(v); return [`{${b.length}}\r\n`, b]; }
  return [`"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`];
}

function addrList(v: string | undefined): Array<string | Uint8Array> {
  if (!v) return ['NIL'];
  const out: Array<string | Uint8Array> = ['('];
  for (const part of v.split(/,(?![^<]*>)/)) {
    const m = /^\s*(?:"?([^"<]*?)"?\s*)?<([^>]+)>\s*$/.exec(part) ?? /^\s*()(\S+)\s*$/.exec(part);
    if (!m) continue;
    const [mailbox, host] = m[2]!.split('@');
    out.push('(', ...imapStr(m[1]?.trim() || undefined), ' NIL ', ...imapStr(mailbox), ' ', ...imapStr(host), ')');
  }
  out.push(')');
  return out;
}

function envelope(raw: string): Array<string | Uint8Array> {
  return [
    '(', ...imapStr(headerOf(raw, 'Date')), ' ', ...imapStr(headerOf(raw, 'Subject')), ' ',
    ...addrList(headerOf(raw, 'From')), ' ', ...addrList(headerOf(raw, 'From')), ' ', ...addrList(headerOf(raw, 'From')), ' ',
    ...addrList(headerOf(raw, 'To')), ' ', ...addrList(headerOf(raw, 'Cc')), ' NIL ',
    ...imapStr(headerOf(raw, 'In-Reply-To')), ' ', ...imapStr(headerOf(raw, 'Message-ID')), ')',
  ];
}

function bodyStructure(raw: string): string {
  const text = '("TEXT" "PLAIN" ("CHARSET" "utf-8") NIL NIL "7BIT" 10 1)';
  if (/^Content-Disposition:\s*attachment/im.test(raw)) {
    return `(${text} ("APPLICATION" "PDF" ("NAME" "a.pdf") NIL NIL "BASE64" 100 NIL ("ATTACHMENT" ("FILENAME" "a.pdf")) NIL) "MIXED")`;
  }
  return text;
}

function unquote(s: string): string { return s.replace(/^"|"$/g, '').replace(/\\(["\\])/g, '$1'); }

/* ---------------- the fake ---------------- */

export class FakeIcloud {
  readonly mailboxes: Record<string, FakeMailbox>;
  /** Every IMAP command line as received (literals shown inline as «text»). */
  readonly imapLog: string[] = [];
  readonly appended: Array<{ mailbox: string; flags: string; data: string }> = [];
  readonly smtp: SmtpSession[] = [];
  /** Hosts:ports requested through connect(). */
  readonly connects: string[] = [];
  opened = 0;
  closed = 0;

  constructor(private readonly opts: FakeOptions = {}) {
    this.mailboxes = opts.mailboxes ?? {};
  }

  get user() { return this.opts.user ?? 'user@icloud.com'; }
  get pass() { return this.opts.pass ?? 'abcd-efgh-ijkl-mnop'; }

  readonly connect: ConnectFn = async (host, port, mode) => {
    this.connects.push(`${host}:${port}:${mode}`);
    if (!((host === 'imap.mail.me.com' && port === 993 && mode === 'tls') || (host === 'smtp.mail.me.com' && port === 587 && mode === 'starttls'))) {
      throw new Error('connection refused');
    }
    const strat = { highWaterMark: 1000 };
    const c2s = new TransformStream<Uint8Array, Uint8Array>({}, strat, strat);
    const s2c = new TransformStream<Uint8Array, Uint8Array>({}, strat, strat);
    const io = new ServerIO(c2s.readable.getReader(), s2c.writable.getWriter());
    this.opened++;
    let sess: SmtpSession | undefined;
    if (port === 587) { sess = { commands: [], tlsActive: false, startTlsCalled: false, rcpts: [] }; this.smtp.push(sess); }
    const run = port === 993 ? this.imapLoop(io) : this.smtpLoop(io, sess!);
    run.catch(() => { /* connection torn down */ });
    return {
      readable: s2c.readable,
      writable: c2s.writable,
      startTls: async () => { sess!.startTlsCalled = true; return { readable: s2c.readable, writable: c2s.writable }; },
      close: async () => { this.closed++; await io.shutdown(); },
    };
  };

  /* ---- IMAP ---- */

  private nextUid(mb: FakeMailbox): number { return mb.messages.reduce((a, m) => Math.max(a, m.uid), 0) + 1; }

  private async imapLoop(io: ServerIO): Promise<void> {
    if (this.opts.hang === 'greeting') return new Promise(() => { /* never */ });
    await io.write('* OK [CAPABILITY IMAP4rev1 UIDPLUS] fake ready\r\n');
    let selected: string | undefined;
    let writable = false;
    let authed = false;
    for (;;) {
      let text = await io.readLine();
      if (text === null) return;
      const lits: Uint8Array[] = [];
      for (let m = /\{(\d+)\}$/.exec(text); m; m = /\{(\d+)\}$/.exec(text)) {
        await io.write('+ go ahead\r\n');
        const bytes = await io.readBytes(Number(m[1]));
        if (!bytes) return;
        lits.push(bytes);
        const rest = await io.readLine();
        if (rest === null) return;
        text = text.slice(0, m.index) + `«${dec.decode(bytes)}»` + rest;
      }
      const loggable = /^\S+ LOGIN /i.test(text) ? text.replace(/LOGIN .*/i, 'LOGIN <redacted>') : text;
      this.imapLog.push(loggable);
      const m = /^(\S+) (\S+)(?: ([\s\S]*))?$/.exec(text);
      if (!m) { await io.write('* BAD parse\r\n'); continue; }
      const tag = m[1]!;
      let cmd = m[2]!.toUpperCase();
      let args = m[3] ?? '';
      if (cmd === 'UID') { const mm = /^(\S+)(?: ([\s\S]*))?$/.exec(args)!; cmd = `UID ${mm[1]!.toUpperCase()}`; args = mm[2] ?? ''; }
      const ok = (extra = 'completed') => io.write(`${tag} OK ${extra}\r\n`);
      const mbOf = (name: string) => this.mailboxes[name];
      if (cmd !== 'LOGIN' && cmd !== 'CAPABILITY' && cmd !== 'LOGOUT' && !authed) { await io.write(`${tag} BAD login first\r\n`); continue; }

      switch (cmd) {
        case 'CAPABILITY': await io.write('* CAPABILITY IMAP4rev1 UIDPLUS\r\n'); await ok(); break;
        case 'LOGIN': {
          const q = [...args.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((x) => unquote(`"${x[1]}"`));
          if (q[0] === this.user && q[1] === this.pass) { authed = true; await ok('LOGIN completed'); }
          else await io.write(`${tag} NO [AUTHENTICATIONFAILED] Authentication failed\r\n`);
          break;
        }
        case 'LIST': {
          for (const [name, box] of Object.entries(this.mailboxes)) await io.write(`* LIST (${(box.flags ?? []).join(' ')}) "/" "${name}"\r\n`);
          await ok('LIST completed');
          break;
        }
        case 'STATUS': {
          const name = unquote(/^("(?:[^"\\]|\\.)*")/.exec(args)![1]!);
          const box = mbOf(name);
          if (!box) { await io.write(`${tag} NO no such mailbox\r\n`); break; }
          const unseen = box.messages.filter((x) => !(x.flags ?? []).includes('\\Seen')).length;
          await io.write(`* STATUS "${name}" (MESSAGES ${box.messages.length} UNSEEN ${unseen})\r\n`);
          await ok();
          break;
        }
        case 'EXAMINE':
        case 'SELECT': {
          const name = unquote(args.trim());
          const box = mbOf(name);
          if (!box) { await io.write(`${tag} NO [NONEXISTENT] Mailbox does not exist\r\n`); break; }
          selected = name; writable = cmd === 'SELECT';
          await io.write(`* ${box.messages.length} EXISTS\r\n`);
          await ok(writable ? '[READ-WRITE] done' : '[READ-ONLY] done');
          break;
        }
        case 'UID SEARCH': {
          if (this.opts.hang === 'search') return new Promise(() => { /* never */ });
          const box = selected ? mbOf(selected) : undefined;
          if (!box) { await io.write(`${tag} BAD no mailbox selected\r\n`); break; }
          const crit = args.replace(/^CHARSET \S+ /i, '');
          const hits = box.messages.filter((x) => matches(x, crit)).map((x) => x.uid);
          await io.write(`* SEARCH${hits.length ? ' ' + hits.join(' ') : ''}\r\n`);
          await ok('SEARCH completed');
          break;
        }
        case 'UID FETCH': {
          const box = selected ? mbOf(selected) : undefined;
          if (!box) { await io.write(`${tag} BAD no mailbox selected\r\n`); break; }
          const set = new Set(args.split(' ')[0]!.split(',').map(Number));
          for (let i = 0; i < box.messages.length; i++) {
            const msg = box.messages[i]!;
            if (!set.has(msg.uid)) continue;
            const flags = msg.flags ?? (msg.flags = []);
            const wantsBody = /BODY(\.PEEK)?\[\]/i.exec(args);
            const parts: Array<string | Uint8Array> = [`* ${i + 1} FETCH (UID ${msg.uid}`];
            if (wantsBody && !/PEEK/i.test(wantsBody[0]) && writable && !flags.includes('\\Seen')) flags.push('\\Seen');
            if (/\bFLAGS\b/i.test(args) || (wantsBody && !/PEEK/i.test(wantsBody[0]))) parts.push(` FLAGS (${flags.join(' ')})`);
            if (/\bENVELOPE\b/i.test(args)) parts.push(' ENVELOPE ', ...envelope(msg.raw));
            if (/\bBODYSTRUCTURE\b/i.test(args)) parts.push(` BODYSTRUCTURE ${bodyStructure(msg.raw)}`);
            if (wantsBody) {
              let bytes = enc.encode(msg.raw);
              const part = /BODY(?:\.PEEK)?\[\]<0\.(\d+)>/i.exec(args);
              if (part) bytes = bytes.slice(0, Number(part[1]));
              parts.push(` BODY[]${part ? '<0>' : ''} {${bytes.length}}\r\n`, bytes);
            }
            parts.push(')\r\n');
            await io.write(...parts);
          }
          await ok('FETCH completed');
          break;
        }
        case 'UID STORE': {
          const box = selected ? mbOf(selected) : undefined;
          const sm = /^(\d+) ([+-])FLAGS(\.SILENT)? \(([^)]*)\)$/i.exec(args);
          if (!box || !sm || !writable) { await io.write(`${tag} NO cannot store\r\n`); break; }
          const msg = box.messages.find((x) => x.uid === Number(sm[1]));
          if (msg) {
            const set = new Set(msg.flags ?? []);
            for (const f of sm[4]!.split(' ').filter(Boolean)) { if (sm[2] === '+') set.add(f); else set.delete(f); }
            msg.flags = [...set];
            if (!sm[3]) await io.write(`* ${box.messages.indexOf(msg) + 1} FETCH (UID ${msg.uid} FLAGS (${msg.flags.join(' ')}))\r\n`);
          }
          await ok('STORE completed');
          break;
        }
        case 'UID MOVE':
        case 'UID COPY': {
          if (cmd === 'UID MOVE' && this.opts.supportMove === false) { await io.write(`${tag} BAD Unknown command MOVE\r\n`); break; }
          const box = selected ? mbOf(selected) : undefined;
          const mm = /^(\d+) (".*")$/.exec(args);
          const dest = mm ? mbOf(unquote(mm[2]!)) : undefined;
          const msg = box && mm ? box.messages.find((x) => x.uid === Number(mm[1])) : undefined;
          if (!box || !dest || !msg) { await io.write(`${tag} NO [TRYCREATE] cannot copy\r\n`); break; }
          const newUid = this.nextUid(dest);
          dest.messages.push({ uid: newUid, flags: [...(msg.flags ?? [])], raw: msg.raw });
          if (cmd === 'UID MOVE') {
            box.messages.splice(box.messages.indexOf(msg), 1);
            await io.write(`* OK [COPYUID 1 ${msg.uid} ${newUid}] moved\r\n`);
            await ok('MOVE completed');
          } else {
            await ok(`[COPYUID 1 ${msg.uid} ${newUid}] COPY completed`);
          }
          break;
        }
        case 'UID EXPUNGE': {
          const box = selected ? mbOf(selected) : undefined;
          if (!box || !writable) { await io.write(`${tag} NO cannot expunge\r\n`); break; }
          const uid = Number(args);
          const idx = box.messages.findIndex((x) => x.uid === uid && (x.flags ?? []).includes('\\Deleted'));
          if (idx >= 0) { box.messages.splice(idx, 1); await io.write(`* ${idx + 1} EXPUNGE\r\n`); }
          await ok('EXPUNGE completed');
          break;
        }
        case 'APPEND': {
          const am = /^"((?:[^"\\]|\\.)*)" \(([^)]*)\) «([\s\S]*)»$/.exec(args);
          const box = am ? mbOf(am[1]!) : undefined;
          if (!am || !box) { await io.write(`${tag} NO [TRYCREATE] no such mailbox\r\n`); break; }
          const data = dec.decode(lits[0]!);
          const uid = this.nextUid(box);
          box.messages.push({ uid, flags: am[2]!.split(' ').filter(Boolean), raw: data });
          this.appended.push({ mailbox: am[1]!, flags: am[2]!, data });
          await ok(`[APPENDUID 1 ${uid}] APPEND completed`);
          break;
        }
        case 'LOGOUT':
          await io.write('* BYE bye\r\n');
          await ok('LOGOUT completed');
          return;
        default:
          await io.write(`${tag} BAD unknown command\r\n`);
      }
    }
  }

  /* ---- SMTP ---- */

  private async smtpLoop(io: ServerIO, s: SmtpSession): Promise<void> {
    await io.write('220 smtp.fake ESMTP\r\n');
    let authed = false;
    let loginStep = 0;
    for (;;) {
      const line = await io.readLine();
      if (line === null) return;
      const isAuthArg = /^AUTH /i.test(line) || loginStep > 0;
      s.commands.push(isAuthArg && loginStep === 0 ? line.replace(/^(AUTH \w+).*/i, '$1 <redacted>') : loginStep > 0 ? '<redacted>' : line);
      if (loginStep === 1) { loginStep = 2; await io.write('334 UGFzc3dvcmQ6\r\n'); continue; }
      if (loginStep === 2) { loginStep = 0; await io.write('235 ok\r\n'); authed = true; continue; }
      const up = line.toUpperCase();
      if (up.startsWith('EHLO')) {
        await io.write(s.tlsActive ? '250-smtp.fake\r\n250-AUTH PLAIN LOGIN\r\n250 8BITMIME\r\n' : '250-smtp.fake\r\n250 STARTTLS\r\n');
      } else if (up === 'STARTTLS') {
        s.tlsActive = true;
        await io.write('220 Ready to start TLS\r\n');
      } else if (up.startsWith('AUTH PLAIN')) {
        if (!s.tlsActive) { await io.write('530 Must issue STARTTLS first\r\n'); continue; }
        const [, u, p] = dec.decode(Uint8Array.from(atob(line.split(' ')[2] ?? ''), (c) => c.charCodeAt(0))).split('\0');
        if (u === this.user && p === this.pass) { authed = true; await io.write('235 2.7.0 Authentication successful\r\n'); }
        else await io.write('535 5.7.8 Authentication credentials invalid\r\n');
      } else if (up === 'AUTH LOGIN') {
        loginStep = 1;
        await io.write('334 VXNlcm5hbWU6\r\n');
      } else if (up.startsWith('MAIL FROM:')) {
        if (!authed) { await io.write('530 auth required\r\n'); continue; }
        if (this.opts.smtpRejectFrom) { await io.write('553 5.7.1 Sender address rejected\r\n'); continue; }
        s.from = /<([^>]*)>/.exec(line)![1]!;
        await io.write('250 ok\r\n');
      } else if (up.startsWith('RCPT TO:')) {
        const to = /<([^>]*)>/.exec(line)![1]!;
        if (this.opts.smtpRejectRcpt?.includes(to)) { await io.write('550 5.1.1 no such user\r\n'); continue; }
        s.rcpts.push(to);
        await io.write('250 ok\r\n');
      } else if (up === 'DATA') {
        await io.write('354 go\r\n');
        const lines: string[] = [];
        for (;;) {
          const l = await io.readLine();
          if (l === null) return;
          if (l === '.') break;
          lines.push(l);
        }
        s.wireData = lines.join('\r\n') + '\r\n';
        s.data = lines.map((l) => (l.startsWith('..') ? l.slice(1) : l)).join('\r\n') + '\r\n';
        await io.write('250 2.0.0 queued\r\n');
      } else if (up === 'QUIT') {
        await io.write('221 bye\r\n');
        return;
      } else {
        await io.write('502 not implemented\r\n');
      }
    }
  }
}

/** Evaluates the subset of IMAP SEARCH keys the client emits. */
function matches(msg: FakeMessage, crit: string): boolean {
  const toks = [...crit.matchAll(/«([\s\S]*?)»|"((?:[^"\\]|\\.)*)"|(\S+)/g)].map((m) => ({ lit: m[1], q: m[2], a: m[3] }));
  const val = (t?: { lit?: string; q?: string; a?: string }) => (t?.lit ?? (t?.q !== undefined ? unquote(`"${t.q}"`) : t?.a) ?? '').toLowerCase();
  const body = (msg.raw.split(/\r?\n\r?\n/).slice(1).join('\n')).toLowerCase();
  for (let i = 0; i < toks.length; i++) {
    const k = (toks[i]!.a ?? '').toUpperCase();
    if (k === 'ALL') continue;
    if (k === 'UNSEEN') { if ((msg.flags ?? []).includes('\\Seen')) return false; continue; }
    if (k === 'SINCE' || k === 'BEFORE') { i++; continue; }
    if (k === 'BODY') { if (!body.includes(val(toks[++i]))) return false; continue; }
    if (k === 'FROM' || k === 'TO' || k === 'SUBJECT') {
      const h = (headerOf(msg.raw, k[0] + k.slice(1).toLowerCase()) ?? '').toLowerCase();
      if (!h.includes(val(toks[++i]))) return false;
      continue;
    }
  }
  return true;
}
