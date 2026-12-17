import { describe, expect, it } from 'vitest';
import { createVpsCompositeBackend, VPS_SUPPORTED_OPTIONS } from '../../src/vps/backend.js';
import { OPTION_KEYS } from '../../src/mcp.js';
import { UserError, type Backend } from '../../src/types.js';
import type { ReminderItem } from '../../src/vps/protocol.js';
import type { AccountStatus, VpsAccount } from '../../src/vps/types.js';

const item = (o: Partial<ReminderItem> & { id: string }): ReminderItem => ({ list_id: 'L1', title: o.id, completed: false, priority: 'none', tags: [], alarms: [], ...o });
const ITEMS: ReminderItem[] = [
  item({ id: 'a', title: 'Buy milk', due: '2026-02-03T09:00:00Z', priority: 'high', notes: 'two liters', created: '2026-01-01T00:00:00Z' }),
  item({ id: 'b', title: 'Call Anna', completed: true, priority: 'low', created: '2026-01-03T00:00:00Z' }),
  item({ id: 'c', list_id: 'L2', title: 'Report', due: '2026-02-01T09:00:00Z', priority: 'medium', created: '2026-01-02T00:00:00Z' }),
];

function fakeAccount(o: { appPassword?: string; state?: AccountStatus['state'] } = {}) {
  const log: { method: string; params: Record<string, any> }[] = [];
  const account = {
    async call(method: string, params: Record<string, any>) {
      log.push({ method, params });
      if (method === 'reminders.list_lists') return { lists: [{ id: 'L1', name: 'Home', count: 2 }, { id: 'L2', name: 'Work', color: '#f00' }] };
      if (method === 'reminders.list') return { reminders: ITEMS, truncated: false };
      throw new Error('unexpected ' + method);
    },
    async protocolCreds() { return o.appPassword ? { appleId: 'jane@icloud.com', appPassword: o.appPassword } : null; },
    async status() { return { state: o.state ?? 'ok', message: 'The iCloud session is active.', mailCalendarContacts: Boolean(o.appPassword) } as AccountStatus; },
  } as unknown as VpsAccount;
  return { account, log };
}

describe('VPS reminders', () => {
  it('converts lists', async () => {
    const { account } = fakeAccount();
    const b = createVpsCompositeBackend(account);
    expect(await b.reminders.listLists()).toEqual({ lists: [{ id: 'L1', name: 'Home' }, { id: 'L2', name: 'Work' }] });
  });

  it('converts reminders to the Backend shape (ids, priority numbers) and excludes completed by default', async () => {
    const { account, log } = fakeAccount();
    const r = await createVpsCompositeBackend(account).reminders.list(undefined, false);
    expect(log[0]!.params).toEqual({ include_completed: false });
    expect(r[0]).toEqual({ id: 'a', listId: 'L1', title: 'Buy milk', completed: false, due: '2026-02-03T09:00:00Z', notes: 'two liters', priority: 1 });
    expect(r.map((x) => x.id)).toEqual(['a', 'c']);
    const all = await createVpsCompositeBackend(account).reminders.list(undefined, true);
    expect(all.map((x) => x.priority)).toEqual([1, 9, 5]);
    expect(all.find((x) => x.id === 'b')!.due).toBeUndefined();
  });

  it('passes the list id, status and filters to the sidecar', async () => {
    const { account, log } = fakeAccount();
    const b = createVpsCompositeBackend(account);
    await b.reminders.list('L1', true);
    expect(log[0]!.params).toEqual({ list_id: 'L1', include_completed: true });
    await b.reminders.list(undefined, false, { status: 'all', dueFrom: '2026-01-01', dueTo: '2026-03-01', text: 'milk', limit: 5 });
    expect(log[1]!.params).toEqual({ include_completed: true, due_from: '2026-01-01', due_to: '2026-03-01', text: 'milk', limit: 5 });
  });

  it('status completed keeps only completed reminders; priority filters; sort and order work; paging slices', async () => {
    const b = createVpsCompositeBackend(fakeAccount().account);
    expect((await b.reminders.list(undefined, false, { status: 'completed' })).map((x) => x.id)).toEqual(['b']);
    expect((await b.reminders.list(undefined, false, { status: 'all', priority: 'high' })).map((x) => x.id)).toEqual(['a']);
    expect((await b.reminders.list(undefined, false, { status: 'all', sort: 'due' })).map((x) => x.id)).toEqual(['c', 'a', 'b']);
    expect((await b.reminders.list(undefined, false, { status: 'all', sort: 'due', order: 'desc' })).map((x) => x.id)).toEqual(['b', 'a', 'c']);
    expect((await b.reminders.list(undefined, false, { status: 'all', sort: 'title' })).map((x) => x.id)).toEqual(['a', 'b', 'c']);
    expect((await b.reminders.list(undefined, false, { status: 'all', sort: 'created', order: 'desc' })).map((x) => x.id)).toEqual(['b', 'c', 'a']);
    expect((await b.reminders.list(undefined, false, { status: 'all', offset: 1, limit: 1 })).map((x) => x.id)).toEqual(['b']);
  });

  it('asks the sidecar for limit + offset when no client-side step needs the whole list', async () => {
    const { account, log } = fakeAccount();
    await createVpsCompositeBackend(account).reminders.list(undefined, false, { limit: 2, offset: 3 });
    expect(log[0]!.params.limit).toBe(5);
  });

  it('lists exactly the options it handles, all known to the tool layer', () => {
    const b = createVpsCompositeBackend(fakeAccount().account);
    expect(b.supportedOptions).toBe(VPS_SUPPORTED_OPTIONS);
    for (const o of VPS_SUPPORTED_OPTIONS) { expect(OPTION_KEYS).toContain(o); expect(o.startsWith('reminders_list.')).toBe(true); }
    expect(new Set(VPS_SUPPORTED_OPTIONS)).toEqual(new Set(['status', 'due_from', 'due_to', 'text', 'priority', 'sort', 'order', 'limit', 'offset'].map((k) => `reminders_list.${k}`)));
  });
});

