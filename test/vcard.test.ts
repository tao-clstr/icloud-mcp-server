import { describe, expect, it } from 'vitest';
import { applyPatch, foldLine, generateVCard, matchRank, normalizeBirthday, parseVCard } from '../src/vcard.js';

const PHOTO = 'PHOTO;ENCODING=b;TYPE=JPEG:/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAAIAAgDASIAAhEBAxEB';
const FOLDED_PHOTO = foldLine(PHOTO);

const CARD = [
  'BEGIN:VCARD',
  'VERSION:3.0',
  'PRODID:-//Apple Inc.//iOS 17//EN',
  'N:Dupont;Hélène;Marie;Dr.;',
  'FN:Dr. Hélène Dupont',
  'ORG:Société Générale\\; Paris;Département IT;',
  'item1.EMAIL;type=INTERNET;type=pref:helene@example.com',
  'item1.X-ABLabel:_$!<Other>!$_',
  'EMAIL;type=INTERNET;type=HOME:h.dupont@example.org',
  'TEL;type=CELL;type=VOICE;type=pref:+33 6 12 34 56 78',
  'TEL;type=HOME;type=VOICE:(01) 23-45-67-89',
  'ADR;type=HOME;type=pref:;;12 rue de la Paix;Paris;;75002;France',
  'URL;type=pref:https://example.com',
  'NOTE:Ligne 1\\nLigne 2\\, avec virgule',
  'BDAY:1990-01-02',
  'X-CUSTOM:keep me',
  FOLDED_PHOTO,
  'UID:ABCD-1234',
  'END:VCARD',
  '',
].join('\r\n');

const meta = { id: 'id1', etag: '"e1"' };

describe('parseVCard', () => {
  const c = parseVCard(CARD, meta);
  it('reads names, org, emails, phones', () => {
    expect(c.fullName).toBe('Dr. Hélène Dupont');
    expect(c.givenName).toBe('Hélène');
    expect(c.familyName).toBe('Dupont');
    expect(c.org).toBe('Société Générale; Paris, Département IT');
    expect(c.emails).toEqual(['helene@example.com', 'h.dupont@example.org']);
    expect(c.phones).toEqual(['+33 6 12 34 56 78', '(01) 23-45-67-89']);
    expect(c.uid).toBe('ABCD-1234');
    expect(c.etag).toBe('"e1"');
  });
  it('reads address, note, birthday', () => {
    expect(c.addresses).toEqual(['12 rue de la Paix, Paris, 75002, France']);
    expect(c.note).toBe('Ligne 1\nLigne 2, avec virgule');
    expect(c.birthday).toBe('1990-01-02');
  });
  it('handles --MMDD and Apple omit-year birthdays', () => {
    const base = 'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:A\r\n';
    expect(parseVCard(base + 'BDAY:--0102\r\nEND:VCARD', meta).birthday).toBe('--01-02');
    expect(parseVCard(base + 'BDAY;X-APPLE-OMIT-YEAR=1604:1604-03-04\r\nEND:VCARD', meta).birthday).toBe('--03-04');
  });
  it('reads vCard 4.0 with tel: URIs', () => {
    const c4 = parseVCard('BEGIN:VCARD\r\nVERSION:4.0\r\nFN:Jo\r\nTEL;VALUE=uri:tel:+1-555-0100\r\nEND:VCARD', meta);
    expect(c4.phones).toEqual(['+1-555-0100']);
  });
});

describe('generateVCard', () => {
  it('produces a valid card that reparses identically', () => {
    const text = generateVCard({ givenName: 'Zoë', familyName: "O'Brien; Jr", org: 'A, B; C', emails: ['z@example.com'], phones: ['+1 555 0100', '555 0101'], note: 'a\nb, c', birthday: '1985-12-31' }, 'UID-1');
    expect(text.startsWith('BEGIN:VCARD\r\nVERSION:3.0\r\n')).toBe(true);
    expect(text.endsWith('END:VCARD\r\n')).toBe(true);
    for (const l of text.split('\r\n')) expect(new TextEncoder().encode(l).length).toBeLessThanOrEqual(75);
    const c = parseVCard(text, meta);
    expect(c).toMatchObject({ uid: 'UID-1', fullName: "Zoë O'Brien; Jr", givenName: 'Zoë', familyName: "O'Brien; Jr", org: 'A, B; C', emails: ['z@example.com'], phones: ['+1 555 0100', '555 0101'], note: 'a\nb, c', birthday: '1985-12-31' });
  });
  it('computes FN from org / email and rejects empty input', () => {
    expect(parseVCard(generateVCard({ org: 'Acme' }, 'U'), meta).fullName).toBe('Acme');
    expect(parseVCard(generateVCard({ emails: ['x@example.com'] }, 'U'), meta).fullName).toBe('x@example.com');
    expect(() => generateVCard({}, 'U')).toThrow(/needs at least/);
  });
  it('writes a year-less birthday the Apple way', () => {
    const text = generateVCard({ givenName: 'A', birthday: '--01-02' }, 'U');
    expect(text).toContain('BDAY;X-APPLE-OMIT-YEAR=1604:1604-01-02');
    expect(parseVCard(text, meta).birthday).toBe('--01-02');
    expect(() => normalizeBirthday('02/01/1990')).toThrow();
  });
  it('neutralises CRLF injection', () => {
    const evil = 'Bob\r\nTEL:666\r\nEND:VCARD\r\nBEGIN:VCARD';
    const text = generateVCard({ givenName: evil, emails: ['a@example.com\r\nTEL:777'], note: 'x\r\nTEL:888', phones: ['1\nTEL:999'] }, 'U');
    const names = text.split('\r\n').map((l) => l.split(/[;:]/)[0]);
    expect(names.filter((n) => n === 'BEGIN')).toHaveLength(1);
    expect(names.filter((n) => n === 'END')).toHaveLength(1);
    expect(parseVCard(text, meta).phones).toHaveLength(1); // only the declared phone
    expect(text).not.toMatch(/^TEL:/m);
    const patched = applyPatch(text, { note: 'y\r\nTEL:555', givenName: 'Z\r\nTEL:444' });
    expect(patched).not.toMatch(/^TEL:/m);
  });
});

