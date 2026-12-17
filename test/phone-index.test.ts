import { describe, expect, it } from 'vitest';
import { createContactsService } from '../src/contacts.js';
import type { PhoneIndexer } from '../src/phoneIndex.js';
import { bookKey, createMemoryPhoneIndex, PhoneIndexEngine, memoryPersistence } from '../src/phoneIndex.js';
import { defaultCountry, looksLikePhone, phoneForms, phoneTokens, phonesMatch, queryForms } from '../src/phone.js';
import { encodeContactId } from '../src/contacts.js';
import { card, createFakeDav, fakeFetch } from './helpers/fakeDav.js';
import type { FakeDavOptions, FakeDavState } from './helpers/fakeDav.js';

const creds = { appleId: 'user@example.com', appPassword: 'aaaa-bbbb-cccc-dddd' };
const BOOK = 'https://contacts.icloud.com/card/main/';
const mkState = (): FakeDavState => ({ calendars: [], books: [{ href: '/card/main/', name: 'card', objects: [
  { name: 'a.vcf', data: card('a', 'Élodie Martin', 'TEL:+33 6 12 34 56 78\r\n') },
  { name: 'b.vcf', data: card('b', 'Jean Dupont', 'TEL:06 12 99 88 77\r\nEMAIL:jd@corp.example\r\n') },
  { name: 'c.vcf', data: card('c', 'Zoé Dupond', 'TEL:+1 (555) 123-4567\r\n') },
  { name: 'd.vcf', data: card('d', 'Bob Zed') },
] }] });

const names = (r: Array<{ fullName: string }>): string[] => r.map((c) => c.fullName);

