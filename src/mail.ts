import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import nodemailer from 'nodemailer';
import MailComposer from 'nodemailer/lib/mail-composer';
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
} from './types.js';

const IMAP_HOST = 'imap.mail.me.com';
const IMAP_PORT = 993;
const SMTP_HOST = 'smtp.mail.me.com';
const SMTP_PORT = 587;
const CONNECT_TIMEOUT_MS = 10_000;
const CALL_TIMEOUT_MS = 30_000;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const DEFAULT_MAX_CHARS = 20_000;

/* ---------------- Pure helpers (exported for tests) ---------------- */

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

export function formatAddress(a: { name?: string; address?: string } | undefined | null): string {
  if (!a) return '';
  const addr = a.address ?? '';
  const name = (a.name ?? '').trim();
  if (!name) return addr;
  if (!addr) return name;
  return `${name} <${addr}>`;
}

export function formatAddressList(list: Array<{ name?: string; address?: string }> | undefined | null): string[] {
  return (list ?? []).map(formatAddress).filter((s) => s !== '');
}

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

export interface ImapSearchObject {
  from?: string; to?: string; subject?: string; body?: string;
  since?: Date; before?: Date; seen?: boolean;
}

function parseDate(label: string, v: string): Date {
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) throw new UserError(`Invalid date for ${label}: ${v.slice(0, 40)}`);
  return d;
}

/** Builds the IMAP SEARCH object. An empty query becomes `{all:true}` is handled by the caller (see search). */
export function buildImapQuery(q: MailSearchQuery): ImapSearchObject {
  const o: ImapSearchObject = {};
  if (q.from) o.from = q.from;
  if (q.to) o.to = q.to;
  if (q.subject) o.subject = q.subject;
  if (q.text) o.body = q.text;
  if (q.since) o.since = parseDate('since', q.since);
  if (q.before) o.before = parseDate('before', q.before);
  if (q.unseenOnly) o.seen = false;
  return o;
}

export function clampLimit(limit?: number): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(1, Math.floor(limit)));
}

/** Maps any error to a short UserError that never contains credentials. */
export function mapError(err: unknown, creds?: Creds): UserError {
  if (err instanceof UserError) return err;
  const e = err as { authenticationFailed?: boolean; responseText?: string; code?: string; message?: string; responseStatus?: string };
  let msg: string;
  if (e?.authenticationFailed) {
    msg = 'Apple rejected these credentials for iCloud Mail. Use an app-specific password, not your Apple ID password. If your Apple ID is not an @icloud.com / @me.com address, iCloud Mail is probably not enabled for it (calendar and contacts can still work).';
  } else if (e?.code === 'ETIMEDOUT' || e?.code === 'ETIMEOUT' || /timed? ?out/i.test(e?.message ?? '')) {
    msg = 'Timed out talking to iCloud Mail.';
  } else if (e?.code === 'ENOTFOUND' || e?.code === 'ECONNREFUSED' || e?.code === 'ECONNRESET' || e?.code === 'EAI_AGAIN' || e?.code === 'NoConnection') {
    msg = 'Could not reach iCloud Mail.';
  } else if (e?.responseText) {
    msg = `iCloud Mail error: ${e.responseText}`;
  } else {
    msg = 'iCloud Mail request failed.';
  }
  return new UserError(scrub(msg.slice(0, 300), creds));
}

function scrub(s: string, creds?: Creds): string {
  let out = s;
  if (creds?.appPassword) out = out.split(creds.appPassword).join('***');
  return out;
}

function newClient(creds: Creds): ImapFlow {
  return new ImapFlow({
    host: IMAP_HOST,
    port: IMAP_PORT,
    secure: true,
    auth: { user: creds.appleId, pass: creds.appPassword },
    logger: false,
    connectionTimeout: CONNECT_TIMEOUT_MS,
    greetingTimeout: CONNECT_TIMEOUT_MS,
    socketTimeout: CALL_TIMEOUT_MS,
  });
}

/** Opens a connection, runs fn, always logs out. Whole call is bounded by CALL_TIMEOUT_MS. */
async function withClient<T>(creds: Creds, fn: (c: ImapFlow) => Promise<T>): Promise<T> {
  const client = newClient(creds);
  client.on('error', () => { /* surfaced through the awaited call; avoid unhandled 'error' event */ });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const work = (async () => {
      await client.connect();
      return fn(client);
    })();
    work.catch(() => { /* handled by race */ });
    const timeout = new Promise<never>((_, rej) => {
      timer = setTimeout(() => rej(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), CALL_TIMEOUT_MS);
    });
    return await Promise.race([work, timeout]);
  } catch (err) {
    throw mapError(err, creds);
  } finally {
    if (timer) clearTimeout(timer);
    try { await client.logout(); } catch { try { client.close(); } catch { /* ignore */ } }
  }
}

