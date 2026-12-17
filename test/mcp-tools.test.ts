import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildMcpServer, OPTION_KEYS } from '../src/mcp.js';
import { UserError } from '../src/types.js';
import { makeFakeBackend, FAKE_SECRET, WRITE_METHODS, type FakeBackend } from './fakeBackend.js';

const EXPECTED = [
  'mail_list_folders', 'mail_search', 'mail_read', 'mail_mark_read', 'mail_move', 'mail_create_draft', 'mail_send',
  'calendar_list_calendars', 'calendar_list_events', 'calendar_create_event', 'calendar_update_event', 'calendar_delete_event',
  'contacts_search', 'contacts_get', 'contacts_create', 'contacts_update',
  'reminders_list_lists', 'reminders_list',
];

const VALID_ARGS: Record<string, Record<string, unknown>> = {
  mail_list_folders: {},
  mail_search: { text: 'facture', limit: 5 },
  mail_read: { folder: 'INBOX', uid: 42 },
  mail_mark_read: { folder: 'INBOX', uid: 42 },
  mail_move: { folder: 'INBOX', uid: 42, destination: 'Archive' },
  mail_create_draft: { to: ['a@example.com'], subject: 's', text: 'hello' },
  mail_send: { to: ['a@example.com'], subject: 's', text: 'hello' },
  calendar_list_calendars: {},
  calendar_list_events: { start: '2026-12-01T00:00:00Z', end: '2026-12-31T00:00:00Z' },
  calendar_create_event: { calendar_id: 'cal-home', title: 'Test', start: '2026-12-20T10:00:00Z', end: '2026-12-20T11:00:00Z' },
  calendar_update_event: { event_id: 'ev-1', title: 'Renamed' },
  calendar_delete_event: { event_id: 'ev-1' },
  contacts_search: { query: 'marie' },
  contacts_get: { contact_id: 'c-1' },
  contacts_create: { given_name: 'Paul', emails: ['paul@example.com'] },
  contacts_update: { contact_id: 'c-1', org: 'ACME' },
  reminders_list_lists: {},
  reminders_list: {},
};

let backend: FakeBackend;
let client: Client;

async function connect(b: FakeBackend) {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await buildMcpServer(b).connect(st);
  const c = new Client({ name: 'test', version: '0' });
  await c.connect(ct);
  return c;
}

const textOf = (r: unknown) => ((r as { content: { text: string }[] }).content[0].text);

beforeEach(async () => { backend = makeFakeBackend(); client = await connect(backend); });
afterEach(async () => { await client.close(); });

describe('tools/list', () => {
  it('exposes exactly the expected tools', async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...EXPECTED].sort());
  });

  it('defines the 4 annotations and a title on every tool', async () => {
    const { tools } = await client.listTools();
    for (const t of tools) {
      const a = t.annotations!;
      expect(a, t.name).toBeDefined();
      for (const k of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const) {
        expect(typeof a[k], `${t.name}.${k}`).toBe('boolean');
      }
      expect(a.openWorldHint, t.name).toBe(true);
      expect(a.title ?? t.title, t.name).toBeTruthy();
      expect(t.description, t.name).toBeTruthy();
    }
  });

  it('marks irreversible tools destructive', async () => {
    const { tools } = await client.listTools();
    const by = Object.fromEntries(tools.map((t) => [t.name, t.annotations!]));
    expect(by.mail_send.destructiveHint).toBe(true);
    expect(by.calendar_delete_event.destructiveHint).toBe(true);
    expect(by.calendar_update_event.destructiveHint).toBe(true);
    expect(by.contacts_update.destructiveHint).toBe(true);
    expect(by.mail_move.destructiveHint).toBe(false);
    expect(tools.find((t) => t.name === 'mail_send')!.description).toBe("Sends an email immediately and irreversibly from the user's iCloud account. Confirm recipients and content with the user first.");
  });

  it('does not expose any credential or backend argument', async () => {
    const { tools } = await client.listTools();
    for (const t of tools) {
      const props = Object.keys((t.inputSchema as { properties?: object }).properties ?? {});
      for (const p of props) expect(p).not.toMatch(/backend|password|apple|cred|token/i);
    }
  });

  it('has server instructions requiring confirmation', () => {
    expect(client.getInstructions()).toContain('Before any write (send, create, update, delete, move), describe the exact effect to the user and wait for explicit confirmation.');
    expect(client.getServerVersion()).toMatchObject({ name: 'icloud-mcp-server', version: '0.2.0' });
  });
});

