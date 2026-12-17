/* Pure vCard helpers (3.0 / 4.0): parsing, generation, patching, escaping, folding, search normalisation.
 * No I/O. Lines that a patch does not touch are kept verbatim (PHOTO, item1.* groups, X- fields, URL, ADR...). */
import type { Contact, ContactInput } from './types.js';
import { UserError } from './types.js';
import { isNumberQuery, isPhoneWord, looksLikePhone, phonesMatch, queryForms } from './phone.js';

/** `name` is upper-case for lookups; `rawName` (when set) is the original spelling, kept on output. */
export interface VLine { group: string; name: string; params: string; value: string; rawName?: string }

/* ---------------- escaping, folding ---------------- */

/** Replaces every control character / line separator by a space: used for values that must stay on one line. */
export function singleLine(s: string): string {
  return String(s).replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim();
}

/** Escapes a TEXT value. CR/LF can never survive: they become the two characters `\n`, so no injected line is possible. */
export function escapeText(s: string): string {
  return String(s)
    .replace(/\r\n|\r|\n|\u2028|\u2029/g, '\n')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\n/g, '\\n');
}

export function unescapeText(s: string): string {
  return s.replace(/\\([\\;,nN])/g, (_m, c: string) => (c === 'n' || c === 'N' ? '\n' : c));
}

/** Splits on separators that are not backslash-escaped. */
export function splitUnescaped(value: string, sep: string): string[] {
  const out: string[] = [];
  let cur = '';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (ch === '\\' && i + 1 < value.length) { cur += ch + value[i + 1]; i++; continue; }
    if (ch === sep) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return out;
}

/** Folds a content line at 75 octets (RFC 6350 §3.2), never inside a UTF-8 sequence. */
export function foldLine(line: string): string {
  const enc = new TextEncoder();
  if (enc.encode(line).length <= 75) return line;
  const parts: string[] = [];
  let cur = '';
  let curBytes = 0;
  let limit = 75;
  for (const ch of line) {
    const b = enc.encode(ch).length;
    if (curBytes + b > limit) { parts.push(cur); cur = ''; curBytes = 0; limit = 74; }
    cur += ch;
    curBytes += b;
  }
  if (cur) parts.push(cur);
  return parts.join('\r\n ');
}

export function unfold(text: string): string[] {
  return text.replace(/\r\n|\r/g, '\n').replace(/\n[ \t]/g, '').split('\n');
}

/* ---------------- line parsing / serialising ---------------- */

export function parseLine(raw: string): VLine | undefined {
  let colon = raw.indexOf(':');
  if (colon > 0 && raw.indexOf('"') !== -1 && raw.indexOf('"') < colon) { // a quoted parameter value may contain a colon
    let inQuote = false;
    colon = -1;
    for (let i = 0; i < raw.length; i++) {
      const ch = raw.charCodeAt(i);
      if (ch === 34) inQuote = !inQuote;
      else if (ch === 58 && !inQuote) { colon = i; break; }
    }
  }
  if (colon <= 0) return undefined;
  const head = raw.slice(0, colon);
  const value = raw.slice(colon + 1);
  const semi = head.indexOf(';');
  const nameAndGroup = semi === -1 ? head : head.slice(0, semi);
  const params = semi === -1 ? '' : head.slice(semi + 1);
  const dot = nameAndGroup.indexOf('.');
  const group = dot === -1 ? '' : nameAndGroup.slice(0, dot);
  const rawName = (dot === -1 ? nameAndGroup : nameAndGroup.slice(dot + 1)).trim();
  if (!rawName) return undefined;
  return { group, name: rawName.toUpperCase(), params, value, rawName };
}

export function serializeLine(l: VLine): string {
  return `${l.group ? l.group + '.' : ''}${l.rawName ?? l.name}${l.params ? ';' + l.params : ''}:${l.value}`;
}

