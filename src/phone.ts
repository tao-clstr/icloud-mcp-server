/* Phone number matching shared by the local ranking (`matchRank`), the raw-card pre-filter and the phone index.
 *
 * Normalization (documented, deliberately simple): every number is reduced to digit strings, called its forms.
 *   - as written:     "+33 6 12 34 56 78" -> 33612345678 (separators, "+", "(", ")" and "tel:" are dropped)
 *   - international:  written with "+" or a leading "00": the digits after the prefix are the international form
 *   - national:       the international form without the country calling code (taken from the ITU list, which is
 *                     prefix-free: 1 and 7 are one digit, the codes in CC2 are two, every other code has three),
 *                     with and without the national trunk "0" ("612345678", "0612345678"); the "0" is not added for
 *                     the +1 and +7 zones, whose trunk prefix is not 0
 *   - written nationally with a trunk "0": also the same digits without it ("0612345678" -> "612345678")
 * Examples: "+33 6 12 34 56 78" -> 33612345678, 612345678, 0612345678; "06 12 34 56 78" -> 0612345678, 612345678;
 * "+1 (555) 123-4567" -> 15551234567, 5551234567.
 * Default country of an address book: the country calling code that occurs most often among the INTERNATIONAL numbers
 * (written with "+" or "00") of the book (`defaultCountry`; tie: the longest code, then the smallest; no international
 * number: no default). With a default country, a NATIONAL number (no "+", no "00") also gets its international form:
 * the digits without the trunk "0" (kept for any zone but +1 and +7) after the code, "06 12 34 56 78" with +33 ->
 * 33612345678. A number that already starts with the code and is long enough (code + 8 digits or more) is read as
 * international written without "+", not prefixed twice; bare numbers under 6 digits get nothing. The default is only
 * the one deduced from the book: a query never sets one, and a book without international number behaves as before.
 * A query matches a number when the digits of the query are a substring of one of its forms. So "+33 6 12" finds
 * "+33 6 12 34 56 78" and, in a book whose default country is +33, "06 12 34 56 78" too; "0612" finds both. A "+1" number
 * is never found by "+33 ...". Digits are compared as strings; nothing is validated, so a malformed number only
 * produces forms that are never wrong substrings of its own digits. */

/** Two-digit country calling codes (the codes starting with 1 or 7 have one digit, all the others three). */
const CC2 = new Set('20 27 30 31 32 33 34 36 39 40 41 43 44 45 46 47 48 49 51 52 53 54 55 56 57 58 60 61 62 63 64 65 66 81 82 84 86 90 91 92 93 94 95 98'.split(' '));

export const digitsOf = (s: string): string => s.replace(/\D/g, '');

/** Length of the country calling code at the start of an international number (digits only). */
function ccLength(intl: string): number {
  if (intl[0] === '1' || intl[0] === '7') return 1;
  return CC2.has(intl.slice(0, 2)) ? 2 : 3;
}

/** Digits after "+" or "00" when the number is written internationally and long enough, else ''. */
function internationalDigits(token: string): string {
  const t = token.trim().replace(/^tel:/i, '').trim();
  const d = digitsOf(t);
  const intl = t.startsWith('+') ? d : d.startsWith('00') ? d.slice(2) : '';
  return intl.length >= 5 ? intl : '';
}

/** The digit string of a number as it is kept in an index to be able to recompute its forms: "+" then the digits when written with "+", else the digits as written ('' under 3 digits). */
export function phoneToken(raw: string): string {
  const t = raw.trim().replace(/^tel:/i, '').trim();
  const d = digitsOf(t);
  return d.length < 3 ? '' : t.startsWith('+') ? '+' + d : d;
}

/** The tokens of several numbers, joined with `|` (never in a digit string). */
export const phoneTokens = (phones: readonly string[]): string => [...new Set(phones.map(phoneToken).filter(Boolean))].join('|');

