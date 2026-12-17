import { describe, it, expect, vi, afterEach } from 'vitest';
import { makeFakeBackend } from './fakeBackend.js';
import * as c from '../src/commands.js';

afterEach(() => { delete process.env.ICLOUD_MCP_READ_ONLY; });

describe('table output', () => {
  it('renders mail folders as a table', async () => {
    const out = await c.mailFolders(makeFakeBackend());
    const lines = out.split('\n');
    expect(lines[0]).toMatch(/^FOLDER\s+MESSAGES\s+UNSEEN$/);
    expect(out).toContain('INBOX');
    expect(lines).toHaveLength(4);
  });
  it('renders search results with unread flag', async () => {
    const out = await c.mailSearch(makeFakeBackend(), { text: 'x' });
    expect(out).toContain('Facture décembre');
    expect(out).toContain('unread');
  });
  it('prints (none) for empty results', async () => {
    const b = makeFakeBackend();
    b.mail.search = async () => [];
    expect(await c.mailSearch(b)).toBe('(none)');
  });
  it('reads a message', async () => {
    const out = await c.mailRead(makeFakeBackend(), 'INBOX', '42');
    expect(out).toContain('Subject: Facture décembre');
    expect(out).toContain('facture.pdf');
  });
  it('rejects a bad uid', async () => {
    await expect(c.mailRead(makeFakeBackend(), 'INBOX', 'abc')).rejects.toThrow(/uid/);
  });
  it('shows the unavailable reason for reminders', async () => {
    expect(await c.remindersLists(makeFakeBackend({ remindersUnavailable: true }))).toMatch(/not exposed/);
  });
});

describe('json output', () => {
  it('returns raw JSON', async () => {
    const b = makeFakeBackend();
    expect(JSON.parse(await c.mailFolders(b, { json: true }))[0].path).toBe('INBOX');
    expect(JSON.parse(await c.contactsSearch(b, 'marie', { json: true }))[0].fullName).toBe('Marie Dupont');
    expect(JSON.parse(await c.contactsGet(b, 'c-1', { json: true })).id).toBe('c-1');
    expect(JSON.parse(await c.calendarList(b, { json: true }))[0].id).toBe('cal-home');
    expect(JSON.parse(await c.remindersList(b, { json: true, all: true }))[0].completed).toBe(true);
  });
});

describe('query building', () => {
  it('maps options to the search query', async () => {
    const b = makeFakeBackend();
    const spy = vi.spyOn(b.mail, 'search');
    await c.mailSearch(b, { folder: 'INBOX', from: 'a', unseen: true, limit: 5 });
    expect(spy).toHaveBeenCalledWith({ folder: 'INBOX', from: 'a', unseenOnly: true, limit: 5 });
  });
  it('rejects a bad limit', async () => {
    await expect(c.mailSearch(makeFakeBackend(), { limit: 0 })).rejects.toThrow(/limit/);
  });
});

describe('calendar dates', () => {
  it('defaults to today through +7 days', async () => {
    const b = makeFakeBackend();
    const spy = vi.spyOn(b.calendar, 'listEvents');
    const now = new Date(2026, 11, 17, 15, 30);
    await c.calendarEvents(b, { now });
    const [cal, from, to] = spy.mock.calls[0]!;
    expect(cal).toBeUndefined();
    expect(from).toBe(new Date(2026, 11, 17).toISOString());
    expect(to).toBe(new Date(new Date(2026, 11, 17).getTime() + 7 * 86400_000).toISOString());
  });
  it('rejects invalid and reversed ranges', async () => {
    const b = makeFakeBackend();
    await expect(c.calendarEvents(b, { from: 'zzz' })).rejects.toThrow(/Invalid date/);
    await expect(c.calendarEvents(b, { from: '2026-12-20', to: '2026-12-10' })).rejects.toThrow(/after/);
  });
  it('creates an event in the first writable calendar', async () => {
    const b = makeFakeBackend();
    const spy = vi.spyOn(b.calendar, 'createEvent');
    const out = await c.calendarCreate(b, { title: 'Test', start: '2026-12-20T10:00:00Z' });
    expect(spy.mock.calls[0]![0]).toBe('cal-home');
    expect(out).toContain('Created event');
  });
  it('requires title and start', async () => {
    await expect(c.calendarCreate(makeFakeBackend(), { start: '2026-12-20' })).rejects.toThrow(/--title/);
    await expect(c.calendarCreate(makeFakeBackend(), { title: 'x' })).rejects.toThrow(/--start/);
  });
});

describe('writes', () => {
  const base = { to: ['a@example.com'], subject: 'Hi', body: 'Hello' };
  it('mail send is refused without --yes and shows the preview', async () => {
    const b = makeFakeBackend();
    await expect(c.mailSend(b, base)).rejects.toThrow(/Nothing was sent[\s\S]*a@example\.com[\s\S]*--yes/);
    expect(b.calls).not.toContain('mail.send');
  });
  it('mail send works with --yes', async () => {
    const b = makeFakeBackend();
    const out = await c.mailSend(b, { ...base, yes: true });
    expect(b.calls).toContain('mail.send');
    expect(out).toContain('a@example.com');
  });
  it('requires to, subject and body', async () => {
    const b = makeFakeBackend();
    await expect(c.mailSend(b, { ...base, to: [], yes: true })).rejects.toThrow(/--to/);
    await expect(c.mailSend(b, { ...base, subject: undefined, yes: true })).rejects.toThrow(/--subject/);
    await expect(c.mailSend(b, { ...base, body: undefined, yes: true })).rejects.toThrow(/--body/);
  });
  it('writes are refused in read-only mode', async () => {
    const b = makeFakeBackend();
    process.env.ICLOUD_MCP_READ_ONLY = '1';
    await expect(c.mailSend(b, { ...base, yes: true })).rejects.toThrow(/Read-only/);
    await expect(c.calendarCreate(b, { title: 'x', start: '2026-12-20' })).rejects.toThrow(/Read-only/);
    expect(b.calls).toEqual([]);
  });
});