export function parseLines(text: string): VLine[] {
  const lines: VLine[] = [];
  let inside = false;
  for (const raw of unfold(text)) {
    if (!raw.trim()) continue;
    const l = parseLine(raw);
    if (!l) continue;
    if (l.name === 'BEGIN' && l.value.trim().toUpperCase() === 'VCARD') { if (inside) break; inside = true; }
    if (!inside) continue;
    lines.push(l);
    if (l.name === 'END' && l.value.trim().toUpperCase() === 'VCARD') break;
  }
  if (!lines.length || lines[0]!.name !== 'BEGIN') throw new Error('Not a vCard');
  return lines;
}

export function serializeLines(lines: VLine[]): string {
  return lines.map((l) => foldLine(serializeLine(l))).join('\r\n') + '\r\n';
}

/* ---------------- birthday ---------------- */

/** Canonical forms: `YYYY-MM-DD` or `--MM-DD` (no year). Throws UserError on anything else. */
export function normalizeBirthday(input: string): string {
  const s = input.trim();
  let m = /^(\d{4})-?(\d{2})-?(\d{2})(?:T.*)?$/.exec(s);
  let year: string | undefined;
  let mo: string;
  let d: string;
  if (m) { year = m[1]; mo = m[2]!; d = m[3]!; }
  else if ((m = /^--(\d{2})-?(\d{2})$/.exec(s))) { mo = m[1]!; d = m[2]!; }
  else throw new UserError('Birthday must look like 1990-01-02 or --01-02 (no year).');
  const mn = Number(mo), dn = Number(d);
  if (mn < 1 || mn > 12 || dn < 1 || dn > 31) throw new UserError('Birthday has an invalid month or day.');
  return year && year !== '1604' ? `${year}-${mo}-${d}` : `--${mo}-${d}`;
}

function parseBirthday(l: VLine): string {
  try { return normalizeBirthday(l.value); } catch { return l.value; }
}

function birthdayLine(canonical: string): VLine {
  if (canonical.startsWith('--')) return { group: '', name: 'BDAY', params: 'X-APPLE-OMIT-YEAR=1604', value: `1604-${canonical.slice(2)}` };
  return { group: '', name: 'BDAY', params: '', value: canonical };
}

/* ---------------- parsing ---------------- */

const get = (lines: VLine[], name: string): VLine | undefined => lines.find((l) => l.name === name);
const all = (lines: VLine[], name: string): VLine[] => lines.filter((l) => l.name === name);

function joinName(given?: string, family?: string): string {
  return [given, family].filter(Boolean).join(' ').trim();
}

function nameParts(lines: VLine[]): { family: string; given: string; rest: string[] } {
  const n = get(lines, 'N');
  const comps = n ? splitUnescaped(n.value, ';') : [];
  while (comps.length < 5) comps.push('');
  return { family: unescapeText(comps[0]!), given: unescapeText(comps[1]!), rest: comps.slice(2) };
}

export function isGroupCard(text: string): boolean {
  return /^X-ADDRESSBOOKSERVER-KIND:group/im.test(text.replace(/\r?\n[ \t]/g, ''));
}

export function parseVCard(text: string, meta: { id: string; etag?: string }): Contact {
  const lines = parseLines(text);
  const { family, given } = nameParts(lines);
  const org = get(lines, 'ORG');
  const orgText = org ? splitUnescaped(org.value, ';').map(unescapeText).map((s) => s.trim()).filter(Boolean).join(', ') : '';
  const fn = get(lines, 'FN');
  const emails = all(lines, 'EMAIL').map((l) => unescapeText(l.value).trim()).filter(Boolean);
  const phones = all(lines, 'TEL').map((l) => unescapeText(l.value).replace(/^tel:/i, '').trim()).filter(Boolean);
  const addresses = all(lines, 'ADR')
    .map((l) => splitUnescaped(l.value, ';').map(unescapeText).map((s) => s.replace(/\s*\n\s*/g, ', ').trim()).filter(Boolean).join(', '))
    .filter(Boolean);
  const bday = get(lines, 'BDAY');
  const note = get(lines, 'NOTE');
  const fullName = (fn ? unescapeText(fn.value).trim() : '') || joinName(given, family) || orgText || emails[0] || phones[0] || '';
  const c: Contact = { id: meta.id, uid: get(lines, 'UID')?.value.trim() ?? '', fullName, emails, phones };
  if (given) c.givenName = given;
  if (family) c.familyName = family;
  if (orgText) c.org = orgText;
  if (addresses.length) c.addresses = addresses;
  if (bday) c.birthday = parseBirthday(bday);
  if (note && note.value) c.note = unescapeText(note.value);
  if (meta.etag) c.etag = meta.etag;
  return c;
}