describe('read-only tools never write', () => {
  it('calls every readOnlyHint tool without hitting a write method', async () => {
    const { tools } = await client.listTools();
    const ro = tools.filter((t) => t.annotations!.readOnlyHint);
    expect(ro.length).toBeGreaterThan(0);
    for (const t of ro) {
      const r = await client.callTool({ name: t.name, arguments: VALID_ARGS[t.name] });
      expect(r.isError, t.name).toBeFalsy();
    }
    for (const w of WRITE_METHODS) expect(backend.calls).not.toContain(w);
  });
});

describe('valid calls return JSON', () => {
  for (const name of EXPECTED) {
    it(name, async () => {
      const r = await client.callTool({ name, arguments: VALID_ARGS[name] });
      expect(r.isError, textOf(r)).toBeFalsy();
      expect(() => JSON.parse(textOf(r))).not.toThrow();
    });
  }

  it('mail_search maps arguments and applies defaults', async () => {
    const r = await client.callTool({ name: 'mail_search', arguments: { unseen_only: true } });
    const data = JSON.parse(textOf(r));
    expect(data[0]).toMatchObject({ folder: 'INBOX', uid: 42 });
  });

  it('mail_send returns message_id and accepted', async () => {
    const r = await client.callTool({ name: 'mail_send', arguments: VALID_ARGS.mail_send });
    expect(JSON.parse(textOf(r))).toEqual({ message_id: '<abc@icloud.com>', accepted: ['a@example.com'] });
  });

  it('calendar_create_event maps all_day', async () => {
    const r = await client.callTool({ name: 'calendar_create_event', arguments: { ...VALID_ARGS.calendar_create_event, all_day: true } });
    expect(JSON.parse(textOf(r)).all_day).toBe(true);
  });

  it('reminders_list_lists surfaces unavailable_reason clearly', async () => {
    const c = await connect(makeFakeBackend({ remindersUnavailable: true }));
    const r = await c.callTool({ name: 'reminders_list_lists', arguments: {} });
    const data = JSON.parse(textOf(r));
    expect(data.lists).toEqual([]);
    expect(data.unavailable_reason).toMatch(/not exposed/);
    expect(data).not.toHaveProperty('unavailableReason');
    await c.close();
  });

  it('truncates oversized output with a note', async () => {
    backend.mail.read = async (folder, uid) => ({ folder, uid, subject: '', from: '', to: [], cc: [], date: '', seen: true, flagged: false, hasAttachments: false, text: 'x'.repeat(300_000), truncated: false, attachments: [] });
    const r = await client.callTool({ name: 'mail_read', arguments: { folder: 'INBOX', uid: 1 } });
    expect(textOf(r).length).toBeLessThan(101_000);
    expect(textOf(r)).toContain('[output truncated');
  });
});

describe('invalid arguments are rejected and never reach the backend', () => {
  const bad: [string, Record<string, unknown>][] = [
    ['mail_send', { to: [], subject: 's', text: 't' }],
    ['mail_send', { to: ['not-an-email'], subject: 's', text: 't' }],
    ['mail_send', { to: Array.from({ length: 51 }, (_, i) => `u${i}@example.com`), subject: 's', text: 't' }],
    ['mail_send', { to: ['a@example.com'], subject: 's', text: 'x'.repeat(100_001) }],
    ['mail_create_draft', { subject: 's', text: 't' }],
    ['mail_search', { limit: 101 }],
    ['mail_read', { folder: 'INBOX', uid: 'abc' }],
    ['mail_mark_read', { folder: 'INBOX' }],
    ['calendar_list_events', { start: 'not a date', end: '2026-12-31' }],
    ['calendar_create_event', { calendar_id: 'c', title: 'x', start: 'nope' }],
    ['calendar_delete_event', {}],
    ['contacts_search', { query: '' }],
    ['contacts_update', { contact_id: 'c', emails: ['bad'] }],
  ];
  for (const [name, args] of bad) {
    it(`${name} ${JSON.stringify(args).slice(0, 50)}`, async () => {
      let isError = false;
      try {
        const r = await client.callTool({ name, arguments: args });
        isError = !!r.isError;
      } catch { isError = true; }
      expect(isError).toBe(true);
      expect(backend.calls).toEqual([]);
    });
  }

  it('rejects an unknown tool', async () => {
    let failed = false;
    try { const r = await client.callTool({ name: 'mail_nuke', arguments: {} }); failed = !!r.isError; } catch { failed = true; }
    expect(failed).toBe(true);
  });

  it('contacts_create with no name field is a UserError', async () => {
    const r = await client.callTool({ name: 'contacts_create', arguments: { emails: ['a@example.com'] } });
    expect(r.isError).toBe(true);
    expect(backend.calls).toEqual([]);
  });
});

