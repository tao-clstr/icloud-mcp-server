/* Direct, AI-free commands. Pure functions: they take a Backend and options and return the text to print. */
import { UserError, type Backend, type MailSearchQuery } from './types.js';

export interface RenderOpts { json?: boolean }

const READ_ONLY_MSG = 'Read-only mode is on (ICLOUD_MCP_READ_ONLY=1): write commands are disabled.';
function denyIfReadOnly(readOnly: boolean | undefined): void {
  if (readOnly ?? process.env.ICLOUD_MCP_READ_ONLY === '1') throw new UserError(READ_ONLY_MSG);
}

const MAX_CELL = 60;

function cell(v: unknown): string {
  const s = v === undefined || v === null ? '' : String(v);
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > MAX_CELL ? flat.slice(0, MAX_CELL - 1) + '…' : flat;
}

/** Renders a left-aligned plain text table. */
export function table(headers: string[], rows: unknown[][]): string {
  if (rows.length === 0) return '(none)';
  const all = [headers, ...rows.map((r) => r.map(cell))];
  const widths = headers.map((_, i) => Math.max(...all.map((r) => (r[i] ?? '').length)));
  const line = (r: string[]) => r.map((c, i) => (c ?? '').padEnd(widths[i]!)).join('  ').trimEnd();
  return [line(headers), line(widths.map((w) => '-'.repeat(w))), ...all.slice(1).map(line)].join('\n');
}

const asJson = (v: unknown) => JSON.stringify(v, null, 2);

function parseUid(raw: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new UserError(`Invalid message uid: ${raw}`);
  return n;
}

function parseLimit(l: number | undefined): number | undefined {
  if (l === undefined) return undefined;
  if (!Number.isInteger(l) || l < 1) throw new UserError('--limit must be a positive integer');
  return l;
}

/** Accepts ISO 8601 or YYYY-MM-DD; returns an ISO string. */
export function parseDate(raw: string, flag: string): string {
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) throw new UserError(`Invalid date for ${flag}: ${raw}`);
  return d.toISOString();
}

export async function mailFolders(b: Backend, o: RenderOpts = {}): Promise<string> {
  const f = await b.mail.listFolders();
  if (o.json) return asJson(f);
  return table(['FOLDER', 'MESSAGES', 'UNSEEN'], f.map((x) => [x.path, x.messages ?? '', x.unseen ?? '']));
}

export interface MailSearchOpts extends RenderOpts {
  folder?: string; from?: string; subject?: string; text?: string; since?: string; before?: string; unseen?: boolean; limit?: number;
}

export async function mailSearch(b: Backend, o: MailSearchOpts = {}): Promise<string> {
  const q: MailSearchQuery = {};
  if (o.folder) q.folder = o.folder;
  if (o.from) q.from = o.from;
  if (o.subject) q.subject = o.subject;
  if (o.text) q.text = o.text;
  if (o.since) q.since = o.since;
  if (o.before) q.before = o.before;
  if (o.unseen) q.unseenOnly = true;
  const limit = parseLimit(o.limit);
  if (limit !== undefined) q.limit = limit;
  const r = await b.mail.search(q);
  if (o.json) return asJson(r);
  return table(['UID', 'DATE', 'FROM', 'SUBJECT', 'FLAGS'], r.map((m) => [
    m.uid, m.date, m.from, m.subject, `${m.seen ? '' : 'unread '}${m.flagged ? 'flagged ' : ''}${m.hasAttachments ? 'attach' : ''}`.trim(),
  ]));
}

export async function mailRead(b: Backend, folder: string, uid: string, o: RenderOpts = {}): Promise<string> {
  const m = await b.mail.read(folder, parseUid(uid));
  if (o.json) return asJson(m);
  const head = [
    `From:    ${m.from}`, `To:      ${m.to.join(', ')}`, ...(m.cc.length ? [`Cc:      ${m.cc.join(', ')}`] : []),
    `Date:    ${m.date}`, `Subject: ${m.subject}`,
    ...(m.attachments.length ? [`Attach:  ${m.attachments.map((a) => `${a.filename} (${a.size} B)`).join(', ')}`] : []),
  ];
  return `${head.join('\n')}\n\n${m.text}${m.truncated ? '\n[truncated]' : ''}`;
}

export interface MailSendOpts extends RenderOpts { to: string[]; cc?: string[]; subject?: string; body?: string; yes?: boolean; readOnly?: boolean }

export async function mailSend(b: Backend, o: MailSendOpts): Promise<string> {
  denyIfReadOnly(o.readOnly);
  const to = o.to.flatMap((x) => x.split(',')).map((x) => x.trim()).filter(Boolean);
  const cc = (o.cc ?? []).flatMap((x) => x.split(',')).map((x) => x.trim()).filter(Boolean);
  if (to.length === 0) throw new UserError('mail send needs --to');
  if (!o.subject) throw new UserError('mail send needs --subject');
  if (o.body === undefined) throw new UserError('mail send needs --body');
  if (!o.yes) {
    throw new UserError(
      `Nothing was sent. This would send:\n  To:      ${to.join(', ')}\n${cc.length ? `  Cc:      ${cc.join(', ')}\n` : ''}  Subject: ${o.subject}\n  Body:    ${cell(o.body)}\nRe-run with --yes to send it.`,
    );
  }
  const r = await b.mail.send({ to, ...(cc.length ? { cc } : {}), subject: o.subject, text: o.body });
  if (o.json) return asJson(r);
  return `Sent ${r.messageId} to ${r.accepted.join(', ')}`;
}