/* ---------------- generation ---------------- */

function computeFullName(i: { givenName?: string; familyName?: string; org?: string; emails?: string[]; phones?: string[] }): string {
  return joinName(i.givenName && singleLine(i.givenName), i.familyName && singleLine(i.familyName))
    || (i.org && singleLine(i.org)) || i.emails?.map(singleLine).find(Boolean) || i.phones?.map(singleLine).find(Boolean) || '';
}

const emailLine = (e: string): VLine => ({ group: '', name: 'EMAIL', params: 'TYPE=INTERNET', value: escapeText(singleLine(e)) });
const phoneLine = (p: string): VLine => ({ group: '', name: 'TEL', params: 'TYPE=VOICE', value: escapeText(singleLine(p)) });

export function generateVCard(input: ContactInput, uid: string, now: Date = new Date()): string {
  const emails = (input.emails ?? []).map(singleLine).filter(Boolean);
  const phones = (input.phones ?? []).map(singleLine).filter(Boolean);
  const given = input.givenName ? singleLine(input.givenName) : '';
  const family = input.familyName ? singleLine(input.familyName) : '';
  const org = input.org ? singleLine(input.org) : '';
  const fn = (input.fullName && singleLine(input.fullName)) || computeFullName({ givenName: given, familyName: family, org, emails, phones });
  if (!fn) throw new UserError('A contact needs at least a name, an organization, an email or a phone number.');
  const lines: VLine[] = [
    { group: '', name: 'BEGIN', params: '', value: 'VCARD' },
    { group: '', name: 'VERSION', params: '', value: '3.0' },
    { group: '', name: 'PRODID', params: '', value: '-//icloud-mcp//EN' },
    { group: '', name: 'UID', params: '', value: singleLine(uid) },
    { group: '', name: 'N', params: '', value: `${escapeText(family)};${escapeText(given)};;;` },
    { group: '', name: 'FN', params: '', value: escapeText(fn) },
  ];
  if (org) {
    lines.push({ group: '', name: 'ORG', params: '', value: escapeText(org) });
    if (!given && !family) lines.push({ group: '', name: 'X-ABShowAs', params: '', value: 'COMPANY' });
  }
  for (const e of emails) lines.push(emailLine(e));
  for (const p of phones) lines.push(phoneLine(p));
  if (input.birthday) lines.push(birthdayLine(normalizeBirthday(input.birthday)));
  if (input.note) lines.push({ group: '', name: 'NOTE', params: '', value: escapeText(input.note) });
  lines.push({ group: '', name: 'REV', params: '', value: now.toISOString().replace(/\.\d+Z$/, 'Z') });
  lines.push({ group: '', name: 'END', params: '', value: 'VCARD' });
  return serializeLines(lines);
}

/* ---------------- patching ---------------- */

function insertBeforeEnd(lines: VLine[], l: VLine): void {
  let idx = lines.length;
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i]!.name === 'END') { idx = i; break; }
  lines.splice(idx, 0, l);
}

function removeAll(lines: VLine[], name: string): VLine[] {
  return lines.filter((l) => l.name !== name);
}

