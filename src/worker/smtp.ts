/* Minimal SMTP submission client for Cloudflare Workers: EHLO, STARTTLS, AUTH PLAIN/LOGIN, MAIL/RCPT/DATA, QUIT.
 * Never includes credentials or server text in thrown errors. */

import { ByteIO, ConnectionClosedError, withTimeout, type SocketLike } from './imap.js';

export type SmtpStage = 'connect' | 'starttls' | 'auth' | 'mail' | 'rcpt' | 'data';

export class SmtpError extends Error {
  constructor(readonly code: number, readonly stage: SmtpStage, readonly rejected: string[] = []) {
    super(`SMTP ${code} at ${stage}`);
    this.name = 'SmtpError';
  }
}

interface Reply { code: number; lines: string[] }

/** RFC 5321 dot-stuffing: any line starting with "." gets a second ".". Input must use CRLF line endings. */
export function dotStuff(raw: string): string {
  return raw.replace(/(^|\r\n)\./g, '$1..');
}

function b64(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

async function readReply(io: ByteIO): Promise<Reply> {
  const lines: string[] = [];
  for (;;) {
    const l = await io.readLine();
    const m = /^(\d{3})([ -])(.*)$/.exec(l);
    if (!m) throw new ConnectionClosedError('unexpected SMTP line');
    lines.push(m[3]!);
    if (m[2] === ' ') return { code: Number(m[1]), lines };
  }
}

export interface SmtpParams {
  user: string;
  pass: string;
  from: string;
  recipients: string[];
  /** Full RFC 5322 message, CRLF line endings, ASCII. */
  raw: string;
  /** Name announced in EHLO. */
  ehloName?: string;
}

/** Runs a full submission on an already opened `starttls` socket. Returns the accepted recipients. */
export async function smtpSubmit(sock: SocketLike, p: SmtpParams): Promise<string[]> {
  const io = new ByteIO(sock);
  const ehloName = p.ehloName ?? 'localhost';
  const cmd = async (line: string): Promise<Reply> => { await io.write(`${line}\r\n`); return readReply(io); };

  const greet = await readReply(io);
  if (greet.code !== 220) throw new SmtpError(greet.code, 'connect');

  let ehlo = await cmd(`EHLO ${ehloName}`);
  if (ehlo.code !== 250) throw new SmtpError(ehlo.code, 'connect');

  const st = await cmd('STARTTLS');
  if (st.code !== 220) throw new SmtpError(st.code, 'starttls');
  if (!sock.startTls) throw new SmtpError(0, 'starttls');
  io.detach();
  io.attach(await sock.startTls());

  ehlo = await cmd(`EHLO ${ehloName}`);
  if (ehlo.code !== 250) throw new SmtpError(ehlo.code, 'connect');
  const authLine = ehlo.lines.map((l) => /^AUTH[ =](.*)$/i.exec(l)?.[1]).find((x) => x !== undefined) ?? 'PLAIN';
  const mechs = authLine.toUpperCase().split(/\s+/);

  if (mechs.includes('PLAIN') || !mechs.includes('LOGIN')) {
    const r = await cmd(`AUTH PLAIN ${b64(`\0${p.user}\0${p.pass}`)}`);
    if (r.code !== 235) throw new SmtpError(r.code, 'auth');
  } else {
    let r = await cmd('AUTH LOGIN');
    if (r.code !== 334) throw new SmtpError(r.code, 'auth');
    r = await cmd(b64(p.user));
    if (r.code !== 334) throw new SmtpError(r.code, 'auth');
    r = await cmd(b64(p.pass));
    if (r.code !== 235) throw new SmtpError(r.code, 'auth');
  }

  const mf = await cmd(`MAIL FROM:<${p.from}>`);
  if (mf.code !== 250) throw new SmtpError(mf.code, 'mail');

  const accepted: string[] = [];
  const rejected: string[] = [];
  let lastCode = 550;
  const seen = new Set<string>();
  for (const rcpt of p.recipients) {
    const key = rcpt.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const r = await cmd(`RCPT TO:<${rcpt}>`);
    if (r.code === 250 || r.code === 251) accepted.push(rcpt);
    else { rejected.push(rcpt); lastCode = r.code; }
  }
  if (accepted.length === 0) throw new SmtpError(lastCode, 'rcpt', rejected);

  const d = await cmd('DATA');
  if (d.code !== 354) throw new SmtpError(d.code, 'data');
  const body = dotStuff(p.raw.endsWith('\r\n') ? p.raw : p.raw + '\r\n');
  await io.write(`${body}.\r\n`);
  const end = await readReply(io);
  if (end.code !== 250) throw new SmtpError(end.code, 'data');

  try { await withTimeout(cmd('QUIT'), 1500); } catch { /* best effort */ }
  return accepted;
}
