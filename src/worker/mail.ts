/* iCloud MailService for Cloudflare Workers (workerd). Talks IMAP/SMTP over the `cloudflare:sockets` TCP API
 * through src/worker/imap.ts and src/worker/smtp.ts. One connection per tool call, always closed in `finally`.
 * Deliberately does not import ../mail.ts (that module pulls in imapflow/nodemailer/mailparser). */

import PostalMime from 'postal-mime';
import {
  UserError,
  type Creds,
  type MailAttachment,
  type MailFolder,
  type MailMessage,
  type MailSearchQuery,
  type MailService,
  type MailSummary,
  type OutgoingMail,
} from '../types.js';
import {
  ConnectionClosedError,
  ImapAuthError,
  ImapCommandError,
  ImapSession,
  TimeoutError,
  bodyStructureHasAttachment,
  encodeMailboxName,
  imapDate,
  parseEnvelope,
  parseFetch,
  parseList,
  parseStatus,
  quote,
  tokList,
  tokStr,
  withTimeout,
  type ConnectFn,
  type Envelope,
  type ListEntry,
  type SocketLike,
} from './imap.js';
import { buildMessage, htmlToText, isValidAddress } from './mime.js';
import { SmtpError, smtpSubmit } from './smtp.js';

export type { ConnectFn, SocketLike } from './imap.js';

const IMAP_HOST = 'imap.mail.me.com';
const IMAP_PORT = 993;
const SMTP_HOST = 'smtp.mail.me.com';
const SMTP_PORT = 587;
const CONNECT_TIMEOUT_MS = 10_000;
const CALL_TIMEOUT_MS = 25_000;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const DEFAULT_MAX_CHARS = 20_000;
/** Only the first MiB of a message is fetched and parsed: bounds CPU time and memory inside a Worker. */
const READ_MAX_BYTES = 1024 * 1024;
const MAX_STATUS_FOLDERS = 60;

const AUTH_MSG = 'Apple rejected these credentials for iCloud Mail. Use an app-specific password, not your Apple ID password. If your Apple ID is not an @icloud.com / @me.com address, iCloud Mail is probably not enabled for it (calendar and contacts can still work).';
const SEND_FROM_MSG = 'iCloud only sends from an iCloud address or alias; set ICLOUD_SEND_FROM';
const SPECIAL_USE = new Set(['\\Drafts', '\\Sent', '\\Trash', '\\Junk', '\\Archive', '\\All', '\\Flagged']);

const utf8 = new TextEncoder();

export interface WorkerMailOptions {
  /** Transport factory. Defaults to `cloudflare:sockets` (loaded lazily, so this module also loads under Node). */
  connect?: ConnectFn;
  /** Envelope/header sender. Defaults to the Apple ID. */
  sendFrom?: string;
  /** Overrides, mainly for tests. */
  connectTimeoutMs?: number;
  callTimeoutMs?: number;
}

/* ---------------- Default transport ---------------- */

export const defaultConnect: ConnectFn = async (host, port, mode) => {
  const { connect } = await import('cloudflare:sockets');
  let socket = connect({ hostname: host, port }, { secureTransport: mode === 'tls' ? 'on' : 'starttls', allowHalfOpen: false });
  await socket.opened;
  return {
    get readable() { return socket.readable; },
    get writable() { return socket.writable; },
    async startTls() {
      socket = socket.startTls({ expectedServerHostname: host });
      return { readable: socket.readable, writable: socket.writable };
    },
    close: async () => { await socket.close(); },
  };
};

/* ---------------- Pure helpers (exported for tests) ---------------- */

function formatAddress(a: { name?: string; address?: string } | undefined | null): string {
  if (!a) return '';
  const addr = a.address ?? '';
  const name = (a.name ?? '').trim();
  if (!name) return addr;
  if (!addr) return name;
  return `${name} <${addr}>`;
}

export function clampLimit(limit?: number): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(1, Math.floor(limit)));
}

function parseDate(label: string, v: string): Date {
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new UserError(`Invalid date for ${label}: ${v.slice(0, 40)}`);
  return d;
}

type Part = string | Uint8Array;