export async function verifyImap(creds: Creds): Promise<void> {
  await withClient(creds, async () => undefined);
}

/* ---------------- Service ---------------- */

function hasAttachmentPart(node: any): boolean {
  if (!node) return false;
  if (node.disposition && String(node.disposition).toLowerCase() === 'attachment') return true;
  if (Array.isArray(node.childNodes)) return node.childNodes.some(hasAttachmentPart);
  return false;
}

function toSummary(folder: string, m: any): MailSummary {
  const env = m.envelope ?? {};
  const flags: Set<string> = m.flags ?? new Set();
  return {
    folder,
    uid: m.uid,
    subject: env.subject ?? '',
    from: formatAddressList(env.from).join(', '),
    to: formatAddressList(env.to),
    date: env.date ? new Date(env.date).toISOString() : '',
    seen: flags.has('\\Seen'),
    flagged: flags.has('\\Flagged'),
    hasAttachments: hasAttachmentPart(m.bodyStructure),
  };
}

function iCloudFrom(creds: Creds): string {
  const override = process.env.ICLOUD_SEND_FROM?.trim();
  return override || creds.appleId;
}

function buildMime(creds: Creds, m: OutgoingMail): Promise<{ raw: Buffer; messageId: string }> {
  const composer = new MailComposer({
    from: iCloudFrom(creds),
    to: m.to,
    cc: m.cc,
    bcc: m.bcc,
    subject: m.subject,
    text: m.text,
    html: m.html,
    inReplyTo: m.inReplyTo,
    references: m.inReplyTo,
  });
  const node = composer.compile();
  return new Promise((resolve, reject) => {
    node.build((err: any, raw: any) => {
      if (err) return reject(err);
      resolve({ raw, messageId: String(node.messageId?.() ?? '') });
    });
  });
}

async function findSpecial(client: ImapFlow, use: string, fallback: string): Promise<string> {
  const boxes = await client.list();
  return boxes.find((b) => b.specialUse === use)?.path ?? fallback;
}