describe('error handling', () => {
  it('UserError becomes isError with its message', async () => {
    backend.failWith = new UserError('Folder "Nope" does not exist.');
    const r = await client.callTool({ name: 'mail_search', arguments: { folder: 'Nope' } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toBe('Folder "Nope" does not exist.');
  });

  it('unknown errors are masked: no secret, no stack', async () => {
    backend.failWith = new Error(`LOGIN failed for me@icloud.com password=${FAKE_SECRET}\n    at secret/stack.js:1`);
    const r = await client.callTool({ name: 'mail_list_folders', arguments: {} });
    expect(r.isError).toBe(true);
    const t = textOf(r);
    expect(t).toMatch(/^iCloud request failed: /);
    expect(t).not.toContain(FAKE_SECRET);
    expect(t).not.toContain('stack.js');
    expect(t).not.toContain('\n');
  });

  it('masks a bare app-specific password even without a key name', async () => {
    backend.failWith = new Error(`bad credentials ${FAKE_SECRET}`);
    const r = await client.callTool({ name: 'contacts_search', arguments: { query: 'x' } });
    expect(textOf(r)).not.toContain(FAKE_SECRET);
  });
});

describe('read-only mode', () => {
  it('registers only read-only tools', async () => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await buildMcpServer(makeFakeBackend(), { readOnly: true }).connect(a);
    const c = new Client({ name: 't', version: '1' });
    await c.connect(b);
    const tools = (await c.listTools()).tools;
    expect(tools.length).toBe(9);
    expect(tools.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);
    expect(tools.map((t) => t.name)).not.toContain('mail_send');
  });
});

/** Every key of a JSON value that looks like a camelCase field name. Ids, dates and values are data: only keys are checked. */
function camelKeysIn(value: unknown, path = '$', out: string[] = []): string[] {
  if (Array.isArray(value)) value.forEach((v, i) => camelKeysIn(v, `${path}[${i}]`, out));
  else if (typeof value === 'object' && value !== null) {
    for (const [k, v] of Object.entries(value)) {
      if (/^[a-z][a-z0-9]*[A-Z]/.test(k)) out.push(`${path}.${k}`);
      camelKeysIn(v, `${path}.${k}`, out);
    }
  }
  return out;
}

describe('snake_case keys everywhere', () => {
  it('no tool output has a camelCase key (iCloud-like fake and option-aware fake)', async () => {
    for (const supportsOptions of [false, true]) {
      const c = await connect(makeFakeBackend({ supportsOptions }));
      for (const name of EXPECTED) {
        const r = await c.callTool({ name, arguments: VALID_ARGS[name] });
        expect(r.isError, `${name}: ${textOf(r)}`).toBeFalsy();
        expect(camelKeysIn(JSON.parse(textOf(r))), name).toEqual([]);
      }
      await c.close();
    }
    const c = await connect(makeFakeBackend({ remindersUnavailable: true }));
    expect(camelKeysIn(JSON.parse(textOf(await c.callTool({ name: 'reminders_list_lists', arguments: {} }))))).toEqual([]);
    await c.close();
  });

  it('converts keys only: values, opaque ids and keys that are data are kept', async () => {
    backend.calendar.listEvents = async () => [{ id: 'AB12-CD34#occ=2026-03-09T09:00:00Z', calendarId: 'camelCaseId', uid: 'u', title: 'fooBar', start: 'x', allDay: false }];
    const r = JSON.parse(textOf(await client.callTool({ name: 'calendar_list_events', arguments: VALID_ARGS.calendar_list_events })));
    expect(r).toEqual([{ id: 'AB12-CD34#occ=2026-03-09T09:00:00Z', calendar_id: 'camelCaseId', uid: 'u', title: 'fooBar', start: 'x', all_day: false }]);
  });

  it('the descriptions and schemas name no camelCase field', async () => {
    const { tools } = await client.listTools();
    for (const t of tools) {
      expect(t.description, t.name).not.toMatch(/\b(?!iCloud|iOS)[a-z]+[A-Z][A-Za-z]*\b/);
      for (const p of Object.keys((t.inputSchema as { properties?: object }).properties ?? {})) expect(p, `${t.name}.${p}`).toMatch(/^[a-z][a-z0-9]*(_[a-z0-9]+)*$/);
    }
  });
});

describe('optional native options', () => {
  const OPTION_CALLS: Record<string, Record<string, unknown>> = {
    mail_list_folders: { account: 'iCloud' },
    mail_search: { search_body: true, all_folders: true },
    mail_create_draft: { account: 'Work' },
    mail_send: { account: 'Work' },
    calendar_list_events: { calendar_ids: ['a', 'b'], text: 'x', timezone: 'Europe/Paris', limit: 5, offset: 10 },
    calendar_create_event: { url: 'https://example.com/e', alarms: [10], recurrence: { frequency: 'weekly', days_of_week: ['mon'], count: 3 } },
    calendar_update_event: { url: 'https://example.com/e', span: 'future_events', calendar_id: 'cal-2', clear_fields: ['location'] },
    calendar_delete_event: { span: 'future_events' },
    contacts_search: { name: 'Marie', phone: '0100' },
    contacts_create: { nickname: 'Mimi', job_title: 'CTO', addresses: [{ city: 'Paris', postal_code: '75001', iso_country_code: 'fr' }], container_id: 'acc-1' },
    contacts_update: { department: 'R&D', social_profiles: [{ service: 'Mastodon', username: 'm' }] },
    reminders_list: { status: 'all', due_from: '2026-12-01', priority: 'high', sort: 'title', order: 'desc', limit: 10, offset: 2 },
  };

  it('every option of OPTIONS is a parameter of its tool and in OPTION_KEYS', async () => {
    const { tools } = await client.listTools();
    for (const [tool, args] of Object.entries(OPTION_CALLS)) {
      const props = Object.keys((tools.find((t) => t.name === tool)!.inputSchema as { properties: object }).properties);
      for (const k of Object.keys(args)) { expect(props, `${tool}.${k}`).toContain(k); expect(OPTION_KEYS, `${tool}.${k}`).toContain(`${tool}.${k}`); }
    }
    expect([...new Set(OPTION_KEYS.map((k) => k.split('.')[0]))].sort()).toEqual(Object.keys(OPTION_CALLS).sort());
  });

  it('an iCloud-like backend ignores every option and says so in notes', async () => {
    for (const [tool, extra] of Object.entries(OPTION_CALLS)) {
      const args = { ...VALID_ARGS[tool], ...extra };
      const r = await client.callTool({ name: tool, arguments: args });
      expect(r.isError, `${tool}: ${textOf(r)}`).toBeFalsy();
      const data = JSON.parse(textOf(r));
      const notes: string[] = Array.isArray(data) ? [] : data.notes ?? [];
      expect(notes.length, tool).toBe(Object.keys(extra).length);
      for (const k of Object.keys(extra)) expect(notes, `${tool}.${k}`).toContain(`option ${k} is not supported by the iCloud backend and was ignored`);
    }
    // Nothing was handed to the backend.
    for (const [method, v] of Object.entries(backend.options)) {
      const wrapped = ['calendar.createEvent', 'calendar.updateEvent', 'contacts.search', 'reminders.list'].includes(method);
      expect(wrapped ? (v as { options: unknown }).options : v, method).toBeUndefined();
    }
  });

  it('notes sit next to the fields of an object result, and wrap a list result as { result, notes }', async () => {
    const obj = JSON.parse(textOf(await client.callTool({ name: 'calendar_create_event', arguments: { ...VALID_ARGS.calendar_create_event, url: 'https://example.com/e' } })));
    expect(obj).toMatchObject({ id: 'ev-2', notes: ['option url is not supported by the iCloud backend and was ignored'] });
    const list = JSON.parse(textOf(await client.callTool({ name: 'mail_search', arguments: { search_body: true } })));
    expect(Array.isArray(list.result)).toBe(true);
    expect(list.notes).toEqual(['option search_body is not supported by the iCloud backend and was ignored']);
  });

  it('no note and the plain result shape when no option is given, or when a boolean option is false', async () => {
    const plain = JSON.parse(textOf(await client.callTool({ name: 'mail_search', arguments: { search_body: false, all_folders: false } })));
    expect(Array.isArray(plain)).toBe(true);
    for (const name of EXPECTED) {
      const r = JSON.parse(textOf(await client.callTool({ name, arguments: VALID_ARGS[name] })));
      expect(r, name).not.toHaveProperty('notes');
    }
  });

  it('an option-aware backend receives the options in camelCase and no note is added', async () => {
    const b = makeFakeBackend({ supportsOptions: true });
    const c = await connect(b);
    for (const [tool, extra] of Object.entries(OPTION_CALLS)) {
      const r = await c.callTool({ name: tool, arguments: { ...VALID_ARGS[tool], ...extra } });
      expect(r.isError, `${tool}: ${textOf(r)}`).toBeFalsy();
      expect(JSON.stringify(JSON.parse(textOf(r))), tool).not.toContain('"notes":["option');
    }
    expect(b.options['mail.search']).toEqual({ searchBody: true, allFolders: true });
    expect(b.options['mail.listFolders']).toEqual({ account: 'iCloud' });
    expect(b.options['mail.send']).toEqual({ account: 'Work' });
    expect(b.options['calendar.listEvents']).toEqual({ calendarIds: ['a', 'b'], text: 'x', timezone: 'Europe/Paris', limit: 5, offset: 10 });
    expect(b.options['calendar.createEvent']).toEqual({
      event: { title: 'Test', start: '2026-12-20T10:00:00Z', end: '2026-12-20T11:00:00Z', allDay: undefined },
      options: { url: 'https://example.com/e', alarms: [10], recurrence: { frequency: 'weekly', daysOfWeek: ['mon'], count: 3 } },
    });
    expect((b.options['calendar.updateEvent'] as { options: unknown }).options).toEqual({ url: 'https://example.com/e', span: 'future_events', calendarId: 'cal-2', clearFields: ['location'] });
    expect(b.options['calendar.deleteEvent']).toEqual({ span: 'future_events' });
    expect(b.options['contacts.search']).toEqual({ query: 'marie', options: { name: 'Marie', phone: '0100' } });
    expect(b.options['contacts.create']).toEqual({ nickname: 'Mimi', jobTitle: 'CTO', addresses: [{ city: 'Paris', postalCode: '75001', isoCountryCode: 'fr' }], containerId: 'acc-1' });
    expect(b.options['contacts.update']).toEqual({ department: 'R&D', socialProfiles: [{ service: 'Mastodon', username: 'm' }] });
    expect(b.options['reminders.list']).toEqual({ includeCompleted: false, options: { status: 'all', dueFrom: '2026-12-01', priority: 'high', sort: 'title', order: 'desc', limit: 10, offset: 2 } });
    await c.close();
  });

  it('contacts_search needs query unless a filter reaches the backend', async () => {
    const r = await client.callTool({ name: 'contacts_search', arguments: { phone: '0100' } });
    expect(r.isError).toBe(true);
    expect(backend.calls).toEqual([]);
    const c = await connect(makeFakeBackend({ supportsOptions: true }));
    const ok = await c.callTool({ name: 'contacts_search', arguments: { phone: '0100' } });
    expect(ok.isError).toBeFalsy();
    await c.close();
  });

  it('options never bypass the read-only mode', async () => {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await buildMcpServer(makeFakeBackend({ supportsOptions: true }), { readOnly: true }).connect(a);
    const c = new Client({ name: 't', version: '1' });
    await c.connect(b);
    const names = (await c.listTools()).tools.map((t) => t.name);
    for (const w of ['mail_send', 'mail_create_draft', 'calendar_update_event', 'contacts_create']) expect(names).not.toContain(w);
    await c.close();
  });
});
