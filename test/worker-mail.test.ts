import { describe, expect, it } from 'vitest';
import PostalMime from 'postal-mime';
import { UserError } from '../src/types.js';
import { createWorkerMailService, buildSearchParts, mapError } from '../src/worker/mail.js';
import { decodeMimeWords, encodeHeaderText, encodeQuotedPrintable } from '../src/worker/mime.js';
import { dotStuff } from '../src/worker/smtp.js';
import { decodeMailboxName, encodeMailboxName } from '../src/worker/imap.js';
import { FakeIcloud, type FakeMailbox } from './helpers/fakeImapServer.js';

const AUTH_MSG = 'Apple rejected these credentials for iCloud Mail. Use an app-specific password, not your Apple ID password. If your Apple ID is not an @icloud.com / @me.com address, iCloud Mail is probably not enabled for it (calendar and contacts can still work).';

const hdr = (subject: string, extra = '') =>
  `Date: Mon, 05 Jan 2026 10:00:00 +0000\r\nFrom: Alice <alice@example.com>\r\nTo: bob@example.com\r\nSubject: ${subject}\r\nMessage-ID: <m-${subject.length}@example.com>\r\n${extra}`;

function mailboxes(): Record<string, FakeMailbox> {
  return {
    INBOX: {
      flags: ['\\HasNoChildren'],
      messages: [
        { uid: 1, flags: ['\\Seen'], raw: hdr('Old note') + 'Content-Type: text/plain\r\n\r\nold\r\n' },
        {
          uid: 5, flags: [],
          raw: hdr('Report plan', 'Cc: Carol <carol@example.com>\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 8bit\r\n') +
            '\r\nLine one\r\nRéunion à 14h — café\r\n\r\nLast line\r\n',
        },
        {
          uid: 7, flags: ['\\Flagged'],
          raw: hdr('=?UTF-8?Q?Caf=C3=A9_du_matin?= Report') +
            'Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\nCaf=C3=A9 cr=C3=A8me=\r\n brul=C3=A9e\r\n',
        },
        {
          uid: 9, flags: [],
          raw: hdr('Report with file', 'Content-Type: multipart/mixed; boundary="B1"\r\n') +
            '\r\n--B1\r\nContent-Type: text/plain\r\n\r\nSee attached\r\n--B1\r\nContent-Type: application/pdf; name="a.pdf"\r\nContent-Disposition: attachment; filename="a.pdf"\r\nContent-Transfer-Encoding: base64\r\n\r\nJVBERi0xLjQK\r\n--B1--\r\n',
        },
        { uid: 11, flags: [], raw: hdr('Html only', 'Content-Type: text/html; charset=utf-8\r\n') + '\r\n<html><head><style>p{}</style></head><body><p>Hello&nbsp;<b>world</b></p><p>Bye</p></body></html>\r\n' },
      ],
    },
    Drafts: { flags: ['\\HasNoChildren', '\\Drafts'], messages: [] },
    'Sent Messages': { flags: ['\\HasNoChildren', '\\Sent'], messages: [] },
    Archive: { flags: ['\\HasNoChildren', '\\Archive'], messages: [] },
    Trash: { flags: ['\\HasNoChildren', '\\Trash'], messages: [] },
    Notes: { flags: ['\\Noselect'], messages: [] },
  };
}

function setup(opts: ConstructorParameters<typeof FakeIcloud>[0] = {}, extra: { sendFrom?: string; connectTimeoutMs?: number; callTimeoutMs?: number } = {}) {
  const fake = new FakeIcloud({ mailboxes: mailboxes(), ...opts });
  const svc = createWorkerMailService({ appleId: fake.user, appPassword: fake.pass }, { connect: fake.connect, ...extra });
  return { fake, svc };
}

const cmds = (fake: FakeIcloud) => fake.imapLog.map((l) => l.replace(/^\S+ /, ''));

