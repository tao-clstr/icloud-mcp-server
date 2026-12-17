import { describe, expect, it } from 'vitest';
import { createContactsService, planSearch } from '../src/contacts.js';
import { createMemoryPhoneIndex } from '../src/phoneIndex.js';
import { addressbookQueryBody } from '../src/dav/queries.js';
import { matchRank, parseVCard } from '../src/vcard.js';
import { defaultCountry, phoneTokens } from '../src/phone.js';
import { card, createFakeDav, fakeFetch } from './helpers/fakeDav.js';
import type { FakeDavOptions, FakeDavState } from './helpers/fakeDav.js';

const creds = { appleId: 'user@example.com', appPassword: 'aaaa-bbbb-cccc-dddd' };
const book = (objects: Array<{ name: string; data: string }>): FakeDavState => ({ calendars: [], books: [{ href: '/card/main/', name: 'card', objects }] });
const setup = (st: FakeDavState, o: FakeDavOptions = {}, indexed = false) => {
  const dav = createFakeDav(st, o);
  const f = fakeFetch(dav);
  return { dav, svc: createContactsService(creds, { fetch: f, ...(indexed ? { phoneIndex: createMemoryPhoneIndex({ fetch: f }) } : {}) }) };
};
const reports = (dav: ReturnType<typeof createFakeDav>) => dav.hits.filter((h) => h.method === 'REPORT');
const filtered = (body: string): boolean => body.includes('<card:filter');

const small = (): FakeDavState => book([
  { name: 'a.vcf', data: card('a', 'Élodie Martin', 'TEL:+33 6 11 22 33 44\r\nEMAIL:elodie@example.com\r\n') },
  { name: 'b.vcf', data: card('b', 'Jean Dupont', 'EMAIL:jd@corp.example\r\nORG:Acme\r\nTEL:0612345678\r\n') },
  { name: 'c.vcf', data: card('c', 'Zoé Dupond', 'TEL:+33 7 98 76 54 32\r\n') },
  { name: 'd.vcf', data: card('d', 'Bob Zed') },
  { name: 'g.vcf', data: 'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Dupont group\r\nX-ADDRESSBOOKSERVER-KIND:group\r\nUID:g\r\nEND:VCARD\r\n' },
]);

describe('addressbookQueryBody filter', () => {
  it('has no <filter> without a filter and keeps partial retrieval', () => {
    const b = addressbookQueryBody(['FN']);
    expect(b).not.toContain('card:filter');
    expect(b).toContain('<card:prop name="FN"/>');
  });
  it('builds an anyof filter with escaped text, contains and i;unicode-casemap', () => {
    const b = addressbookQueryBody(undefined, { fields: ['FN', 'EMAIL'], text: 'a<b&"c' });
    expect(b).toContain('<card:filter test="anyof">');
    expect(b).toContain('<card:prop-filter name="FN"><card:text-match collation="i;unicode-casemap" match-type="contains">a&lt;b&amp;&quot;c</card:text-match></card:prop-filter>');
    expect(b).toContain('<card:prop-filter name="EMAIL">');
  });
  it('accepts several texts and several groups', () => {
    const b = addressbookQueryBody(undefined, [{ fields: ['FN'], text: ['e', 'é'] }, { fields: ['TEL'], text: '12' }]);
    expect(b.match(/<card:prop-filter/g)).toHaveLength(3);
  });
});

describe('planSearch', () => {
  it('uses the longest fragment of a multi-word query and every field', () => {
    const p = planSearch('jo dupont')!;
    expect(p.phone).toBe(false);
    expect(p.filter[0]!.fields).toEqual(['FN', 'N', 'NICKNAME', 'ORG', 'EMAIL', 'TEL', 'NOTE']);
    expect((p.filter[0]!.text as string[]).every((t) => t.length >= 3)).toBe(true);
  });
  it('sends accented spellings so a case-only collation still finds "Élodie"', () => {
    const texts = planSearch('elodie')!.filter[0]!.text as string[];
    expect(texts.some((t) => /[^\x00-\x7f]/.test(t))).toBe(true);
    expect(texts.some((t) => /^[a-z]+$/.test(t))).toBe(true);
  });
  it('sends raw digits on TEL for a phone-like word, and nothing for an empty or punctuation-only query', () => {
    const p = planSearch('06 12 34 56 78')!;
    expect(p.phone).toBe(false); // words of 2 digits are not phone-like
    expect(planSearch('0612345678')!.filter.find((g) => g.fields.length === 1)!.text).toContain('0612345678');
    expect(planSearch('')).toBeUndefined();
    expect(planSearch('+ ()')).toBeUndefined();
  });
});