export function createMailService(creds: Creds): MailService {
  return {
    async listFolders(): Promise<MailFolder[]> {
      return withClient(creds, async (client) => {
        const boxes = await client.list({ statusQuery: { messages: true, unseen: true } });
        return boxes.map((b) => ({
          path: b.path,
          name: b.name,
          ...(b.specialUse ? { specialUse: b.specialUse } : {}),
          ...(b.status?.messages !== undefined ? { messages: b.status.messages } : {}),
          ...(b.status?.unseen !== undefined ? { unseen: b.status.unseen } : {}),
        }));
      });
    },

    async search(q: MailSearchQuery): Promise<MailSummary[]> {
      const folder = q.folder || 'INBOX';
      const limit = clampLimit(q.limit);
      const query = buildImapQuery(q);
      return withClient(creds, async (client) => {
        const lock = await client.getMailboxLock(folder, { readOnly: true });
        try {
          const found = await client.search(Object.keys(query).length ? query : { all: true }, { uid: true });
          if (!found || found.length === 0) return [];
          const uids = [...found].sort((a, b) => b - a).slice(0, limit);
          const out: MailSummary[] = [];
          // fetch uses BODY.PEEK / envelope only: no \Seen side effect.
          for await (const msg of client.fetch(uids, { uid: true, envelope: true, flags: true, bodyStructure: true }, { uid: true })) {
            out.push(toSummary(folder, msg));
          }
          return out.sort((a, b) => b.uid - a.uid);
        } finally {
          lock.release();
        }
      });
    },

    async read(folder: string, uid: number, maxChars?: number): Promise<MailMessage> {
      const max = maxChars && maxChars > 0 ? Math.floor(maxChars) : DEFAULT_MAX_CHARS;
      return withClient(creds, async (client) => {
        // readonly lock = IMAP EXAMINE: the server cannot set \Seen. In addition imapflow fetches `source`
        // with BODY.PEEK[] (checked in imapflow dist/esm/commands/fetch.js). Both guard against marking as read.
        const lock = await client.getMailboxLock(folder, { readOnly: true });
        try {
          const msg = await client.fetchOne(String(uid), { source: true, flags: true, envelope: true }, { uid: true });
          if (!msg || !msg.source) throw new UserError(`Message ${uid} not found in ${folder}.`);
          const parsed = await simpleParser(msg.source);
          const full = typeof parsed.text === 'string' && parsed.text.trim()
            ? parsed.text
            : typeof parsed.html === 'string' ? htmlToText(parsed.html) : '';
          const truncated = full.length > max;
          const attachments: MailAttachment[] = (parsed.attachments ?? []).map((a) => ({
            filename: a.filename ?? '(unnamed)',
            contentType: a.contentType,
            size: a.size,
          }));
          const summary = toSummary(folder, { ...msg, bodyStructure: undefined });
          const cc = formatAddressList(parsed.cc ? [parsed.cc].flat().flatMap((x) => x.value) : []);
          return {
            ...summary,
            hasAttachments: attachments.length > 0,
            cc,
            ...(parsed.messageId ? { messageId: parsed.messageId } : {}),
            text: truncated ? full.slice(0, max) : full,
            truncated,
            attachments,
          };
        } finally {
          lock.release();
        }
      });
    },

    async setSeen(folder: string, uid: number, seen: boolean): Promise<void> {
      await withClient(creds, async (client) => {
        const lock = await client.getMailboxLock(folder);
        try {
          if (seen) await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
          else await client.messageFlagsRemove(String(uid), ['\\Seen'], { uid: true });
        } finally {
          lock.release();
        }
      });
    },

    async move(folder: string, uid: number, destination: string): Promise<{ folder: string; uid?: number }> {
      return withClient(creds, async (client) => {
        const boxes = await client.list();
        if (!boxes.some((b) => b.path === destination)) {
          const sample = boxes.slice(0, 8).map((b) => b.path).join(', ');
          throw new UserError(`Destination folder "${destination}" does not exist. Valid folders include: ${sample}.`);
        }
        const lock = await client.getMailboxLock(folder);
        try {
          const res = await client.messageMove(String(uid), destination, { uid: true });
          const newUid = res && res.uidMap ? res.uidMap.get(uid) : undefined;
          return { folder: destination, ...(newUid !== undefined ? { uid: newUid } : {}) };
        } finally {
          lock.release();
        }
      });
    },

    async createDraft(m: OutgoingMail): Promise<{ folder: string; uid?: number }> {
      validateOutgoing(m);
      const { raw } = await buildMime(creds, m);
      return withClient(creds, async (client) => {
        const folder = await findSpecial(client, '\\Drafts', 'Drafts');
        const res = await client.append(folder, raw, ['\\Draft', '\\Seen']);
        return { folder, ...(res && res.uid !== undefined ? { uid: res.uid } : {}) };
      });
    },

    async send(m: OutgoingMail): Promise<{ messageId: string; accepted: string[] }> {
      validateOutgoing(m);
      const from = iCloudFrom(creds);
      if (!isValidAddress(from)) throw new UserError('iCloud only sends from an iCloud address or alias; set ICLOUD_SEND_FROM');
      const { raw, messageId } = await buildMime(creds, m);
      const transport = nodemailer.createTransport({
        host: SMTP_HOST,
        port: SMTP_PORT,
        secure: false,
        requireTLS: true,
        auth: { user: creds.appleId, pass: creds.appPassword },
        connectionTimeout: CONNECT_TIMEOUT_MS,
        greetingTimeout: CONNECT_TIMEOUT_MS,
        socketTimeout: CALL_TIMEOUT_MS,
      });
      let info;
      try {
        info = await transport.sendMail({
          envelope: { from, to: [...m.to, ...(m.cc ?? []), ...(m.bcc ?? [])] },
          raw,
        });
      } catch (err) {
        throw mapSmtpError(err, creds);
      } finally {
        transport.close();
      }
      // Best-effort copy into Sent.
      try {
        await withClient(creds, async (client) => {
          const folder = await findSpecial(client, '\\Sent', 'Sent Messages');
          await client.append(folder, raw, ['\\Seen']);
        });
      } catch { /* ignore */ }
      return { messageId: info.messageId || messageId, accepted: (info.accepted ?? []).map(String) };
    },
  };
}

export function mapSmtpError(err: unknown, creds?: Creds): UserError {
  const e = err as { responseCode?: number; code?: string; response?: string; message?: string };
  let msg: string;
  if (e?.code === 'EAUTH' || e?.responseCode === 535) {
    msg = 'Apple rejected these credentials. Use an app-specific password, not your Apple ID password.';
  } else if (e?.responseCode === 553 || e?.responseCode === 550) {
    msg = 'iCloud only sends from an iCloud address or alias; set ICLOUD_SEND_FROM';
  } else if (e?.code === 'ETIMEDOUT' || e?.code === 'ESOCKET' || e?.code === 'ECONNECTION' || e?.code === 'EDNS') {
    msg = 'Could not reach iCloud SMTP.';
  } else {
    msg = 'iCloud SMTP send failed.';
  }
  return new UserError(scrub(msg, creds));
}
