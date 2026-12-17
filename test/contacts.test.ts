import { describe, expect, it } from 'vitest';
import { createMemoryCache } from '../src/dav/cache.js';
import { createContactsService, encodeContactId, SEARCH_PROPS } from '../src/contacts.js';
import { card, createFakeDav, fakeFetch } from './helpers/fakeDav.js';
import type { FakeDavOptions, FakeDavState } from './helpers/fakeDav.js';

const creds = { appleId: 'user@example.com', appPassword: 'aaaa-bbbb-cccc-dddd' };
const BOOK = 'https://contacts.icloud.com/card/main/';

function state(): FakeDavState {
  return {
    calendars: [],
    books: [{ href: '/card/main/', name: 'card', objects: [
      { name: 'a.vcf', data: card('Élodie Martin', 'Élodie Martin', 'TEL:+33 6 11 22 33 44\r\n') },
      { name: 'b.vcf', data: card('Martin Zed', 'Martin Zed', 'PHOTO;ENCODING=b;TYPE=JPEG:QUJD\r\nitem1.EMAIL:z@example.com\r\nitem1.X-ABLabel:Work\r\n') },
      { name: 'g.vcf', data: 'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Martin group\r\nX-ADDRESSBOOKSERVER-KIND:group\r\nUID:g\r\nEND:VCARD\r\n' },
    ] }],
  };
}

function setup(fakeOpts: FakeDavOptions = {}, st: FakeDavState = state()) {
  const dav = createFakeDav(st, fakeOpts);
  const cache = createMemoryCache();
  const svc = (withCache = false) => createContactsService(creds, { fetch: fakeFetch(dav), ...(withCache ? { cache } : {}) });
  return { dav, cache, svc };
}