describe('VPS mail, calendar and contacts', () => {
  it('raise a clear UserError without an app-specific password', async () => {
    const b = createVpsCompositeBackend(fakeAccount().account);
    for (const call of [() => b.mail.listFolders(), () => b.calendar.listCalendars(), () => b.contacts.search('x')]) {
      const e = await call().then(() => undefined, (x: unknown) => x);
      expect(e).toBeInstanceOf(UserError);
      expect((e as Error).message).toMatch(/app-specific password/);
    }
  });

  it('use the protocol backend with the stored password, built once per credentials', async () => {
    const seen: unknown[] = [];
    const proto = { mail: { listFolders: async () => [{ path: 'INBOX', name: 'INBOX' }] }, calendar: { listCalendars: async () => [] }, contacts: { search: async (q: string) => [{ id: q }] }, reminders: {}, verify: async () => { seen.push('verify'); } } as unknown as Backend;
    const b = createVpsCompositeBackend(fakeAccount({ appPassword: 'abcd-efgh-ijkl-mnop' }).account, { protocolFactory: (c) => { seen.push(c); return proto; } });
    expect(await b.mail.listFolders()).toEqual([{ path: 'INBOX', name: 'INBOX' }]);
    expect(await b.contacts.search('anna')).toEqual([{ id: 'anna' }]);
    await b.calendar.listCalendars();
    expect(seen).toEqual([{ appleId: 'jane@icloud.com', appPassword: 'abcd-efgh-ijkl-mnop' }]);
  });
});

describe('verify', () => {
  it('passes when the session is ok, and also checks the protocol login when a password is stored', async () => {
    const seen: string[] = [];
    const proto = { verify: async () => { seen.push('verify'); } } as unknown as Backend;
    await createVpsCompositeBackend(fakeAccount().account).verify();
    await createVpsCompositeBackend(fakeAccount({ appPassword: 'abcd-efgh-ijkl-mnop' }).account, { protocolFactory: () => proto }).verify();
    expect(seen).toEqual(['verify']);
  });

  it('fails with the account message when the session needs a person', async () => {
    const e = await createVpsCompositeBackend(fakeAccount({ state: 'needs_login' }).account).verify().then(() => undefined, (x: unknown) => x);
    expect(e).toBeInstanceOf(UserError);
  });
});