describe('worker mail: IMAP', () => {
  it('listFolders: LIST + STATUS, special use, one connection closed with LOGOUT', async () => {
    const { fake, svc } = setup();
    const folders = await svc.listFolders();
    expect(folders.map((f) => f.path)).toEqual(['INBOX', 'Drafts', 'Sent Messages', 'Archive', 'Trash', 'Notes']);
    expect(folders[0]).toMatchObject({ path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox', messages: 5, unseen: 4 });
    expect(folders[1]).toMatchObject({ specialUse: '\\Drafts', messages: 0, unseen: 0 });
    expect(folders[2]!.specialUse).toBe('\\Sent');
    expect(folders[5]).toEqual({ path: 'Notes', name: 'Notes' }); // \Noselect: no STATUS
    expect(cmds(fake)).toContain('STATUS "INBOX" (MESSAGES UNSEEN)');
    expect(cmds(fake).some((c) => c.startsWith('STATUS "Notes"'))).toBe(false);
    expect(cmds(fake).at(-1)).toBe('LOGOUT');
    expect(fake.connects).toEqual(['imap.mail.me.com:993:tls']);
    expect(fake.opened).toBe(1);
    expect(fake.closed).toBe(1);
  });

  it('search: builds the expected query, EXAMINE only, results newest first', async () => {
    const { fake, svc } = setup();
    const res = await svc.search({ subject: 'Report', limit: 10 });
    expect(res.map((r) => r.uid)).toEqual([9, 7, 5]);
    expect(cmds(fake)).toContain('EXAMINE "INBOX"');
    expect(cmds(fake).some((c) => c.startsWith('SELECT'))).toBe(false);
    expect(cmds(fake)).toContain('UID SEARCH SUBJECT "Report"');
    expect(cmds(fake)).toContain('UID FETCH 9,7,5 (UID ENVELOPE FLAGS BODYSTRUCTURE)');
    expect(res[0]).toEqual({
      folder: 'INBOX', uid: 9, subject: 'Report with file', from: 'Alice <alice@example.com>', to: ['bob@example.com'],
      date: '2026-01-05T10:00:00.000Z', seen: false, flagged: false, hasAttachments: true,
    });
    expect(res[1]).toMatchObject({ uid: 7, subject: 'Café du matin Report', flagged: true, hasAttachments: false });
    expect(res[2]!.hasAttachments).toBe(false);
  });

  it('search: limit keeps the most recent uids', async () => {
    const { svc } = setup();
    const res = await svc.search({ limit: 2 });
    expect(res.map((r) => r.uid)).toEqual([11, 9]);
  });

  it('search: every criterion is emitted, quotes escaped, dates as d-Mon-yyyy', async () => {
    const { fake, svc } = setup();
    const res = await svc.search({ folder: 'INBOX', from: 'Ali"ce\\', to: 'bob', subject: 'x', text: 'budget', since: '2026-01-01', before: '2026-02-15', unseenOnly: true });
    expect(res).toEqual([]);
    expect(cmds(fake)).toContain('UID SEARCH FROM "Ali\\"ce\\\\" TO "bob" SUBJECT "x" BODY "budget" SINCE 1-Jan-2026 BEFORE 15-Feb-2026 UNSEEN');
  });

  it('search: empty query is ALL; non-ASCII text uses CHARSET UTF-8 and a literal', async () => {
    const { fake, svc } = setup();
    await svc.search({});
    await svc.search({ subject: 'café' });
    expect(cmds(fake)).toContain('UID SEARCH ALL');
    expect(cmds(fake)).toContain('UID SEARCH CHARSET UTF-8 SUBJECT «café»');
    expect(buildSearchParts({ subject: 'é', unseenOnly: true })).toEqual(['UID SEARCH CHARSET UTF-8 SUBJECT ', new TextEncoder().encode('é'), ' UNSEEN']);
  });

  it('search: rejects an invalid date without opening a connection', async () => {
    const { fake, svc } = setup();
    await expect(svc.search({ since: 'not a date' })).rejects.toBeInstanceOf(UserError);
    expect(fake.connects).toEqual([]);
  });

  it('read: multi-line literal, accents, Cc, no \\Seen side effect (EXAMINE + BODY.PEEK)', async () => {
    const { fake, svc } = setup();
    const m = await svc.read('INBOX', 5);
    expect(m.text.trimEnd()).toBe('Line one\nRéunion à 14h — café\n\nLast line');
    expect(m).toMatchObject({ uid: 5, subject: 'Report plan', cc: ['Carol <carol@example.com>'], messageId: '<m-11@example.com>', truncated: false, attachments: [], seen: false });
    expect(cmds(fake)).toContain('EXAMINE "INBOX"');
    expect(cmds(fake).some((c) => c.startsWith('SELECT'))).toBe(false);
    expect(cmds(fake).some((c) => c.includes('BODY.PEEK[]<0.'))).toBe(true);
    expect(cmds(fake).some((c) => /BODY\[\]/.test(c))).toBe(false);
    expect(fake.mailboxes.INBOX!.messages.find((x) => x.uid === 5)!.flags).toEqual([]);
  });

  it('read: quoted-printable body and RFC 2047 subject', async () => {
    const { svc } = setup();
    const m = await svc.read('INBOX', 7);
    expect(m.text.trim()).toBe('Café crème brulée');
    expect(m.subject).toBe('Café du matin Report');
    expect(m.flagged).toBe(true);
  });

  it('read: attachments are listed, not downloaded', async () => {
    const { svc } = setup();
    const m = await svc.read('INBOX', 9);
    expect(m.text.trim()).toBe('See attached');
    expect(m.hasAttachments).toBe(true);
    expect(m.attachments).toEqual([{ filename: 'a.pdf', contentType: 'application/pdf', size: 9 }]);
  });

  it('read: html-only message becomes text; maxChars truncates', async () => {
    const { svc } = setup();
    const m = await svc.read('INBOX', 11);
    expect(m.text).toBe('Hello world\nBye');
    const t = await svc.read('INBOX', 11, 5);
    expect(t.text).toBe('Hello');
    expect(t.truncated).toBe(true);
  });

  it('read: unknown uid and unknown folder give UserErrors', async () => {
    const { svc } = setup();
    await expect(svc.read('INBOX', 99)).rejects.toThrow(/not found/);
    await expect(svc.read('Nope', 1)).rejects.toBeInstanceOf(UserError);
    await expect(svc.read('INBOX', -1)).rejects.toBeInstanceOf(UserError);
  });

  it('setSeen: SELECT then UID STORE +/-FLAGS \\Seen', async () => {
    const { fake, svc } = setup();
    await svc.setSeen('INBOX', 5, true);
    expect(cmds(fake)).toContain('SELECT "INBOX"');
    expect(cmds(fake)).toContain('UID STORE 5 +FLAGS (\\Seen)');
    expect(fake.mailboxes.INBOX!.messages.find((x) => x.uid === 5)!.flags).toContain('\\Seen');
    await svc.setSeen('INBOX', 5, false);
    expect(cmds(fake)).toContain('UID STORE 5 -FLAGS (\\Seen)');
    expect(fake.mailboxes.INBOX!.messages.find((x) => x.uid === 5)!.flags).not.toContain('\\Seen');
  });

  it('move: uses UID MOVE and reports the new uid from COPYUID', async () => {
    const { fake, svc } = setup();
    const r = await svc.move('INBOX', 1, 'Archive');
    expect(r).toEqual({ folder: 'Archive', uid: 1 });
    expect(cmds(fake)).toContain('UID MOVE 1 "Archive"');
    expect(cmds(fake).some((c) => c.startsWith('UID COPY'))).toBe(false);
    expect(fake.mailboxes.INBOX!.messages.some((x) => x.uid === 1)).toBe(false);
  });

  it('move: falls back to COPY + \\Deleted + UID EXPUNGE when MOVE is unsupported', async () => {
    const { fake, svc } = setup({ supportMove: false });
    const r = await svc.move('INBOX', 5, 'Trash');
    expect(r).toEqual({ folder: 'Trash', uid: 1 });
    const c = cmds(fake);
    const i = c.indexOf('UID MOVE 5 "Trash"');
    expect(c.slice(i, i + 4)).toEqual(['UID MOVE 5 "Trash"', 'UID COPY 5 "Trash"', 'UID STORE 5 +FLAGS.SILENT (\\Deleted)', 'UID EXPUNGE 5']);
    expect(fake.mailboxes.INBOX!.messages.some((x) => x.uid === 5)).toBe(false);
    expect(fake.mailboxes.Trash!.messages).toHaveLength(1);
  });

  it('move: unknown destination is refused before touching the mailbox', async () => {
    const { fake, svc } = setup();
    await expect(svc.move('INBOX', 1, 'Nowhere')).rejects.toThrow(/does not exist/);
    expect(cmds(fake).some((c) => c.startsWith('SELECT') || c.startsWith('UID'))).toBe(false);
  });
});

describe('worker mail: drafts and sending', () => {
  it('createDraft: APPEND to the \\Drafts folder with \\Draft \\Seen and a well-formed literal', async () => {
    const { fake, svc } = setup();
    const r = await svc.createDraft({ to: ['a@example.com'], cc: ['c@example.com'], subject: 'Réunion à 14h', text: 'Bonjour é\nSecond line', inReplyTo: 'abc@example.com' });
    expect(r).toEqual({ folder: 'Drafts', uid: 1 });
    expect(fake.appended).toHaveLength(1);
    const a = fake.appended[0]!;
    expect(a.mailbox).toBe('Drafts');
    expect(a.flags).toBe('\\Draft \\Seen');
    expect(a.data.endsWith('\r\n')).toBe(true);
    expect(a.data).not.toMatch(/(^|[^\r])\n/); // CRLF only
    const parsed = await PostalMime.parse(a.data);
    expect(parsed.subject).toBe('Réunion à 14h');
    expect(parsed.from?.address).toBe(fake.user);
    expect(parsed.to?.map((x) => x.address)).toEqual(['a@example.com']);
    expect(parsed.cc?.map((x) => x.address)).toEqual(['c@example.com']);
    expect(parsed.inReplyTo).toBe('<abc@example.com>');
    expect(parsed.text?.trim()).toBe('Bonjour é\nSecond line');
    expect(fake.smtp).toHaveLength(0);
  });

  it('createDraft: html adds a multipart/alternative with both parts', async () => {
    const { fake, svc } = setup();
    await svc.createDraft({ to: ['a@example.com'], subject: 's', text: 'plain é', html: '<p>html é</p>' });
    const data = fake.appended[0]!.data;
    expect(data).toMatch(/Content-Type: multipart\/alternative; boundary=/);
    const parsed = await PostalMime.parse(data);
    expect(parsed.text?.trim()).toBe('plain é');
    expect(parsed.html?.trim()).toBe('<p>html é</p>');
  });

  it('send: STARTTLS before AUTH, to+cc+bcc as RCPT, bcc absent from headers, dot-stuffing, copy in Sent', async () => {
    const { fake, svc } = setup();
    const body = 'first\n.dotline\n..two dots\nlast é';
    const r = await svc.send({ to: ['a@example.com'], cc: ['c@example.com'], bcc: ['secret@example.com'], subject: 'Réunion à 14h', text: body });
    expect(r.accepted).toEqual(['a@example.com', 'c@example.com', 'secret@example.com']);
    expect(r.messageId).toMatch(/^<[0-9a-f-]+@icloud\.com>$/);
    expect(fake.connects[0]).toBe('smtp.mail.me.com:587:starttls');
    const s = fake.smtp[0]!;
    expect(s.startTlsCalled).toBe(true);
    expect(s.commands).toEqual([
      'EHLO localhost', 'STARTTLS', 'EHLO localhost', 'AUTH PLAIN <redacted>',
      `MAIL FROM:<${fake.user}>`, 'RCPT TO:<a@example.com>', 'RCPT TO:<c@example.com>', 'RCPT TO:<secret@example.com>', 'DATA', 'QUIT',
    ]);
    expect(s.wireData).toContain('\r\n..dotline\r\n');
    expect(s.wireData).toContain('\r\n...two dots\r\n');
    expect(s.data).toContain('\r\n.dotline\r\n');
    expect(s.data!.toLowerCase()).not.toContain('bcc');
    expect(s.data).not.toContain('secret@example.com');
    expect(s.data).toContain(`Message-ID: ${r.messageId}`);
    const parsed = await PostalMime.parse(s.data!);
    expect(parsed.subject).toBe('Réunion à 14h');
    expect(parsed.text?.trim()).toBe(body);
    // best-effort copy in Sent
    expect(fake.appended).toHaveLength(1);
    expect(fake.appended[0]).toMatchObject({ mailbox: 'Sent Messages', flags: '\\Seen', data: s.data });
    expect(fake.opened).toBe(fake.closed);
  });

  it('send: honours sendFrom for header and envelope', async () => {
    const { fake, svc } = setup({}, { sendFrom: 'alias@icloud.com' });
    await svc.send({ to: ['a@example.com'], subject: 's', text: 't' });
    expect(fake.smtp[0]!.from).toBe('alias@icloud.com');
    expect(fake.smtp[0]!.data).toContain('From: alias@icloud.com\r\n');
  });

  it('send: a rejected sender maps to the ICLOUD_SEND_FROM hint and nothing is copied to Sent', async () => {
    const { fake, svc } = setup({ smtpRejectFrom: true });
    await expect(svc.send({ to: ['a@example.com'], subject: 's', text: 't' })).rejects.toThrow('iCloud only sends from an iCloud address or alias; set ICLOUD_SEND_FROM');
    expect(fake.appended).toHaveLength(0);
  });

  it('send: bad SMTP password maps to a credentials error without the password', async () => {
    const fake = new FakeIcloud({ mailboxes: mailboxes() });
    const svc = createWorkerMailService({ appleId: fake.user, appPassword: 'wrong-secret-pass' }, { connect: fake.connect });
    const err = await svc.send({ to: ['a@example.com'], subject: 's', text: 't' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UserError);
    expect((err as Error).message).toMatch(/app-specific password/);
    expect((err as Error).message).not.toContain('wrong-secret-pass');
  });

  it('send: a rejected recipient is reported as such; partial acceptance still sends', async () => {
    const { svc } = setup({ smtpRejectRcpt: ['bad@example.com'] });
    await expect(svc.send({ to: ['bad@example.com'], subject: 's', text: 't' })).rejects.toThrow(/rejected the recipient address: bad@example.com/);
    const r = await svc.send({ to: ['bad@example.com', 'ok@example.com'], subject: 's', text: 't' });
    expect(r.accepted).toEqual(['ok@example.com']);
  });
});

describe('worker mail: errors and limits', () => {
  it('LOGIN failure gives the Apple credentials hint and leaks no secret', async () => {
    const fake = new FakeIcloud({ mailboxes: mailboxes() });
    const svc = createWorkerMailService({ appleId: 'me@example.org', appPassword: 'wrong-secret-pass' }, { connect: fake.connect });
    const err = await svc.listFolders().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UserError);
    expect((err as Error).message).toBe(AUTH_MSG);
    expect((err as Error).message).not.toContain('wrong-secret-pass');
    expect(fake.imapLog.join('\n')).not.toContain('wrong-secret-pass');
    expect(fake.opened).toBe(fake.closed);
  });

  it('LOGIN quotes backslashes and quotes in the password', async () => {
    const fake = new FakeIcloud({ mailboxes: mailboxes(), pass: 'p"a\\ss' });
    const svc = createWorkerMailService({ appleId: fake.user, appPassword: 'p"a\\ss' }, { connect: fake.connect });
    await expect(svc.listFolders()).resolves.toHaveLength(6);
  });

  it('CR/LF injection is refused before any connection', async () => {
    const { fake, svc } = setup();
    const base = { to: ['a@example.com'], subject: 's', text: 't' };
    await expect(svc.send({ ...base, subject: 'hi\r\nBcc: evil@example.com' })).rejects.toThrow(/line breaks/);
    await expect(svc.send({ ...base, to: ['a@example.com\r\nBcc: evil@example.com'] })).rejects.toBeInstanceOf(UserError);
    await expect(svc.send({ ...base, cc: ['b@example.com\nX: y'] })).rejects.toBeInstanceOf(UserError);
    await expect(svc.send({ ...base, inReplyTo: '<x@y>\r\nBcc: e@x.com' })).rejects.toThrow(/line breaks/);
    await expect(svc.createDraft({ ...base, subject: 'a\nb' })).rejects.toThrow(/line breaks/);
    await expect(svc.read('INBOX\r\nA1 LOGOUT', 1)).rejects.toBeInstanceOf(UserError);
    const bad = createWorkerMailService({ appleId: fake.user, appPassword: fake.pass }, { connect: fake.connect, sendFrom: 'x@icloud.com\r\nBcc: e@x.com' });
    await expect(bad.send(base)).rejects.toBeInstanceOf(UserError);
    expect(fake.connects).toEqual([]);
  });

  it('invalid recipient and missing recipient are UserErrors', async () => {
    const { svc } = setup();
    await expect(svc.send({ to: [], subject: 's', text: 't' })).rejects.toThrow(/recipient/);
    await expect(svc.send({ to: ['not-an-address'], subject: 's', text: 't' })).rejects.toThrow(/Invalid email address/);
  });

  it('call timeout: a server that never answers a command ends in a UserError and the socket is closed', async () => {
    const { fake, svc } = setup({ hang: 'search' }, { callTimeoutMs: 150 });
    const err = await svc.search({ subject: 'x' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UserError);
    expect((err as Error).message).toBe('Timed out talking to iCloud Mail.');
    expect(fake.closed).toBe(fake.opened);
    expect(cmds(fake)).not.toContain('LOGOUT');
  });

  it('connection timeout: no greeting', async () => {
    const { fake, svc } = setup({ hang: 'greeting' }, { connectTimeoutMs: 100 });
    await expect(svc.listFolders()).rejects.toThrow('Timed out talking to iCloud Mail.');
    expect(fake.closed).toBe(fake.opened);
  });

  it('unreachable host maps to a short UserError', async () => {
    const svc = createWorkerMailService({ appleId: 'a@icloud.com', appPassword: 'secret-pass' }, { connect: async () => { throw new Error('connect failed secret-pass'); } });
    const err = await svc.listFolders().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UserError);
    expect((err as Error).message).not.toContain('secret-pass');
  });

  it('mapError scrubs the password from server text', () => {
    const e = mapError(Object.assign(new Error('x'), { name: 'ImapCommandError' }), { appleId: 'a', appPassword: 'pw' });
    expect(e.message).toBe('iCloud Mail request failed.');
  });
});

describe('worker mail: helpers', () => {
  it('decodes RFC 2047 words (B, Q, adjacent, charsets)', () => {
    expect(decodeMimeWords('=?UTF-8?B?Q2Fmw6k=?=')).toBe('Café');
    expect(decodeMimeWords('=?iso-8859-1?Q?Caf=E9_cr=E8me?=')).toBe('Café crème');
    expect(decodeMimeWords('=?UTF-8?Q?a?= =?UTF-8?Q?b?= tail')).toBe('ab tail');
    expect(decodeMimeWords('plain')).toBe('plain');
  });

  it('encodes non-ASCII header text in words of at most 75 chars; ASCII stays as is', () => {
    expect(encodeHeaderText('hello')).toBe('hello');
    const enc = encodeHeaderText('é'.repeat(80));
    const words = enc.split('\r\n ');
    expect(words.length).toBeGreaterThan(1);
    for (const w of words) expect(w.length).toBeLessThanOrEqual(75);
    expect(decodeMimeWords(enc.replace(/\r\n /g, ' '))).toBe('é'.repeat(80));
  });

  it('quoted-printable keeps lines <= 76 and escapes trailing spaces and =', () => {
    const qp = encodeQuotedPrintable('é'.repeat(100) + '\nx = y \nend');
    for (const l of qp.split('\r\n')) expect(l.length).toBeLessThanOrEqual(76);
    expect(qp).toContain('x =3D y=20');
  });

  it('dot-stuffing and modified UTF-7', () => {
    expect(dotStuff('.a\r\nb\r\n.\r\n..c\r\n')).toBe('..a\r\nb\r\n..\r\n...c\r\n');
    expect(decodeMailboxName('Envoy&AOk-s')).toBe('Envoyés');
    expect(encodeMailboxName('Envoyés & co')).toBe('Envoy&AOk-s &- co');
  });
});