describe('applyPatch', () => {
  it('keeps photo, labels, url, X- fields and groups when patching', () => {
    const out = applyPatch(CARD, { note: 'new note', org: 'NewCo' });
    const c = parseVCard(out, meta);
    expect(c.note).toBe('new note');
    expect(c.org).toBe('NewCo');
    expect(c.emails).toEqual(['helene@example.com', 'h.dupont@example.org']);
    expect(out.replace(/\r\n /g, '')).toContain(PHOTO);
    expect(out).toContain('item1.X-ABLabel:_$!<Other>!$_');
    expect(out).toContain('item1.EMAIL;type=INTERNET;type=pref:helene@example.com');
    expect(out).toContain('URL;type=pref:https://example.com');
    expect(out).toContain('X-CUSTOM:keep me');
    expect(out).toContain('ADR;type=HOME;type=pref:;;12 rue de la Paix;Paris;;75002;France');
    expect(out).toContain('UID:ABCD-1234');
    expect(c.fullName).toBe('Dr. Hélène Dupont');
  });
  it('replaces emails, keeps lines still wanted, drops orphan labels', () => {
    const out = applyPatch(CARD, { emails: ['h.dupont@example.org', 'new@example.com'] });
    expect(parseVCard(out, meta).emails).toEqual(['h.dupont@example.org', 'new@example.com']);
    expect(out).not.toContain('X-ABLabel');
    expect(out).toContain('EMAIL;type=INTERNET;type=HOME:h.dupont@example.org');
    const kept = applyPatch(CARD, { emails: ['HELENE@example.com'] });
    expect(kept).toContain('item1.X-ABLabel');
  });
  it('replaces phones (digits comparison) and clears with empty array', () => {
    const out = applyPatch(CARD, { phones: ['0123456789', '+33 1 00'] });
    const c = parseVCard(out, meta);
    expect(c.phones).toEqual(['(01) 23-45-67-89', '+33 1 00']);
    expect(parseVCard(applyPatch(CARD, { phones: [] }), meta).phones).toEqual([]);
  });
  it('updates name parts, recomputes FN, keeps other N components', () => {
    const out = applyPatch(CARD, { givenName: 'Éloïse' });
    expect(out).toContain('N:Dupont;Éloïse;Marie;Dr.;');
    expect(parseVCard(out, meta).fullName).toBe('Éloïse Dupont');
    expect(parseVCard(applyPatch(CARD, { givenName: 'X', fullName: 'Custom' }), meta).fullName).toBe('Custom');
  });
  it('clears note and birthday with empty strings', () => {
    const c = parseVCard(applyPatch(CARD, { note: '', birthday: '' }), meta);
    expect(c.note).toBeUndefined();
    expect(c.birthday).toBeUndefined();
  });
  it('output lines respect the 75-octet limit', () => {
    for (const l of applyPatch(CARD, { note: 'é'.repeat(200) }).split('\r\n')) expect(new TextEncoder().encode(l).length).toBeLessThanOrEqual(75);
  });
});

describe('search matching', () => {
  const c = parseVCard(CARD, meta);
  it('ignores case and accents', () => {
    expect(matchRank(c, 'helene')).toBeGreaterThanOrEqual(0);
    expect(matchRank(c, 'HÉLÈNE dupont')).toBeGreaterThanOrEqual(0);
    expect(matchRank(c, 'societe generale')).toBeGreaterThanOrEqual(0);
    expect(matchRank(c, 'zzz')).toBe(-1);
  });
  it('matches phones by digits only', () => {
    expect(matchRank(c, '0123456789')).toBeGreaterThanOrEqual(0);
    expect(matchRank(c, '33612345678')).toBeGreaterThanOrEqual(0);
    expect(matchRank(c, '+33 6 12')).toBeGreaterThanOrEqual(0);
    expect(matchRank(c, '999999')).toBe(-1);
  });
  it('matches note and email; ranks name prefix first', () => {
    expect(matchRank(c, 'avec virgule')).toBeGreaterThanOrEqual(0);
    expect(matchRank(c, 'example.org')).toBeGreaterThanOrEqual(0);
    expect(matchRank(c, 'dr. hel')).toBe(0);
    expect(matchRank(c, 'example.org')).toBeGreaterThan(matchRank(c, 'dupont'));
  });
});
