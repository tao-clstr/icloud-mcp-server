import { UserError, type Backend } from '../src/types.js';
import { OPTION_KEYS } from '../src/mcp.js';

export const FAKE_SECRET = 'abcd-efgh-ijkl-mnop';

export const WRITE_METHODS = [
  'mail.setSeen', 'mail.move', 'mail.createDraft', 'mail.send',
  'calendar.createEvent', 'calendar.updateEvent', 'calendar.deleteEvent',
  'contacts.create', 'contacts.update',
] as const;

export interface FakeBackend extends Backend {
  calls: string[];
  /** The `options` argument received by the last call of each method that takes one ("mail.search" -> options). */
  options: Record<string, unknown>;
  /** Makes the next call to any method throw this error. */
  failWith?: Error;
}

/** `supportsOptions: true` makes the fake handle every optional tool parameter (like the native backend); by default it handles none (like iCloud). */
export function makeFakeBackend(opts: { remindersUnavailable?: boolean; supportsOptions?: boolean } = {}): FakeBackend {
  const calls: string[] = [];
  const options: Record<string, unknown> = {};
  const b: FakeBackend = {
    calls,
    options,
    ...(opts.supportsOptions ? { supportedOptions: OPTION_KEYS } : {}),
    async verify() { calls.push('verify'); },
    mail: {
      async listFolders(o) { calls.push('mail.listFolders'); options['mail.listFolders'] = o; chk(); return [{ path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox', messages: 12, unseen: 3 }, { path: 'Drafts', name: 'Drafts', messages: 1, unseen: 0 }]; },
      async search(q, o) { calls.push('mail.search'); options['mail.search'] = o; chk(); return [{ folder: q.folder ?? 'INBOX', uid: 42, subject: 'Facture décembre', from: 'compta@example.com', to: ['me@icloud.com'], date: '2026-12-16T09:00:00Z', seen: false, flagged: false, hasAttachments: true }]; },
      async read(folder, uid, maxChars) { calls.push('mail.read'); chk(); return { folder, uid, subject: 'Facture décembre', from: 'compta@example.com', to: ['me@icloud.com'], cc: [], date: '2026-12-16T09:00:00Z', seen: false, flagged: false, hasAttachments: true, text: 'Bonjour, ci-joint la facture.'.slice(0, maxChars ?? 20000), truncated: false, attachments: [{ filename: 'facture.pdf', contentType: 'application/pdf', size: 12345 }] }; },
      async setSeen() { calls.push('mail.setSeen'); chk(); },
      async move(_f, uid, dest) { calls.push('mail.move'); chk(); return { folder: dest, uid: uid + 1 }; },
      async createDraft(_m, o) { calls.push('mail.createDraft'); options['mail.createDraft'] = o; chk(); return { folder: 'Drafts', uid: 2 }; },
      async send(m, o) { calls.push('mail.send'); options['mail.send'] = o; chk(); return { messageId: '<abc@icloud.com>', accepted: m.to }; },
    },
    calendar: {
      async listCalendars() { calls.push('calendar.listCalendars'); chk(); return [{ id: 'cal-home', name: 'Home', components: ['VEVENT'], readOnly: false }]; },
      async listEvents(calendarId, start, _end, o) { calls.push('calendar.listEvents'); options['calendar.listEvents'] = o; chk(); return [{ id: 'ev-1', calendarId: calendarId ?? 'cal-home', uid: 'uid-1', title: 'Dentiste', start, allDay: false }]; },
      async createEvent(calendarId, e, o) { calls.push('calendar.createEvent'); options['calendar.createEvent'] = { event: e, options: o }; chk(); return { id: 'ev-2', calendarId, uid: 'uid-2', title: e.title, start: e.start, end: e.end, allDay: !!e.allDay }; },
      async updateEvent(eventId, p, o) { calls.push('calendar.updateEvent'); options['calendar.updateEvent'] = { patch: p, options: o }; chk(); return { id: eventId, calendarId: 'cal-home', uid: 'uid-1', title: p.title ?? 'Dentiste', start: p.start ?? '2026-12-20T10:00:00Z', allDay: false }; },
      async deleteEvent(_id, o) { calls.push('calendar.deleteEvent'); options['calendar.deleteEvent'] = o; chk(); },
    },
    contacts: {
      async search(q, _l, o) { calls.push('contacts.search'); options['contacts.search'] = { query: q, options: o }; chk(); return [{ id: 'c-1', uid: 'u-1', fullName: 'Marie Dupont', emails: ['marie@example.com'], phones: ['+33100000000'], org: q }]; },
      async get(id) { calls.push('contacts.get'); chk(); return { id, uid: 'u-1', fullName: 'Marie Dupont', emails: ['marie@example.com'], phones: [] }; },
      async create(c, o) { calls.push('contacts.create'); options['contacts.create'] = o; chk(); return { id: 'c-2', uid: 'u-2', fullName: c.fullName ?? `${c.givenName ?? ''} ${c.familyName ?? ''}`.trim(), emails: c.emails ?? [], phones: c.phones ?? [] }; },
      async update(id, c, o) { calls.push('contacts.update'); options['contacts.update'] = o; chk(); return { id, uid: 'u-1', fullName: c.fullName ?? 'Marie Dupont', emails: c.emails ?? [], phones: [] }; },
    },
    reminders: {
      async listLists() {
        calls.push('reminders.listLists'); chk();
        return opts.remindersUnavailable
          ? { lists: [], unavailableReason: 'Reminders are not exposed over CalDAV for this account.' }
          : { lists: [{ id: 'rl-1', name: 'Courses' }] };
      },
      async list(listId, includeCompleted, o) { calls.push('reminders.list'); options['reminders.list'] = { includeCompleted, options: o }; chk(); return [{ id: 'r-1', listId: listId ?? 'rl-1', title: 'Acheter du pain', completed: !!includeCompleted }]; },
    },
  };
  function chk() { if (b.failWith) throw b.failWith; }
  return b;
}

export { UserError };
