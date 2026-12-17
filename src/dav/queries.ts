/* Request bodies for PROPFIND and REPORT. */

const NS = 'xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:card="urn:ietf:params:xml:ns:carddav" xmlns:cs="http://calendarserver.org/ns/" xmlns:ca="http://apple.com/ns/ical/"';
const XML = '<?xml version="1.0" encoding="utf-8"?>';

/** `props` is a space-separated list of prefixed names (d:displayname c:supported-calendar-component-set ...). */
export function propfindBody(props: string): string {
  return `${XML}<d:propfind ${NS}><d:prop>${props.split(/\s+/).filter(Boolean).map((p) => `<${p}/>`).join('')}</d:prop></d:propfind>`;
}

/** `YYYYMMDDTHHMMSSZ`, the form CalDAV expects in a time-range. */
export function davUtc(d: Date): string {
  return d.toISOString().slice(0, 19).replace(/[-:]/g, '') + 'Z';
}

const escAttr = (s: string): string => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/** calendar-query for one component type, optionally restricted to a time range evaluated by the server. */
export function calendarQueryBody(component: 'VEVENT' | 'VTODO', range?: { start: Date; end: Date }): string {
  const tr = range ? `<c:time-range start="${davUtc(range.start)}" end="${davUtc(range.end)}"/>` : '';
  return `${XML}<c:calendar-query ${NS}><d:prop><d:getetag/><c:calendar-data/></d:prop>` +
    `<c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="${component}">${tr}</c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;
}

/** Server-side restriction of an addressbook-query: a card is returned when any of `fields` contains any of the `text`s. */
export interface AddressbookFilter { fields: readonly string[]; text: string | readonly string[] }

const escText = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The prop-filters of a group; a group object that is a module constant (the big Latin Extended-A one) is built once. */
const filterXml = new WeakMap<AddressbookFilter, string>();
function groupXml(g: AddressbookFilter): string {
  const hit = filterXml.get(g);
  if (hit !== undefined) return hit;
  const parts: string[] = [];
  for (const field of g.fields) {
    for (const text of typeof g.text === 'string' ? [g.text] : g.text) {
      parts.push(`<card:prop-filter name="${escAttr(field)}"><card:text-match collation="i;unicode-casemap" match-type="contains">${escText(text)}</card:text-match></card:prop-filter>`);
    }
  }
  const xml = parts.join('');
  if (parts.length > 100) filterXml.set(g, xml);
  return xml;
}

/**
 * addressbook-query. With `props`, asks for those vCard properties only (partial retrieval). With `filter` (one or several,
 * OR-ed), the server returns only the cards where a listed property contains the text (RFC 6352 10.5, collation
 * `i;unicode-casemap`: case-insensitive, not accent-insensitive). Without `filter`, every card is returned.
 */
export function addressbookQueryBody(props?: readonly string[], filter?: AddressbookFilter | readonly AddressbookFilter[]): string {
  const data = props && props.length ? `<card:address-data>${props.map((p) => `<card:prop name="${escAttr(p)}"/>`).join('')}</card:address-data>` : '<card:address-data/>';
  const groups: readonly AddressbookFilter[] = !filter ? [] : 'fields' in filter ? [filter] : filter;
  const inner = groups.map(groupXml).join('');
  const f = inner ? `<card:filter test="anyof">${inner}</card:filter>` : '';
  return `${XML}<card:addressbook-query ${NS}><d:prop><d:getetag/>${data}</d:prop>${f}</card:addressbook-query>`;
}

/** addressbook-multiget: the listed cards (hrefs as paths or URLs), with the given vCard properties only (all when none). */
export function addressbookMultigetBody(props: readonly string[] | undefined, hrefs: readonly string[]): string {
  const data = props && props.length ? `<card:address-data>${props.map((p) => `<card:prop name="${escAttr(p)}"/>`).join('')}</card:address-data>` : '<card:address-data/>';
  return `${XML}<card:addressbook-multiget ${NS}><d:prop><d:getetag/>${data}</d:prop>${hrefs.map((h) => `<d:href>${escText(h)}</d:href>`).join('')}</card:addressbook-multiget>`;
}

/** sync-collection (RFC 6578), level 1, ETags only. An empty token asks for the whole collection. */
export function syncCollectionBody(token: string): string {
  return `${XML}<d:sync-collection ${NS}><d:sync-token>${escText(token)}</d:sync-token><d:sync-level>1</d:sync-level><d:prop><d:getetag/></d:prop></d:sync-collection>`;
}