describe.each([[false], [true]])('contacts_search with a server filter (accentSensitive=%s)', (accentSensitive) => {
  const mk = (st = small()) => setup(st, { accentSensitive });

  it('by name: one filtered REPORT, fewer cards returned', async () => {
    const t = mk();
    expect((await t.svc.search('dupont')).map((c) => c.fullName)).toEqual(['Jean Dupont']);
    expect(reports(t.dav)).toHaveLength(1);
    expect(filtered(reports(t.dav)[0]!.body)).toBe(true);
    // a server that folds accents (accentSensitive=false) also matches the Latin Extended-A part of the filter: only the casemap server narrows
    if (accentSensitive) expect(t.dav.returned[0]!).toBeLessThan(5);
  });
  it('by email', async () => {
    const t = mk();
    expect((await t.svc.search('jd@corp')).map((c) => c.fullName)).toEqual(['Jean Dupont']);
    if (accentSensitive) expect(t.dav.returned[0]).toBe(1);
  });
  it('by phone, without a phone index: the whole book is read, so a number is found whatever its formatting', async () => {
    const t = mk();
    for (const [q, who] of [['0612345678', 'Jean Dupont'], ['6 11-22 33.44', 'Élodie Martin'], ['33611223344', 'Élodie Martin'], ['5678', 'Jean Dupont'], ['2233', 'Élodie Martin'], ['9999', ''], ['612', 'Jean Dupont'], ['0611', 'Élodie Martin']] as const) {
      t.dav.reset();
      expect((await t.svc.search(q)).map((c) => c.fullName), q).toEqual(who ? [who] : []);
      expect(reports(t.dav), q).toHaveLength(1);
      expect(filtered(reports(t.dav)[0]!.body), q).toBe(false);
    }
  });
  it('multi-word: the server gets the longest word, matchRank applies the others', async () => {
    const t = mk();
    expect((await t.svc.search('zoe dupond')).map((c) => c.fullName)).toEqual(['Zoé Dupond']);
    const body = reports(t.dav)[0]!.body;
    expect(body).toContain('>dup<');
    expect(body).not.toContain('>zoe<');
    t.dav.reset();
    expect(await t.svc.search('jean dupond')).toEqual([]);
  });
  it('accented, upper case and unaccented spellings all find the same card', async () => {
    const t = mk();
    for (const q of ['élodie', 'ELODIE', 'Élodie', 'elodie martin', 'zoé', 'zoe']) {
      expect((await t.svc.search(q)).length, q).toBe(1);
    }
  });
  it('no result: one cheap REPORT and an empty list', async () => {
    const t = mk();
    expect(await t.svc.search('qqqqzzzz')).toEqual([]);
    expect(reports(t.dav)).toHaveLength(1);
    if (accentSensitive) expect(t.dav.returned).toEqual([0]);
  });
  it('a server error on the filter falls back to the unfiltered REPORT', async () => {
    const t = setup(small(), { accentSensitive, failFilter: 500 });
    expect((await t.svc.search('dupont')).map((c) => c.fullName)).toEqual(['Jean Dupont']);
    const r = reports(t.dav);
    expect(r.map((x) => filtered(x.body))).toEqual([true, true, false]); // partial, whole, then unfiltered
  });
  it('a 401 on the filter is not retried', async () => {
    const t = setup(small(), { failFilter: 401 });
    await expect(t.svc.search('dupont')).rejects.toThrow('Apple rejected these credentials.');
    expect(reports(t.dav)).toHaveLength(1);
  });
  it('without a usable word the whole book is asked (current behaviour)', async () => {
    const t = mk();
    await t.svc.search('+');
    expect(filtered(reports(t.dav)[0]!.body)).toBe(false);
  });
});

describe('parse budget', () => {
  it('parses at most 3 x limit + 50 server hits; a larger limit widens the subset', async () => {
    const objects = Array.from({ length: 200 }, (_, i) => ({ name: `c${i}.vcf`, data: card(`c${i}`, `Bob zed${i}`) }));
    objects.push({ name: 'last.vcf', data: card('last', 'Zed') }); // best rank, last in server order
    const t = setup(book(objects));
    expect((await t.svc.search('zed', 1))[0]!.fullName).not.toBe('Zed'); // cut off: documented compromise
    expect((await t.svc.search('zed', 100))[0]!.fullName).toBe('Zed');
  });
});

/* ---------------------------------------------------------------- equivalence */

function rng(seed: number): () => number { let s = seed; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; }; }