/** Builds the argument list of `UID SEARCH` (string parts and UTF-8 literals). Exported for tests. */
export function buildSearchParts(q: MailSearchQuery): Part[] {
  const crit: Part[] = [];
  let charset = false;
  const add = (s: string) => {
    const last = crit.length - 1;
    if (last >= 0 && typeof crit[last] === 'string') crit[last] = (crit[last] as string) + s;
    else crit.push(s);
  };
  const addStr = (key: string, v: string) => {
    add(`${crit.length ? ' ' : ''}${key} `);
    if (/^[\x20-\x7e]*$/.test(v)) add(quote(v));
    else { charset = true; crit.push(utf8.encode(v)); }
  };
  const sep = () => (crit.length ? ' ' : '');
  if (q.from) addStr('FROM', q.from);
  if (q.to) addStr('TO', q.to);
  if (q.subject) addStr('SUBJECT', q.subject);
  if (q.text) addStr('BODY', q.text);
  if (q.since) add(`${sep()}SINCE ${imapDate(parseDate('since', q.since))}`);
  if (q.before) add(`${sep()}BEFORE ${imapDate(parseDate('before', q.before))}`);
  if (q.unseenOnly) add(`${sep()}UNSEEN`);
  if (crit.length === 0) add('ALL');
  const head = `UID SEARCH ${charset ? 'CHARSET UTF-8 ' : ''}`;
  const first = crit[0];
  if (typeof first === 'string') { crit[0] = head + first; return crit; }
  return [head, ...crit];
}

function scrub(s: string, creds?: Creds): string {
  let out = s;
  if (creds?.appPassword) out = out.split(creds.appPassword).join('***');
  return out;
}

/** Maps any error to a short UserError that never contains credentials. */
export function mapError(err: unknown, creds?: Creds): UserError {
  if (err instanceof UserError) return err;
  let msg: string;
  if (err instanceof ImapAuthError) msg = AUTH_MSG;
  else if (err instanceof TimeoutError) msg = 'Timed out talking to iCloud Mail.';
  else if (err instanceof ConnectionClosedError) msg = 'Could not reach iCloud Mail.';
  else if (err instanceof ImapCommandError) msg = `iCloud Mail error: ${err.serverText.replace(/\[[^\]]*\]\s*/g, '').trim() || err.status}`;
  else if (err instanceof Error && /connect|network|socket|refused|reset|dns/i.test(err.message)) msg = 'Could not reach iCloud Mail.';
  else msg = 'iCloud Mail request failed.';
  return new UserError(scrub(msg.slice(0, 300), creds));
}

export function mapSmtpError(err: unknown, creds?: Creds): UserError {
  if (err instanceof UserError) return err;
  let msg: string;
  if (err instanceof SmtpError) {
    if (err.stage === 'auth' || err.code === 535) msg = 'Apple rejected these credentials. Use an app-specific password, not your Apple ID password.';
    else if (err.stage === 'rcpt') msg = `iCloud rejected the recipient address${err.rejected.length > 1 ? 'es' : ''}: ${err.rejected.join(', ').slice(0, 200)}`;
    else if (err.code === 550 || err.code === 553) msg = SEND_FROM_MSG;
    else msg = `iCloud SMTP send failed (${err.code || 'no STARTTLS'} at ${err.stage}).`;
  } else if (err instanceof TimeoutError) msg = 'Timed out talking to iCloud SMTP.';
  else if (err instanceof ConnectionClosedError) msg = 'Could not reach iCloud SMTP.';
  else msg = 'iCloud SMTP send failed.';
  return new UserError(scrub(msg, creds));
}

/* ---------------- Connection plumbing ---------------- */

interface Ctx {
  creds: Creds;
  connect: ConnectFn;
  connectMs: number;
  callMs: number;
  sendFrom?: string;
}

interface Handle {
  sock: SocketLike;
  closer?: () => Promise<void>;
  onTimeout?: () => void;
}