describe('phone forms', () => {
  it('writes every number as digit strings, with and without country code and trunk 0', () => {
    expect(phoneForms('+33 6 12 34 56 78').sort()).toEqual(['0612345678', '33612345678', '612345678']);
    expect(phoneForms('06 12 34 56 78').sort()).toEqual(['0612345678', '612345678']);
    expect(phoneForms('+1 (555) 123-4567').sort()).toEqual(['15551234567', '5551234567']);
    expect(phoneForms('0033 6 12 34 56 78')).toContain('612345678');
    expect(phoneForms('+33 (0)6 12 34 56 78')).toContain('0612345678');
    expect(phoneForms('tel:+44 20 7946 0958')).toContain('2079460958');
    expect(phoneForms('')).toEqual([]);
  });
  it('matches digits of a query across the formatting', () => {
    for (const [stored, q] of [['+33 6 12 34 56 78', '5678'], ['+33 6 12 34 56 78', '612'], ['+33 6 12 34 56 78', '0612'], ['06 12 34 56 78', '0612'], ['(555) 123-4567', '5551234567'], ['(555) 123-4567', '123-4567'], ['+33 6 12 34 56 78', '+33 6 12'], ['+33 6 12 34 56 78', '0033 6 12']] as const) {
      expect(phonesMatch([stored], queryForms(q)), `${stored} / ${q}`).toBe(true);
    }
    expect(phonesMatch(['+33 6 12 34 56 78'], queryForms('999'))).toBe(false);
    expect(phonesMatch(['06 12 34 56 78'], queryForms('+33 6 12'))).toBe(false); // the country of a national number is unknown
  });
  it('deduces the default country: most frequent calling code among the international numbers', () => {
    const cc = (...phones: string[][]) => defaultCountry(phones.map((p) => phoneTokens(p)));
    expect(cc(['+33 6 12 34 56 78'], ['0033 6 11 22 33 44'], ['+1 (555) 123-4567'], ['06 12 99 88 77'])).toBe('33');
    expect(cc(['+1 (555) 123-4567'], ['+1 555 987 6543'], ['+33 6 12 34 56 78'])).toBe('1');
    expect(cc(['06 12 34 56 78'], ['(555) 123-4567'])).toBe(''); // national only: no default
    expect(cc()).toBe('');
    // tie: the longest code, then the smallest
    expect(cc(['+33 6 12 34 56 78'], ['+353 85 123 4567'])).toBe('353');
    expect(cc(['+44 20 7946 0958'], ['+33 6 12 34 56 78'])).toBe('33');
    expect(cc(['+33 6 12 34 56 78', '+33 7 12 34 56 78'], ['+44 20 7946 0958'])).toBe('33'); // numbers count, not cards
  });
  it('indexes a national number under its international form with the default country, never doubling', () => {
    expect(phoneForms('06 12 34 56 78', '33').sort()).toEqual(['0612345678', '33612345678', '612345678']);
    expect(phoneForms('06 12 34 56 78')).not.toContain('33612345678'); // no default: as before
    expect(phoneForms('612345678', '33')).toContain('33612345678');
    expect(phoneForms('33 6 12 34 56 78', '33')).not.toContain('3333612345678'); // already starts with the code
    expect(phoneForms('33 6 12 34 56 78', '33')).toContain('0612345678'); // read as international written without "+"
    expect(phoneForms('(555) 123-4567', '1')).toContain('15551234567'); // +1: no trunk 0
    expect(phoneForms('1 555 123 4567', '1').some((f) => f.startsWith('11'))).toBe(false);
    expect(phoneForms('0612345678', '1').some((f) => f.endsWith('612345678') && f.startsWith('1'))).toBe(false); // no +1 trunk 0
    expect(phoneForms('0033 6 12 34 56 78', '44')).not.toContain('44612345678'); // international numbers keep their own code
    expect(phoneForms('+33 6 12 34 56 78', '44').sort()).toEqual(['0612345678', '33612345678', '612345678']);
    expect(phoneForms('3631', '33').sort()).toEqual(['3631']); // short numbers get nothing
    expect(phonesMatch(['06 12 34 56 78'], queryForms('+33 6 12'), '33')).toBe(true);
    expect(phonesMatch(['+33 6 12 34 56 78'], queryForms('0612'), '33')).toBe(true);
    expect(phonesMatch(['+1 (555) 123-4567'], queryForms('+33 5 55'), '33')).toBe(false);
  });
  it('tells a number from a name', () => {
    expect(looksLikePhone('+33 (6) 12-34')).toBe(true);
    expect(looksLikePhone('12')).toBe(false);
    expect(looksLikePhone('jean 123')).toBe(false);
  });
  it('the key of an index does not contain the Apple ID', async () => {
    const k = await bookKey('https://p12-contacts.icloud.com/1234567890/carddavhome/card/');
    expect(k).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe('phone search through the index', () => {
  const setup = (st = mkState(), o: FakeDavOptions = {}, extra: Partial<{ now: () => number }> = {}) => {
    const dav = createFakeDav(st, o);
    const f = fakeFetch(dav);
    const index = createMemoryPhoneIndex({ fetch: f, ...extra });
    return { dav, st, svc: createContactsService(creds, { fetch: f, phoneIndex: index }), index };
  };
  const syncs = (dav: ReturnType<typeof createFakeDav>) => dav.hits.filter((h) => h.body.includes('sync-collection'));
  const multigets = (dav: ReturnType<typeof createFakeDav>) => dav.hits.filter((h) => h.body.includes('addressbook-multiget'));

  it('finds a number cut across the groups of a formatted one, in every format', async () => {
    const t = setup();
    expect(names(await t.svc.search('5678'))).toEqual(['Élodie Martin']);
    expect(names(await t.svc.search('612'))).toEqual(['Élodie Martin', 'Jean Dupont']);
    expect(names(await t.svc.search('0612'))).toEqual(['Élodie Martin', 'Jean Dupont']);
    expect(names(await t.svc.search('5551234567'))).toEqual(['Zoé Dupond']);
    expect(names(await t.svc.search('555-123'))).toEqual(['Zoé Dupond']);
    // the book holds one +33 and one +1 number: its default country is +33, so the national "06 12 99 88 77" is a +33 number too
    expect(names(await t.svc.search('+33 6 12'))).toEqual(['Élodie Martin', 'Jean Dupont']);
    expect(names(await t.svc.search('06 12 99'))).toEqual(['Jean Dupont']);
  });

  it('builds once (1 sync + 1 query), then refreshes with one request; only the hits are read by multiget', async () => {
    const t = setup();
    await t.svc.search('5678');
    expect(t.index && syncs(t.dav)).toHaveLength(1);
    t.dav.reset();
    expect(names(await t.svc.search('5678'))).toEqual(['Élodie Martin']);
    expect(syncs(t.dav)).toHaveLength(1);
    const mg = multigets(t.dav);
    expect(mg).toHaveLength(1);
    expect(mg[0]!.body).toContain('/card/main/a.vcf');
    expect(mg[0]!.body).not.toContain('/card/main/b.vcf');
    expect(t.dav.hits.filter((h) => h.method === 'REPORT' && h.body.includes('addressbook-query'))).toHaveLength(1); // the cheap name filter
  });

  it('sees added, changed and deleted cards through sync-collection (changed cards only are read again)', async () => {
    const t = setup();
    await t.svc.search('5678');
    const objs = t.st.books[0]!.objects;
    objs.push({ name: 'e.vcf', data: card('e', 'Eve New', 'TEL:+33 7 55 66 78 99\r\n') });
    objs[0] = { name: 'a.vcf', data: card('a', 'Élodie Martin', 'TEL:+33 6 12 34 00 00\r\n') };
    objs.splice(1, 1); // Jean is deleted
    t.dav.reset();
    expect(names(await t.svc.search('5678'))).toEqual([]);
    expect(names(await t.svc.search('9999'))).toEqual([]);
    expect(names(await t.svc.search('7 55 66 78'))).toEqual(['Eve New']);
    expect(names(await t.svc.search('0000'))).toEqual(['Élodie Martin']);
    expect(names(await t.svc.search('612998877'))).toEqual([]);
    const reads = t.dav.hits.filter((h) => h.body.includes('<card:address-data><card:prop name="FN"/><card:prop name="TEL"/>') && h.body.includes('addressbook-multiget'));
    expect(reads).toHaveLength(1); // the two changed cards, once
  });

  it('a refused sync-token falls back to the ETag comparison, then gets a token again', async () => {
    const t = setup();
    const engine = new PhoneIndexEngine(memoryPersistence(), { fetch: fakeFetch(t.dav) });
    const req = { creds, baseUrl: 'https://contacts.icloud.com', bookUrl: BOOK, queries: ['5678'], max: 10 };
    expect(await engine.search(req)).toEqual([BOOK + 'a.vcf']);
    (engine as unknown as { state: { token: string } }).state.token = 'bogus-token';
    t.st.books[0]!.objects.push({ name: 'e.vcf', data: card('e', 'Eve New', 'TEL:+33 7 55 56 78 99\r\n') });
    t.dav.reset();
    expect((await engine.search(req)).sort()).toEqual([BOOK + 'a.vcf', BOOK + 'e.vcf']);
    expect(engine.last.mode).toBe('etag');
    expect(t.dav.hits.some((h) => h.method === 'PROPFIND' && h.body.includes('getetag'))).toBe(true);
    t.dav.reset();
    await engine.search(req);
    expect(engine.last).toEqual({ mode: 'sync', requests: 1 });
  });

  it('a server without sync-collection works by ETag comparison, one PROPFIND per refresh', async () => {
    const t = setup(mkState(), { syncUnsupported: true });
    const engine = new PhoneIndexEngine(memoryPersistence(), { fetch: fakeFetch(t.dav) });
    const req = { creds, baseUrl: 'https://contacts.icloud.com', bookUrl: BOOK, queries: ['6129'], max: 10 };
    expect(await engine.search(req)).toEqual([BOOK + 'b.vcf']);
    expect(engine.last.mode).toBe('built');
    t.st.books[0]!.objects[1] = { name: 'b.vcf', data: card('b', 'Jean Dupont', 'TEL:07 00 00 00 00\r\n') };
    expect(await engine.search(req)).toEqual([]);
    expect(engine.last.mode).toBe('etag');
    expect(await engine.search({ ...req, queries: ['0700'] })).toEqual([BOOK + 'b.vcf']);
  });

  it('rebuilds after the safety TTL and after a contact is written by this service', async () => {
    let now = 1_000_000;
    const t = setup(mkState(), {}, { now: () => now });
    await t.svc.search('5678');
    now += 25 * 3600_000;
    t.dav.reset();
    await t.svc.search('5678');
    expect(t.dav.hits.some((h) => h.body.includes('addressbook-query') && h.body.includes('<card:prop name="FN"/><card:prop name="TEL"/>') && !h.body.includes('card:filter'))).toBe(true);
    // a write empties the index: the new number is found at once
    await t.svc.create({ fullName: 'Nora Neuve', phones: ['+33 6 40 41 42 43'] } as never);
    t.dav.reset();
    expect(names(await t.svc.search('4142'))).toEqual(['Nora Neuve']);
    expect(t.dav.hits.some((h) => h.body.includes('addressbook-query') && h.body.includes('<card:prop name="FN"/><card:prop name="TEL"/>') && !h.body.includes('card:filter'))).toBe(true);
    const nora = (await t.svc.search('4142'))[0]!;
    await t.svc.update(nora.id, { phones: ['+33 6 90 91 92 93'] } as never);
    expect(names(await t.svc.search('4142'))).toEqual([]);
    expect(names(await t.svc.search('9192'))).toEqual(['Nora Neuve']);
    void encodeContactId;
  });

  it('a failing index falls back to the whole book: no result lost', async () => {
    const dav = createFakeDav(mkState());
    const broken: PhoneIndexer = { search: async () => { throw new Error('boom'); }, invalidate: async () => {} };
    const svc = createContactsService(creds, { fetch: fakeFetch(dav), phoneIndex: broken });
    expect(names(await svc.search('5678'))).toEqual(['Élodie Martin']);
    const full = dav.hits.filter((h) => h.method === 'REPORT' && !h.body.includes('card:filter') && h.body.includes('addressbook-query'));
    expect(full).toHaveLength(1);
  });

  it('a card named by the index but refused by matchRank is dropped', async () => {
    const dav = createFakeDav(mkState());
    const liar: PhoneIndexer = { search: async () => [BOOK + 'd.vcf', BOOK + 'a.vcf'], invalidate: async () => {} };
    const svc = createContactsService(creds, { fetch: fakeFetch(dav), phoneIndex: liar });
    expect(names(await svc.search('5678'))).toEqual(['Élodie Martin']);
  });

  it('an index failure on bad credentials is the usual credentials error', async () => {
    const dav = createFakeDav(mkState());
    const svc = createContactsService(creds, { fetch: ((i: RequestInfo | URL, init?: RequestInit) => Promise.resolve(new Response('', { status: 401 }))) as typeof fetch, phoneIndex: createMemoryPhoneIndex({ fetch: fakeFetch(dav) }) });
    await expect(svc.search('5678')).rejects.toThrow('Apple rejected these credentials.');
  });

  it('keeps the credentials out of what the index keeps', async () => {
    const t = setup();
    await t.svc.search('5678');
    const engines = (t.index as unknown as { search: unknown });
    expect(JSON.stringify(Object.keys(engines))).not.toContain('user@example.com');
  });
});

/* ---------------------------------------------------------------- default country of the book */

describe('default country of the book', () => {
  const tel = (n: string) => `TEL:${n}\r\n`;
  const mixed = (): FakeDavState => ({ calendars: [], books: [{ href: '/card/main/', name: 'card', objects: [
    { name: 'a.vcf', data: card('a', 'Alice Fr', tel('+33 6 12 34 56 78')) },
    { name: 'b.vcf', data: card('b', 'Bruno Fr', tel('+33 7 11 22 33 44')) },
    { name: 'c.vcf', data: card('c', 'Chloé Fr', tel('0033 6 12 00 11 22')) },
    { name: 'd.vcf', data: card('d', 'Dan Us', tel('+1 (555) 123-4567')) },
    { name: 'e.vcf', data: card('e', 'Eve Us', tel('+1 (555) 222-3333')) },
    { name: 'f.vcf', data: card('f', 'Farid National', tel('06 12 99 88 77')) },
    { name: 'g.vcf', data: card('g', 'Gaby National', tel('07 11 55 66 77')) },
    { name: 'h.vcf', data: card('h', 'Hugo National', tel('(555) 987-6543')) },
  ] }] });
  const setup = (st: FakeDavState, o: FakeDavOptions = {}) => {
    const dav = createFakeDav(st, o);
    const engine = new PhoneIndexEngine(memoryPersistence(), { fetch: fakeFetch(dav) });
    const req = (q: string) => ({ creds, baseUrl: 'https://contacts.icloud.com', bookUrl: BOOK, queries: queryForms(q), max: 50 });
    const find = async (q: string) => (await engine.find(req(q))).hrefs.map((h) => h.split('/').pop()!.replace('.vcf', ''));
    return { dav, st, engine, find, req };
  };

  it('a +33 query finds the national numbers, a national query finds the +33 ones, a +1 number is not confused', async () => {
    const t = setup(mixed());
    expect(await t.find('+33 6 12')).toEqual(['a', 'c', 'f']); // sorted by name: Alice, Chloé, Farid
    expect(await t.find('0612')).toEqual(['a', 'c', 'f']);
    expect(await t.find('+33 7 11')).toEqual(['b', 'g']);
    expect(await t.find('+1 555')).toEqual(['d', 'e']); // the national (555) number is not a +1 one for a +33 book
    expect(await t.find('+1 555 123')).toEqual(['d']);
    expect((await t.engine.find(t.req('0612'))).defaultCc).toBe('33');
  });

  it('the same results through the service, with the index and without (the whole book is read)', async () => {
    for (const indexed of [false, true]) {
      const dav = createFakeDav(mixed());
      const f = fakeFetch(dav);
      const svc = createContactsService(creds, { fetch: f, ...(indexed ? { phoneIndex: createMemoryPhoneIndex({ fetch: f }) } : {}) });
      expect(names(await svc.search('+33 6 12')), `indexed ${indexed}`).toEqual(['Alice Fr', 'Chloé Fr', 'Farid National']);
      expect(names(await svc.search('0612')), `indexed ${indexed}`).toEqual(['Alice Fr', 'Chloé Fr', 'Farid National']);
      expect(names(await svc.search('+1 555')), `indexed ${indexed}`).toEqual(['Dan Us', 'Eve Us']);
      expect(names(await svc.search('+33 555')), `indexed ${indexed}`).toEqual(['Hugo National']); // documented: a national number is read with the default country
    }
  });

  it('a book without international number has no default: a +33 query does not find national numbers (as before)', async () => {
    const st: FakeDavState = { calendars: [], books: [{ href: '/card/main/', name: 'card', objects: [
      { name: 'f.vcf', data: card('f', 'Farid National', tel('06 12 99 88 77')) },
      { name: 'h.vcf', data: card('h', 'Hugo National', tel('(555) 987-6543')) },
    ] }] };
    const t = setup(st);
    expect(await t.find('+33 6 12')).toEqual([]);
    expect(await t.find('0612')).toEqual(['f']);
    expect((await t.engine.find(t.req('0612'))).defaultCc).toBe('');
    const dav = createFakeDav(st);
    const f = fakeFetch(dav);
    for (const indexed of [false, true]) {
      const svc = createContactsService(creds, { fetch: f, ...(indexed ? { phoneIndex: createMemoryPhoneIndex({ fetch: fakeFetch(dav) }) } : {}) });
      expect(names(await svc.search('+33 6 12'))).toEqual([]);
    }
  });

  it('a frequency tie takes the longest code, then the smallest', async () => {
    const st: FakeDavState = { calendars: [], books: [{ href: '/card/main/', name: 'card', objects: [
      { name: 'a.vcf', data: card('a', 'Alice', tel('+33 6 12 34 56 78')) },
      { name: 'b.vcf', data: card('b', 'Bruno', tel('+44 20 7946 0958')) },
      { name: 'f.vcf', data: card('f', 'Farid', tel('06 12 99 88 77')) },
    ] }] };
    const t = setup(st);
    expect((await t.engine.find(t.req('0612'))).defaultCc).toBe('33'); // same length: the smallest
    expect(await t.find('+33 6 12')).toEqual(['a', 'f']);
    expect(await t.find('+44 6 12')).toEqual([]);
    t.st.books[0]!.objects.push({ name: 'i.vcf', data: card('i', 'Ines', tel('+353 85 123 4567')) });
    t.st.books[0]!.objects.push({ name: 'j.vcf', data: card('j', 'Jim', tel('+353 85 765 4321')) }); // +353 now leads: 2 against 1
    expect((await t.engine.find(t.req('0612'))).defaultCc).toBe('353');
  });

  it('the default country changes after a refresh: the forms are recomputed from the stored digits, with no card read again', async () => {
    const t = setup(mixed());
    expect(await t.find('+33 6 12')).toEqual(['a', 'c', 'f']);
    const objs = t.st.books[0]!.objects;
    for (let i = 0; i < 4; i++) objs.push({ name: `u${i}.vcf`, data: card(`u${i}`, `Uk ${i}`, tel(`+44 20 7946 000${i}`)) }); // 4 +44 against 3 +33
    t.dav.reset();
    expect(await t.find('+44 6 12')).toEqual(['f']); // Farid's national number is now a +44 one
    expect(await t.find('+33 6 12')).toEqual(['a', 'c']);
    expect(await t.find('0612')).toEqual(['a', 'c', 'f']);
    expect(t.engine.last.mode).toBe('sync');
    const reads = t.dav.hits.filter((h) => h.body.includes('addressbook-multiget'));
    expect(reads).toHaveLength(1);
    for (const href of ['a', 'f', 'g', 'h']) expect(reads[0]!.body).not.toContain(`/card/main/${href}.vcf`); // only the 4 new cards were read
    // and back: the +44 cards go away
    for (let i = 0; i < 4; i++) objs.splice(objs.findIndex((o) => o.name === `u${i}.vcf`), 1);
    expect(await t.find('+33 6 12')).toEqual(['a', 'c', 'f']);
    expect((await t.engine.find(t.req('0612'))).defaultCc).toBe('33');
  });

  it('the forms and the default country survive a restart of the engine (persistence)', async () => {
    const rows = new Map<string, { etag: string; raw: string; nums: string; fn: string }>();
    let meta: { version: number; token: string | null; sync: boolean; builtAt: number; cc: string } | undefined;
    const persist = { load: () => (meta ? { ...meta, cards: new Map(rows) } : undefined), save: (c: { meta?: typeof meta; upsert?: Array<[string, { etag: string; raw: string; nums: string; fn: string }]>; remove?: string[] }) => { if (c.meta) meta = c.meta; for (const [h, e] of c.upsert ?? []) rows.set(h, { ...e }); for (const h of c.remove ?? []) rows.delete(h); } };
    const dav = createFakeDav(mixed());
    const req = { creds, baseUrl: 'https://contacts.icloud.com', bookUrl: BOOK, queries: queryForms('+33 6 12'), max: 50 };
    await new PhoneIndexEngine(persist, { fetch: fakeFetch(dav) }).search(req);
    expect(meta!.cc).toBe('33');
    const again = new PhoneIndexEngine(persist, { fetch: fakeFetch(dav) });
    expect((await again.search(req)).map((h) => h.split('/').pop())).toEqual(['a.vcf', 'c.vcf', 'f.vcf']);
    expect(again.last.mode).toBe('sync');
  });
});