function generated(n: number): FakeDavState {
  const r = rng(42);
  const pick = <T,>(xs: T[]): T => xs[Math.floor(r() * xs.length)]!;
  const first = ['Élodie', 'Jean', 'Zoé', 'Amélie', 'François', 'Noël', 'Marie', 'Łukasz', 'Søren', 'Anaïs', 'Hélène', 'Paul', 'Ève', 'Müller', 'Renée', 'Bob', 'Alice', 'Šárka', 'Žofie', 'Řehoř', 'Ćwik', 'Đorđe', 'Œuvre', 'Őrs', 'Æsir', 'Þór', 'Ĳsselmeer'];
  const last = ['Martin', 'Dupont', 'Dupond', 'Lefèvre', 'Garçon', 'Bernard', 'Petit', 'Noël', 'Çelik', 'Núñez', 'Smith', "O'Brien", 'Zed', 'Ångström', 'Straße', 'Űveg', 'Ħal', 'Ŋoma', 'Ŧor', 'Łącki', 'Ğüneş', 'Śliwa', 'Brzęczyszczykiewicz'];
  const orgs = ['Acme', 'Société Générale', 'Café & Co', 'Éditions <Lune>', 'Zed Corp', ''];
  const notes = ['Rencontré à Lyon\\, 2019', 'Ami de Léa', 'voir Dupont', ''];
  const objects: Array<{ name: string; data: string }> = [];
  for (let i = 0; i < n; i++) {
    const f = pick(first), l = pick(last);
    const d = (k: number) => String(Math.floor(r() * 10 ** k)).padStart(k, '0');
    const phone = pick([`+33 6 ${d(2)} ${d(2)} ${d(2)} ${d(2)}`, `0${Math.floor(r() * 9) + 1} ${d(2)} ${d(2)} ${d(2)} ${d(2)}`, `+1 (555) ${d(3)}-${d(4)}`, `(555) ${d(3)}-${d(4)}`, `555-${d(3)}-${d(4)}`, `+44 20 ${d(4)} ${d(4)}`, `0033 6 ${d(2)} ${d(2)}${d(2)}${d(2)}`, `06.${d(2)}.${d(2)}.${d(2)}.${d(2)}`, `+33 (0)6 ${d(2)} ${d(2)} ${d(2)} ${d(2)}`]);
    const org = pick(orgs), note = pick(notes);
    const extra = `TEL;type=CELL:${phone}\r\nEMAIL:${f.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()}.${i}@${pick(['example.com', 'corp.example', 'mail.test'])}\r\n`
      + (org ? `ORG:${org.replace(/&/g, '&')};\r\n` : '') + (note ? `NOTE:${note}\r\n` : '') + (i % 7 === 0 ? 'ADR:;;1 rue de Paris;Paris;;75001;France\r\n' : '');
    objects.push({ name: `c${i}.vcf`, data: card(`c${i}`, `${f} ${l}`, extra) });
  }
  objects.push({ name: 'g.vcf', data: 'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Dupont group\r\nX-ADDRESSBOOKSERVER-KIND:group\r\nUID:g\r\nEND:VCARD\r\n' });
  return book(objects);
}

const QUERIES = [
  'martin', 'MARTIN', 'dupont', 'dupond', 'elodie', 'Élodie', 'zoe', 'zoé', 'amelie', 'francois', 'noel', 'lefevre', 'garcon', 'celik', 'nunez', 'angstrom',
  'lukasz', 'soren', 'muller', 'renee', 'eve', 'a', 'é', 'ee', 'jean martin', 'martin jean', 'marie petit', 'elodie bernard', 'zed corp', 'societe generale', 'cafe', 'lune',
  'lyon', 'example.com', 'corp.example', 'mail.test', 'paul.1', '+33', '+33 6', '06 12', '12 34', '336123456', '+33 6 12 34', '9999999', 'brien', "o'brien",
  // numbers: contiguous digits across the groups of a formatted number, country codes, trunk 0, US formats
  '612', '555', '5678', '56 78', '1234', '+33', '+33 6', '+33 6 12 34 56 78', '0033 6', '06 12', '0612', '0612345678', '612345678', '33612', '(555) 123-4567', '5551234567', '123-4567', '555-123', '+1 555', '1555', '+44 20', '4420', '020', '0033', '66', '+',
  // Latin Extended-A and the letters Unicode does not decompose
  'sarka', 'šárka', 'zofie', 'žofie', 'rehor', 'řehoř', 'cwik', 'ćwik', 'dorde', 'đorđe', 'oeuvre', 'œuvre', 'ors', 'ő', 'aesir', 'æsir', 'thor', 'þór', 'ijsselmeer', 'strasse', 'straße', 'STRASSE', 'uveg', 'hal', 'noma', 'tor', 'lacki', 'łącki', 'gunes', 'sliwa', 'śl', 'brzeczyszczykiewicz', 'ss', 'ae', 'oe', 'ij', 'th', 'l', 'ł', 'ø', 'đ',
  'qqqq', 'dupont zzzz', 'amélie lefèvre', 'ÉVE', 'e', 'ma', 'rtin', '- ',
];