/** Opens a socket (bounded by connectMs), runs fn (bounded by callMs) and always closes in `finally`. */
async function withSocket<T>(ctx: Ctx, host: string, port: number, mode: 'tls' | 'starttls', fn: (h: Handle) => Promise<T>): Promise<T> {
  const sockP = ctx.connect(host, port, mode);
  sockP.catch(() => { /* surfaced through withTimeout below */ });
  let h: Handle | undefined;
  try {
    const work = (async () => {
      const sock = await withTimeout(sockP, ctx.connectMs);
      h = { sock };
      return fn(h);
    })();
    return await withTimeout(work, ctx.callMs);
  } catch (e) {
    if (e instanceof TimeoutError) h?.onTimeout?.();
    throw e;
  } finally {
    if (h?.closer) await h.closer();
    else if (h) { try { await h.sock.close(); } catch { /* ignore */ } }
    else sockP.then((s) => s.close()).catch(() => { /* ignore */ });
  }
}

async function withImap<T>(ctx: Ctx, fn: (s: ImapSession) => Promise<T>): Promise<T> {
  try {
    return await withSocket(ctx, IMAP_HOST, IMAP_PORT, 'tls', async (h) => {
      const session = new ImapSession(h.sock);
      h.closer = () => session.close();
      h.onTimeout = () => { session.broken = true; };
      await withTimeout(session.greeting(), ctx.connectMs);
      await session.login(ctx.creds.appleId, ctx.creds.appPassword);
      return fn(session);
    });
  } catch (err) {
    throw mapError(err, ctx.creds);
  }
}

function mb(path: string): string {
  if (!path) throw new UserError('Folder name is required.');
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(path)) throw new UserError('Invalid folder name.');
  try { return quote(encodeMailboxName(path)); } catch { throw new UserError('Invalid folder name.'); }
}

function assertUid(uid: number): void {
  if (!Number.isInteger(uid) || uid <= 0) throw new UserError('Invalid message uid.');
}

async function listAll(s: ImapSession): Promise<ListEntry[]> {
  const r = await s.run(['LIST "" "*"']);
  return r.untagged.map(parseList).filter((e): e is ListEntry => e !== null);
}

function specialUseOf(e: ListEntry): string | undefined {
  if (e.path.toUpperCase() === 'INBOX') return '\\Inbox';
  return e.flags.find((f) => SPECIAL_USE.has(f));
}

async function findSpecial(s: ImapSession, use: string, fallback: string): Promise<string> {
  const entries = await listAll(s);
  return entries.find((e) => e.flags.includes(use))?.path ?? fallback;
}

function toSummary(folder: string, uid: number, env: Envelope, flags: string[], hasAttachments: boolean): MailSummary {
  const d = env.date ? new Date(env.date) : undefined;
  return {
    folder,
    uid,
    subject: env.subject,
    from: env.from.map(formatAddress).filter(Boolean).join(', '),
    to: env.to.map(formatAddress).filter(Boolean),
    date: d && !Number.isNaN(d.getTime()) ? d.toISOString() : '',
    seen: flags.includes('\\Seen'),
    flagged: flags.includes('\\Flagged'),
    hasAttachments,
  };
}

function flagsOf(t: unknown): string[] {
  return tokList(t as never).map((f) => tokStr(f));
}

/* ---------------- Service ---------------- */