/** Default country calling code of a book from the tokens of its cards (one `phoneTokens` string per card): the most frequent among the international numbers; tie: the longest code, then the smallest; '' when no number is international. */
export function defaultCountry(cards: Iterable<string>): string {
  const count = new Map<string, number>();
  for (const raw of cards) {
    if (!raw) continue;
    for (const tok of raw.split('|')) {
      const intl = internationalDigits(tok);
      if (intl) { const cc = intl.slice(0, ccLength(intl)); count.set(cc, (count.get(cc) ?? 0) + 1); }
    }
  }
  let best = '', bestN = 0;
  for (const [cc, n] of count) {
    if (n > bestN || (n === bestN && (cc.length > best.length || (cc.length === best.length && cc < best)))) { best = cc; bestN = n; }
  }
  return best;
}

/** The digit strings a stored number can be found by (at least 3 digits each; see the header). `defaultCc`: default country of the book. */
export function phoneForms(raw: string, defaultCc = ''): string[] {
  const t = raw.trim().replace(/^tel:/i, '').trim();
  const d = digitsOf(t);
  if (d.length < 3) return d ? [d] : [];
  const forms = new Set<string>([d]);
  let intl = t.startsWith('+') ? d : d.startsWith('00') ? d.slice(2) : '';
  // a national number that already starts with the default code (written without "+"): international, not prefixed twice
  if (defaultCc && !intl && d.startsWith(defaultCc) && d.length >= defaultCc.length + 8) intl = d;
  if (intl.length >= 5) {
    forms.add(intl);
    const cc = ccLength(intl);
    const national = intl.slice(cc);
    const bare = national.replace(/^0+/, '');
    if (national.length >= 3) forms.add(national);
    if (bare.length >= 3) {
      forms.add(bare);
      if (intl[0] !== '1' && intl[0] !== '7') forms.add('0' + bare);
    }
  } else {
    if (d[0] === '0' && d[1] !== '0') forms.add(d.slice(1));
    if (defaultCc && !d.startsWith('00')) {
      // national number: the international form with the default country (no trunk "0" after the code)
      const bare = d[0] === '0' ? d.slice(1) : d;
      if (bare.length >= 6 && !(d[0] === '0' && (defaultCc === '1' || defaultCc === '7'))) forms.add(defaultCc + bare);
    }
  }
  return [...forms].filter((f) => f.length >= 3);
}

/** The digit strings a query word is looked for: its digits, and without a leading "00" (the international prefix). */
export function queryForms(raw: string): string[] {
  const t = raw.trim();
  const d = digitsOf(t);
  if (d.length < 3) return [];
  const out = [d];
  if (!t.startsWith('+') && d.startsWith('00') && d.length - 2 >= 3) out.push(d.slice(2));
  return out;
}

/** A word that can be a phone number or a part of one (same test as the one used for the words of a query). */
export const isPhoneWord = (t: string): boolean => /^[\d+().\-]+$/.test(t) && digitsOf(t).length >= 3;

/** A whole query that looks like a phone number: at least 3 digits and nothing but digits and `+ ( ) - . space`. */
export const looksLikePhone = (q: string): boolean => /^[\d+().\-\s]+$/.test(q.trim()) && digitsOf(q).length >= 3;

/** A whole query that is a number written in several words ("+33 6 07 22", "06 12 34"): it is looked for as one number (its digits), never word by word. */
export const isNumberQuery = (q: string): boolean => looksLikePhone(q) && /\s/.test(q.trim());

/** True when one of the stored numbers contains one of the digit strings of `wanted` (from `queryForms`); `defaultCc`: default country of the book. */
export function phonesMatch(phones: readonly string[], wanted: readonly string[], defaultCc = ''): boolean {
  if (!wanted.length) return false;
  for (const p of phones) for (const f of phoneForms(p, defaultCc)) for (const w of wanted) if (f.includes(w)) return true;
  return false;
}

/** The forms of every number of a card, joined as stored in the index (`|` never occurs in a digit string). */
export const joinForms = (phones: readonly string[], defaultCc = ''): string => [...new Set(phones.flatMap((p) => phoneForms(p, defaultCc)))].join('|');

/** Same as `joinForms`, from the `phoneTokens` of a card (the index recomputes its forms from them when the default country changes). */
export const formsFromTokens = (tokens: string, defaultCc = ''): string => tokens ? joinForms(tokens.split('|'), defaultCc) : '';