describe.each([[false, false], [true, false], [false, true], [true, true]])('equivalence on 300 generated cards (accentSensitive=%s, phone index=%s)', (accentSensitive, indexed) => {
  const st = generated(300);
  const reference = (q: string, limit: number) => {
    const all = st.books[0]!.objects.map((o) => parseVCard(o.data, { id: o.name })).filter((c) => !/Dupont group/.test(c.fullName));
    const cc = defaultCountry(all.map((c) => phoneTokens(c.phones))); // the default country of the whole book, as the service deduces it
    const ranked = all.map((c) => ({ c, r: matchRank(c, q, cc) })).filter((x) => x.r >= 0);
    ranked.sort((a, b) => a.r - b.r || a.c.fullName.localeCompare(b.c.fullName, undefined, { sensitivity: 'base' }) || (a.c.id < b.c.id ? -1 : a.c.id > b.c.id ? 1 : 0));
    return ranked.slice(0, limit).map((x) => x.c.uid);
  };
  it(`${QUERIES.length} queries give the same results with and without the server filter`, async () => {
    const t = setup(st, { accentSensitive }, indexed);
    let narrowed = 0;
    for (const q of QUERIES) {
      t.dav.reset();
      const got = (await t.svc.search(q, 100)).map((c) => c.uid);
      expect(got, `query ${JSON.stringify(q)}`).toEqual(reference(q, 100));
      if (t.dav.returned[0]! < 301) narrowed++;
    }
    if (accentSensitive) expect(narrowed).toBeGreaterThan(QUERIES.length / 2); // the filter really restricted most answers (a server that folds accents also matches the Latin Extended-A part)
    // Timeout: measured 2.5 s (accentSensitive=false) and 4.9-5.3 s (accentSensitive=true) on an idle machine, ~6.4-6.9 s under 8 busy CPU loops,
    // against the 5 s default; the reference re-parses 300 cards per query. Results were always equal: only the duration was at fault.
  }, 30_000);
  it('the raw pre-selection of long unfiltered lists (fallback, limit 1 so 300 > 3 + 50) changes nothing', async () => {
    const t = setup(st, { accentSensitive, failFilter: 500 }, indexed);
    for (const q of [...QUERIES, '0612345678', '33612', '611', '+33 6 1', '56 78']) {
      expect((await t.svc.search(q, 1)).map((c) => c.uid), `query ${JSON.stringify(q)}`).toEqual(reference(q, 1));
    }
  });
});

/* ---------------------------------------------------------------- default country of the book */

describe.each([[false], [true]])('mixed book: default country (phone index=%s)', (indexed) => {
  const tel = (n: string) => `TEL:${n}\r\n`;
  const mixed = () => book([
    { name: 'a.vcf', data: card('a', 'Alice Fr', tel('+33 6 12 34 56 78')) },
    { name: 'b.vcf', data: card('b', 'Bruno Fr', tel('+33 7 11 22 33 44')) },
    { name: 'c.vcf', data: card('c', 'Chloé Fr', tel('0033 6 12 00 11 22')) },
    { name: 'd.vcf', data: card('d', 'Dan Us', tel('+1 (555) 123-4567')) },
    { name: 'f.vcf', data: card('f', 'Farid National', tel('06 12 99 88 77')) },
    { name: 'h.vcf', data: card('h', 'Hugo National', tel('(555) 987-6543')) },
  ]);
  const found = async (q: string, limit = 20) => (await setup(mixed(), { accentSensitive: true }, indexed).svc.search(q, limit)).map((c) => c.fullName);

  it('+33 finds the national numbers, 0612 finds the +33 numbers, a +1 number is not confused', async () => {
    expect(await found('+33 6 12')).toEqual(['Alice Fr', 'Chloé Fr', 'Farid National']);
    expect(await found('0612')).toEqual(['Alice Fr', 'Chloé Fr', 'Farid National']);
    expect(await found('33612')).toEqual(['Alice Fr', 'Chloé Fr', 'Farid National']);
    expect(await found('+1 555')).toEqual(['Dan Us']);
    expect(await found('+44 6 12')).toEqual([]); // a query never sets a default country
  });
  it('the same through the raw pre-selection of a long unfiltered list (limit 1)', async () => {
    const t = setup(mixed(), { accentSensitive: true, failFilter: 500 }, indexed);
    expect((await t.svc.search('+33 6 12', 1)).map((c) => c.fullName)).toEqual(['Alice Fr']);
  });
  it('a name plus a number: the default country applies to the number too', async () => {
    expect(await found('farid 5678')).toEqual([]);
    expect(await found('farid 9988')).toEqual(['Farid National']);
  });
  it('without any international number nothing changes: +33 does not find 06', async () => {
    const t = setup(book([{ name: 'f.vcf', data: card('f', 'Farid National', tel('06 12 99 88 77')) }]), {}, indexed);
    expect(await t.svc.search('+33 6 12')).toEqual([]);
    expect((await t.svc.search('0612')).map((c) => c.fullName)).toEqual(['Farid National']);
  });
});