export async function calendarList(b: Backend, o: RenderOpts = {}): Promise<string> {
  const c = await b.calendar.listCalendars();
  if (o.json) return asJson(c);
  return table(['ID', 'NAME', 'TYPE', 'ACCESS'], c.map((x) => [x.id, x.name, x.components.join(','), x.readOnly ? 'read-only' : 'read-write']));
}

export interface CalendarEventsOpts extends RenderOpts { calendar?: string; from?: string; to?: string; now?: Date }

export async function calendarEvents(b: Backend, o: CalendarEventsOpts = {}): Promise<string> {
  const now = o.now ?? new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const from = o.from ? parseDate(o.from, '--from') : today.toISOString();
  const to = o.to ? parseDate(o.to, '--to') : new Date(new Date(from).getTime() + 7 * 86400_000).toISOString();
  if (new Date(to) <= new Date(from)) throw new UserError('--to must be after --from');
  const ev = await b.calendar.listEvents(o.calendar, from, to);
  if (o.json) return asJson(ev);
  return table(['START', 'END', 'TITLE', 'LOCATION', 'ID'], ev.map((e) => [e.start, e.end ?? '', e.title, e.location ?? '', e.id]));
}

export interface CalendarCreateOpts extends RenderOpts { title?: string; start?: string; end?: string; calendar?: string; location?: string; readOnly?: boolean }

export async function calendarCreate(b: Backend, o: CalendarCreateOpts): Promise<string> {
  denyIfReadOnly(o.readOnly);
  if (!o.title) throw new UserError('calendar create needs --title');
  if (!o.start) throw new UserError('calendar create needs --start');
  const start = parseDate(o.start, '--start');
  const end = o.end ? parseDate(o.end, '--end') : undefined;
  if (end && new Date(end) <= new Date(start)) throw new UserError('--end must be after --start');
  let calendarId = o.calendar;
  if (!calendarId) {
    const cals = await b.calendar.listCalendars();
    calendarId = cals.find((c) => !c.readOnly && c.components.includes('VEVENT'))?.id;
    if (!calendarId) throw new UserError('No writable calendar found; pass --calendar ID');
  }
  const ev = await b.calendar.createEvent(calendarId, { title: o.title, start, ...(end ? { end } : {}), ...(o.location ? { location: o.location } : {}) });
  if (o.json) return asJson(ev);
  return `Created event ${ev.id} "${ev.title}" at ${ev.start}`;
}

export async function contactsSearch(b: Backend, text: string, o: RenderOpts & { limit?: number } = {}): Promise<string> {
  if (!text) throw new UserError('contacts search needs a text');
  const c = await b.contacts.search(text, parseLimit(o.limit));
  if (o.json) return asJson(c);
  return table(['ID', 'NAME', 'EMAIL', 'PHONE'], c.map((x) => [x.id, x.fullName, x.emails.join(', '), x.phones.join(', ')]));
}

export async function contactsGet(b: Backend, id: string, o: RenderOpts = {}): Promise<string> {
  if (!id) throw new UserError('contacts get needs an id');
  const c = await b.contacts.get(id);
  if (o.json) return asJson(c);
  const lines = [`Name:     ${c.fullName}`, ...(c.org ? [`Org:      ${c.org}`] : []), ...(c.emails.length ? [`Email:    ${c.emails.join(', ')}`] : []),
    ...(c.phones.length ? [`Phone:    ${c.phones.join(', ')}`] : []), ...(c.addresses?.length ? [`Address:  ${c.addresses.join(' | ')}`] : []),
    ...(c.birthday ? [`Birthday: ${c.birthday}`] : []), ...(c.note ? [`Note:     ${cell(c.note)}`] : []), `Id:       ${c.id}`];
  return lines.join('\n');
}

export async function remindersLists(b: Backend, o: RenderOpts = {}): Promise<string> {
  const r = await b.reminders.listLists();
  if (o.json) return asJson(r);
  if (r.lists.length === 0 && r.unavailableReason) return r.unavailableReason;
  return table(['ID', 'NAME'], r.lists.map((l) => [l.id, l.name]));
}

export async function remindersList(b: Backend, o: RenderOpts & { list?: string; all?: boolean } = {}): Promise<string> {
  const r = await b.reminders.list(o.list, !!o.all);
  if (o.json) return asJson(r);
  return table(['ID', 'DONE', 'DUE', 'TITLE'], r.map((x) => [x.id, x.completed ? 'yes' : 'no', x.due ?? '', x.title]));
}