describe('contacts service', () => {
  it('talks to contacts.icloud.com with basic auth', async () => {
    const seen: Array<{ host: string; auth: string | null }> = [];
    const dav = createFakeDav(state());
    const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input as RequestInfo, init);
      seen.push({ host: new URL(req.url).host, auth: req.headers.get('authorization') });
      return dav.handle(req);
    }) as typeof fetch;
    await createContactsService(creds, { fetch: f }).search('x');
    expect(seen.every((s) => s.host === 'contacts.icloud.com' && /^Basic /.test(s.auth ?? ''))).toBe(true);
  });

  it('search: accents, ranking, group cards skipped, limit', async () => {
    const { svc } = setup();
    const s = svc();
    expect((await s.search('elodie')).map((c) => c.fullName)).toEqual(['Élodie Martin']);
    expect((await s.search('martin')).map((c) => c.fullName)).toEqual(['Martin Zed', 'Élodie Martin']);
    expect(await s.search('martin', 1)).toHaveLength(1);
    expect((await s.search('6 11-22 33.44')).map((c) => c.fullName)).toEqual(['Élodie Martin']);
    const hit = (await s.search('zed'))[0]!;
    expect(hit).toMatchObject({ emails: ['z@example.com'], id: encodeContactId(BOOK + 'b.vcf') });
    expect(hit.etag).toMatch(/^"e\d+"$/);
  });

  it('search asks for the needed vCard properties only (no photo) in a single REPORT', async () => {
    const t = setup();
    await t.svc().search('zed');
    const report = t.dav.hits.find((h) => h.method === 'REPORT')!;
    for (const p of SEARCH_PROPS) expect(report.body).toContain(`<card:prop name="${p}"/>`);
    expect(report.body).not.toContain('PHOTO');
    expect(t.dav.hits.filter((h) => h.method === 'REPORT')).toHaveLength(1);
  });

  it('search falls back to whole cards when the server refuses partial retrieval', async () => {
    const t = setup({ rejectPartial: true });
    expect((await t.svc().search('zed')).map((c) => c.fullName)).toEqual(['Martin Zed']);
    const reports = t.dav.hits.filter((h) => h.method === 'REPORT');
    expect(reports).toHaveLength(2);
    expect(reports[1]!.body).not.toContain('prop name=');
  });

  it('search: cold = 4 requests, warm = 1', async () => {
    const t = setup();
    const svc = t.svc(true);
    await svc.search('zed');
    expect(t.dav.summary()).toEqual(['PROPFIND /', 'PROPFIND /principal/', 'PROPFIND /card/', 'REPORT /card/main/']);
    t.dav.reset();
    await svc.search('zed');
    expect(t.dav.summary()).toEqual(['REPORT /card/main/']);
  });

  it('search: a cached address book that vanished is discovered again', async () => {
    const t = setup();
    const svc = t.svc(true);
    await svc.search('zed');
    t.dav.state.books[0]!.href = '/card/moved/';
    t.dav.reset();
    expect((await svc.search('zed')).map((c) => c.fullName)).toEqual(['Martin Zed']);
    expect(t.dav.summary()).toEqual(['REPORT /card/main/', 'PROPFIND /', 'PROPFIND /principal/', 'PROPFIND /card/', 'REPORT /card/moved/']);
  });

  it('search: no address book is an explicit error', async () => {
    const st = state();
    st.books = [];
    await expect(setup({}, st).svc().search('x')).rejects.toThrow('No address book found on this iCloud account.');
  });

  it('get: reads by base64url id with one GET and no discovery', async () => {
    const t = setup();
    const id = encodeContactId(BOOK + 'a.vcf');
    const c = await t.svc().get(id);
    expect(c).toMatchObject({ id, fullName: 'Élodie Martin' });
    expect(c.etag).toMatch(/^"e\d+"$/);
    expect(t.dav.summary()).toEqual(['GET /card/main/a.vcf']);
  });

  it('get: refuses ids pointing outside iCloud, and unknown contacts', async () => {
    const t = setup();
    const svc = t.svc();
    await expect(svc.get(encodeContactId('https://evil.example.net/a.vcf'))).rejects.toThrow('Invalid contact id.');
    await expect(svc.get(encodeContactId('http://p01-contacts.icloud.com/a.vcf'))).rejects.toThrow('Invalid contact id.');
    expect(t.dav.hits).toHaveLength(0);
    await expect(svc.get(encodeContactId(BOOK + 'nope.vcf'))).rejects.toThrow('Contact not found.');
  });

  it('create: sends a .vcf named after the UID and returns the contact without a read-back', async () => {
    const t = setup();
    const c = await t.svc().create({ givenName: 'Jo', familyName: 'Lee', emails: ['jo@example.com'] });
    const put = t.dav.hits.find((h) => h.method === 'PUT')!;
    expect(put.path).toMatch(/^\/card\/main\/[0-9A-F-]{36}\.vcf$/);
    expect(put.body).toContain('FN:Jo Lee');
    expect(c).toMatchObject({ fullName: 'Jo Lee', emails: ['jo@example.com'] });
    expect(c.uid).toBe(put.path.split('/').pop()!.replace('.vcf', ''));
    expect(c.etag).toMatch(/^"e\d+"$/);
    expect(t.dav.summary().filter((x) => x.startsWith('GET'))).toHaveLength(0);
  });

  it('create: reads the card back when the server sends no ETag', async () => {
    const t = setup({ noPutEtag: true });
    const c = await t.svc().create({ fullName: 'Solo' });
    expect(t.dav.summary().filter((x) => x.startsWith('GET'))).toHaveLength(1);
    expect(c.fullName).toBe('Solo');
  });

  it('create: empty input fails before any network call', async () => {
    const t = setup();
    await expect(t.svc().create({})).rejects.toThrow(/needs at least/);
    expect(t.dav.hits).toHaveLength(0);
  });

  it('update: patches only given fields, keeps photo and labels, sends the ETag', async () => {
    const t = setup();
    const id = encodeContactId(BOOK + 'b.vcf');
    const c = await t.svc().update(id, { note: 'hello' });
    const put = t.dav.hits.find((h) => h.method === 'PUT')!;
    expect(put.body).toContain('PHOTO;ENCODING=b;TYPE=JPEG:QUJD');
    expect(put.body).toContain('item1.X-ABLabel:Work');
    expect(c.note).toBe('hello');
    expect(c.emails).toEqual(['z@example.com']);
    expect(t.dav.summary()).toEqual(['GET /card/main/b.vcf', 'PUT /card/main/b.vcf']);
  });

  it('maps 401 to a user-safe error', async () => {
    const f = (async () => new Response('', { status: 401 })) as typeof fetch;
    await expect(createContactsService(creds, { fetch: f }).search('x')).rejects.toMatchObject({ message: 'Apple rejected these credentials.', name: 'Error' });
    const t = setup();
    const wrapped = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input as RequestInfo, init);
      return req.method === 'PUT' ? new Response('', { status: 401 }) : t.dav.handle(req);
    }) as typeof fetch;
    await expect(createContactsService(creds, { fetch: wrapped }).update(encodeContactId(BOOK + 'a.vcf'), { note: 'x' })).rejects.toThrow('Apple rejected these credentials.');
  });

  it('maps 412 to a conflict message', async () => {
    const t = setup();
    const wrapped = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input as RequestInfo, init);
      return req.method === 'PUT' ? new Response('', { status: 412 }) : t.dav.handle(req);
    }) as typeof fetch;
    await expect(createContactsService(creds, { fetch: wrapped }).update(encodeContactId(BOOK + 'a.vcf'), { note: 'x' })).rejects.toThrow(/changed on iCloud/);
  });
});