/** Drops groups (`item1.`) that only keep an X-ABLabel after one of their fields was removed. */
function dropOrphanLabels(lines: VLine[]): VLine[] {
  const live = new Set(lines.filter((l) => l.group && l.name !== 'X-ABLABEL').map((l) => l.group));
  return lines.filter((l) => !(l.group && l.name === 'X-ABLABEL' && !live.has(l.group)));
}

/** Replaces the set of EMAIL/TEL lines by `wanted`. A line whose value is still wanted is kept as is (labels and groups survive). */
function replaceMulti(lines: VLine[], name: 'EMAIL' | 'TEL', wanted: string[], make: (v: string) => VLine): VLine[] {
  const key = (v: string): string => {
    const t = unescapeText(v).replace(/^tel:/i, '').trim();
    if (name === 'EMAIL') return t.toLowerCase();
    const d = digitsOnly(t);
    return d || t;
  };
  const wantedKeys = wanted.map(singleLine).filter(Boolean);
  const seen = new Set<string>();
  const kept = lines.filter((l) => {
    if (l.name !== name) return true;
    const k = key(l.value);
    if (!wantedKeys.some((w) => key(w) === k) || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const out = dropOrphanLabels(kept);
  for (const w of wantedKeys) {
    const k = key(w);
    if (seen.has(k)) continue;
    seen.add(k);
    insertBeforeEnd(out, make(w));
  }
  return out;
}

/**
 * Applies only the fields present in `patch`; every other line of the card is preserved verbatim.
 * - undefined = untouched. An empty string clears org / note / birthday. An empty array clears emails / phones.
 * - emails / phones REPLACE the whole set (entries still present keep their original line, labels included).
 * - givenName / familyName update the matching N components (others kept); FN is recomputed unless fullName is given.
 */
export function applyPatch(text: string, patch: ContactInput, now: Date = new Date()): string {
  let lines = parseLines(text);
  const before = nameParts(lines);

  if (patch.givenName !== undefined || patch.familyName !== undefined) {
    const n = get(lines, 'N');
    const comps = n ? splitUnescaped(n.value, ';') : [];
    while (comps.length < 5) comps.push('');
    if (patch.familyName !== undefined) comps[0] = escapeText(singleLine(patch.familyName));
    if (patch.givenName !== undefined) comps[1] = escapeText(singleLine(patch.givenName));
    const value = comps.slice(0, 5).join(';');
    if (n) n.value = value;
    else lines.splice(1, 0, { group: '', name: 'N', params: '', value });
  }

  if (patch.org !== undefined) {
    const o = singleLine(patch.org);
    lines = removeAll(lines, 'ORG');
    if (o) insertBeforeEnd(lines, { group: '', name: 'ORG', params: '', value: escapeText(o) });
  }

  const after = nameParts(lines);
  const orgNow = get(lines, 'ORG');
  const orgText = orgNow ? splitUnescaped(orgNow.value, ';').map(unescapeText).join(', ').trim() : '';
  if (patch.fullName !== undefined && singleLine(patch.fullName)) {
    lines = removeAll(lines, 'FN');
    lines.splice(1, 0, { group: '', name: 'FN', params: '', value: escapeText(singleLine(patch.fullName)) });
  } else if ((patch.givenName !== undefined || patch.familyName !== undefined || patch.fullName === '')
    && (after.given !== before.given || after.family !== before.family || patch.fullName === '')) {
    const fn = joinName(after.given, after.family) || orgText;
    if (fn) {
      lines = removeAll(lines, 'FN');
      lines.splice(1, 0, { group: '', name: 'FN', params: '', value: escapeText(fn) });
    }
  }

  if (patch.emails !== undefined) lines = replaceMulti(lines, 'EMAIL', patch.emails, emailLine);
  if (patch.phones !== undefined) lines = replaceMulti(lines, 'TEL', patch.phones, phoneLine);

  if (patch.note !== undefined) {
    lines = removeAll(lines, 'NOTE');
    if (patch.note) insertBeforeEnd(lines, { group: '', name: 'NOTE', params: '', value: escapeText(patch.note) });
  }
  if (patch.birthday !== undefined) {
    lines = removeAll(lines, 'BDAY');
    if (patch.birthday) insertBeforeEnd(lines, birthdayLine(normalizeBirthday(patch.birthday)));
  }

  lines = removeAll(lines, 'REV');
  insertBeforeEnd(lines, { group: '', name: 'REV', params: '', value: now.toISOString().replace(/\.\d+Z$/, 'Z') });
  return serializeLines(lines);
}

/* ---------------- search ---------------- */

/** Letters that Unicode does not decompose into a base letter and a mark: folded by hand (Latin-1 Supplement, Latin Extended-A). */
const LATIN_FOLD: Record<string, string> = {
  'æ': 'ae', 'ð': 'd', 'ø': 'o', 'þ': 'th', 'ß': 'ss', 'đ': 'd', 'ħ': 'h', 'ı': 'i', 'ĳ': 'ij', 'ĸ': 'k', 'ŀ': 'l', 'ł': 'l',
  'ŋ': 'n', 'œ': 'oe', 'ŧ': 't', 'ſ': 's',
};
const LATIN_FOLD_RE = new RegExp(`[${Object.keys(LATIN_FOLD).join('')}]`, 'g');

/** Accent-free, lower-case folding of a string: NFD without marks, then the table above (ł -> l, ø -> o, ß -> ss, œ -> oe...). Applied to the query AND to the card. */
export function foldLatin(s: string): string {
  return s.normalize('NFD').replace(/\p{M}+/gu, '').toLowerCase().replace(LATIN_FOLD_RE, (c) => LATIN_FOLD[c]!);
}

/** The folding table, for the generation of the spellings sent to the server. */
export const latinFoldTable: Readonly<Record<string, string>> = LATIN_FOLD;

/** Lower-case, accent-free form used for matching. */
export function normalizeForSearch(s: string): string {
  if (!/[^\x00-\x7f]/.test(s)) return s.toLowerCase().replace(/\s+/g, ' ').trim(); // plain ASCII: nothing to decompose
  return foldLatin(s).replace(/\s+/g, ' ').trim();
}

export function digitsOnly(s: string): string {
  return s.replace(/\D/g, '');
}

function haystack(c: Contact): string {
  return normalizeForSearch([c.fullName, c.givenName, c.familyName, c.org, ...c.emails, ...c.phones, c.note].filter(Boolean).join('\n'));
}

/** Returns a relevance rank (lower is better) or -1 when the contact does not match. All query words must match. `defaultCc`: default country calling code of the address book (see src/phone.ts). */
export function matchRank(c: Contact, query: string, defaultCc = ''): number {
  const q = normalizeForSearch(query);
  if (!q) return 0;
  const hay = haystack(c);
  const tokens = q.split(' ');
  // a number written in several words ("06 12 34") is one number: looked for in the digits of the numbers, not word by word
  if (isNumberQuery(q)) { if (!phonesMatch(c.phones, queryForms(q), defaultCc)) return -1; }
  else {
    const tokenOk = tokens.every((t) => hay.includes(t) || (isPhoneWord(t) && phonesMatch(c.phones, queryForms(t), defaultCc)));
    // a one-word number ("5678", "(555)123-4567") is also looked for in the digits of the numbers
    if (!tokenOk && !(looksLikePhone(q) && phonesMatch(c.phones, queryForms(q), defaultCc))) return -1;
  }
  const name = normalizeForSearch(c.fullName);
  if (name.startsWith(q)) return 0;
  const nameWords = [name, ...[c.givenName, c.familyName].filter(Boolean).map((x) => normalizeForSearch(x!))];
  if (tokens.every((t) => nameWords.some((w) => w.startsWith(t) || w.split(' ').some((p) => p.startsWith(t))))) return 1;
  if (name.includes(q)) return 2;
  if (tokens.every((t) => name.includes(t))) return 3;
  return 4;
}