export function createWorkerMailService(creds: Creds, opts: WorkerMailOptions = {}): MailService {
  const ctx: Ctx = {
    creds,
    connect: opts.connect ?? defaultConnect,
    connectMs: opts.connectTimeoutMs ?? CONNECT_TIMEOUT_MS,
    callMs: opts.callTimeoutMs ?? CALL_TIMEOUT_MS,
    sendFrom: opts.sendFrom?.trim() || undefined,
  };
  const fromAddress = () => ctx.sendFrom ?? creds.appleId;

  async function appendTo(s: ImapSession, folder: string, flags: string, raw: string): Promise<number | undefined> {
    const r = await s.run([`APPEND ${mb(folder)} (${flags}) `, utf8.encode(raw)]);
    const m = /APPENDUID \d+ (\d+)/i.exec(r.text) ?? r.untagged.map((u) => /APPENDUID \d+ (\d+)/i.exec(u.text)).find(Boolean);
    return m ? Number(m[1]) : undefined;
  }

  return {
    async listFolders(): Promise<MailFolder[]> {
      return withImap(ctx, async (s) => {
        const entries = await listAll(s);
        const selectable = entries.filter((e) => !e.flags.some((f) => /^\\(noselect|nonexistent)$/i.test(f)));
        const statuses = new Map<string, { messages?: number; unseen?: number }>();
        const toQuery = selectable.slice(0, MAX_STATUS_FOLDERS);
        if (toQuery.length) {
          const results = await s.pipeline(toQuery.map((e) => `STATUS ${mb(e.path)} (MESSAGES UNSEEN)`));
          for (const u of results[0]!.untagged) {
            const st = parseStatus(u);
            if (st) statuses.set(st.path, st);
          }
        }
        return entries.map((e): MailFolder => {
          const st = statuses.get(e.path);
          const use = specialUseOf(e);
          return {
            path: e.path,
            name: e.name,
            ...(use ? { specialUse: use } : {}),
            ...(st?.messages !== undefined ? { messages: st.messages } : {}),
            ...(st?.unseen !== undefined ? { unseen: st.unseen } : {}),
          };
        });
      });
    },

    async search(q: MailSearchQuery): Promise<MailSummary[]> {
      const folder = q.folder || 'INBOX';
      const limit = clampLimit(q.limit);
      const searchParts = buildSearchParts(q);
      mb(folder);
      return withImap(ctx, async (s) => {
        await s.run([`EXAMINE ${mb(folder)}`]); // read-only: the server cannot set \Seen
        const found = await s.run(searchParts);
        const uids: number[] = [];
        for (const u of found.untagged) {
          const m = /^\* SEARCH\b(.*)$/i.exec(u.text);
          if (m) for (const n of m[1]!.trim().split(/\s+/)) if (/^\d+$/.test(n)) uids.push(Number(n));
        }
        if (uids.length === 0) return [];
        const top = [...new Set(uids)].sort((a, b) => b - a).slice(0, limit);
        const fetched = await s.run([`UID FETCH ${top.join(',')} (UID ENVELOPE FLAGS BODYSTRUCTURE)`]);
        const out: MailSummary[] = [];
        for (const u of fetched.untagged) {
          const f = parseFetch(u);
          if (!f) continue;
          const uid = Number(tokStr(f.fields.get('UID')));
          if (!uid) continue;
          out.push(toSummary(folder, uid, parseEnvelope(f.fields.get('ENVELOPE')), flagsOf(f.fields.get('FLAGS')), bodyStructureHasAttachment(f.fields.get('BODYSTRUCTURE'))));
        }
        return out.sort((a, b) => b.uid - a.uid);
      });
    },

    async read(folder: string, uid: number, maxChars?: number): Promise<MailMessage> {
      assertUid(uid);
      mb(folder);
      const max = maxChars && maxChars > 0 ? Math.floor(maxChars) : DEFAULT_MAX_CHARS;
      const { env, flags, source } = await withImap(ctx, async (s) => {
        // EXAMINE + BODY.PEEK: two independent guards against setting \Seen.
        await s.run([`EXAMINE ${mb(folder)}`]);
        const r = await s.run([`UID FETCH ${uid} (UID FLAGS ENVELOPE BODY.PEEK[]<0.${READ_MAX_BYTES}>)`]);
        for (const u of r.untagged) {
          const f = parseFetch(u);
          if (!f || Number(tokStr(f.fields.get('UID'))) !== uid) continue;
          const body = f.fields.get('BODY[]');
          const source = body instanceof Uint8Array ? body : utf8.encode(tokStr(body));
          return { env: parseEnvelope(f.fields.get('ENVELOPE')), flags: flagsOf(f.fields.get('FLAGS')), source };
        }
        throw new UserError(`Message ${uid} not found in ${folder}.`);
      });
      // Parsed outside the connection (CPU only, one message).
      let parsed;
      try {
        parsed = await PostalMime.parse(source, { attachmentEncoding: 'arraybuffer' });
      } catch {
        throw new UserError('Could not parse this message.');
      }
      const full = parsed.text && parsed.text.trim() ? parsed.text : parsed.html ? htmlToText(parsed.html) : '';
      const truncated = full.length > max;
      const attachments: MailAttachment[] = (parsed.attachments ?? []).map((a) => ({
        filename: a.filename ?? '(unnamed)',
        contentType: a.mimeType,
        size: typeof a.content === 'string' ? a.content.length : a.content.byteLength,
      }));
      const base = toSummary(folder, uid, env, flags, attachments.length > 0);
      if (!base.subject && parsed.subject) base.subject = parsed.subject;
      const cc = (parsed.cc ?? []).flatMap((a) => (a.group ? a.group : [a])).map((a) => formatAddress({ name: a.name, address: a.address })).filter(Boolean);
      return {
        ...base,
        cc,
        ...(parsed.messageId ? { messageId: parsed.messageId } : env.messageId ? { messageId: env.messageId } : {}),
        text: truncated ? full.slice(0, max) : full,
        truncated,
        attachments,
      };
    },

    async setSeen(folder: string, uid: number, seen: boolean): Promise<void> {
      assertUid(uid);
      mb(folder);
      await withImap(ctx, async (s) => {
        await s.run([`SELECT ${mb(folder)}`]);
        await s.run([`UID STORE ${uid} ${seen ? '+' : '-'}FLAGS (\\Seen)`]);
      });
    },

    async move(folder: string, uid: number, destination: string): Promise<{ folder: string; uid?: number }> {
      assertUid(uid);
      mb(folder); mb(destination);
      return withImap(ctx, async (s) => {
        const boxes = await listAll(s);
        if (!boxes.some((b) => b.path === destination)) {
          const sample = boxes.slice(0, 8).map((b) => b.path).join(', ');
          throw new UserError(`Destination folder "${destination}" does not exist. Valid folders include: ${sample}.`);
        }
        await s.run([`SELECT ${mb(folder)}`]);
        const copyUid = (r: { text: string; untagged: { text: string }[] }): number | undefined => {
          const re = /COPYUID \d+ [\d:,]+ (\d+)\]?/i;
          const m = re.exec(r.text) ?? r.untagged.map((u) => re.exec(u.text)).find(Boolean);
          return m ? Number(m[1]) : undefined;
        };
        const mv = await s.command([`UID MOVE ${uid} ${mb(destination)}`]);
        let newUid: number | undefined;
        if (mv.status === 'OK') {
          newUid = copyUid(mv);
        } else {
          // Server without MOVE (RFC 6851): COPY + \Deleted + UID EXPUNGE.
          const cp = await s.run([`UID COPY ${uid} ${mb(destination)}`]);
          newUid = copyUid(cp);
          await s.run([`UID STORE ${uid} +FLAGS.SILENT (\\Deleted)`]);
          const ex = await s.command([`UID EXPUNGE ${uid}`]);
          if (ex.status !== 'OK') throw new UserError('The message was copied, but it could not be removed from the original folder.');
        }
        return { folder: destination, ...(newUid !== undefined ? { uid: newUid } : {}) };
      });
    },

    async createDraft(m: OutgoingMail): Promise<{ folder: string; uid?: number }> {
      const { raw } = buildMessage(fromAddress(), m);
      return withImap(ctx, async (s) => {
        const folder = await findSpecial(s, '\\Drafts', 'Drafts');
        const uid = await appendTo(s, folder, '\\Draft \\Seen', raw);
        return { folder, ...(uid !== undefined ? { uid } : {}) };
      });
    },

    async send(m: OutgoingMail): Promise<{ messageId: string; accepted: string[] }> {
      const from = fromAddress();
      if (!isValidAddress(from)) throw new UserError(SEND_FROM_MSG);
      const { raw, messageId } = buildMessage(from, m);
      const recipients = [...m.to, ...(m.cc ?? []), ...(m.bcc ?? [])];
      let accepted: string[];
      try {
        accepted = await withSocket(ctx, SMTP_HOST, SMTP_PORT, 'starttls', (h) =>
          smtpSubmit(h.sock, { user: creds.appleId, pass: creds.appPassword, from, recipients, raw }));
      } catch (err) {
        throw mapSmtpError(err, creds);
      }
      // Best-effort copy into Sent: a failure here must not turn a delivered mail into an error.
      try {
        await withImap(ctx, async (s) => {
          const folder = await findSpecial(s, '\\Sent', 'Sent Messages');
          await appendTo(s, folder, '\\Seen', raw);
        });
      } catch { /* ignore */ }
      return { messageId, accepted };
    },
  };
}
