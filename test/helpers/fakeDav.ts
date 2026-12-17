/* Fake CalDAV/CardDAV server, written as a pure `Request -> Response` handler so it can run in-process (unit tests,
 * CPU profiling) or behind a real HTTP socket (the workerd end-to-end test, see test/worker-dav.test.ts).
 * It answers what iCloud answers for the requests the services send: PROPFIND (principal, home sets, collection
 * lists, collection properties), REPORT (calendar-query with a time-range, addressbook-query with partial
 * address-data, multiget) and PUT / DELETE with ETag handling. */

export interface FakeObject {
  name: string;
  data: string;
  /** Time span of the object (epoch ms); used to answer a `<time-range>` filter. Undefined = always matches. */
  from?: number;
  to?: number;
}
export interface FakeCalendar { href: string; name: string; comps: string[]; color?: string; ctag?: string; subscribed?: boolean; objects: FakeObject[] }
export interface FakeBook { href: string; name?: string; objects: FakeObject[] }
export interface FakeDavState { calendars: FakeCalendar[]; books: FakeBook[] }
export interface FakeHit { method: string; path: string; depth?: string; body: string; auth: boolean; host: string }

export const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/* ------------------------------------------------------------------ data builders */

export const EVENT_WEEKLY = [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//EN', 'BEGIN:VEVENT', 'UID:weekly-1', 'DTSTAMP:20261201T100000Z',
  'DTSTART:20261214T100000Z', 'DTEND:20261214T110000Z', 'RRULE:FREQ=WEEKLY;COUNT=10', 'SUMMARY:Weekly standup',
  'END:VEVENT', 'END:VCALENDAR', '',
].join('\r\n');
export const EVENT_ONCE = [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//EN', 'BEGIN:VEVENT', 'UID:once-1', 'DTSTAMP:20261201T100000Z',
  'DTSTART:20261220T180000Z', 'DTEND:20261220T190000Z', 'SUMMARY:Dinner at Zoé\'s', 'LOCATION:Paris',
  'END:VEVENT', 'END:VCALENDAR', '',
].join('\r\n');
export const TODO = [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//EN', 'BEGIN:VTODO', 'UID:todo-1', 'DTSTAMP:20261201T100000Z',
  'SUMMARY:Buy milk', 'DUE:20261218T090000Z', 'STATUS:NEEDS-ACTION', 'END:VTODO', 'END:VCALENDAR', '',
].join('\r\n');

export const card = (uid: string, name: string, extra = ''): string =>
  `BEGIN:VCARD\r\nVERSION:3.0\r\nN:${name};;;;\r\nFN:${name}\r\nUID:${uid}\r\n${extra}END:VCARD\r\n`;

/** The small data set of the end-to-end test. */
export function smallState(): FakeDavState {
  return {
    calendars: [
      { href: '/cal/home/', name: 'Home', comps: ['VEVENT'], color: '#FF0000FF', ctag: 'ctag-home-1', objects: [
        { name: 'weekly-1.ics', data: EVENT_WEEKLY, from: Date.UTC(2026, 11, 14, 10), to: Date.UTC(2027, 1, 15) },
        { name: 'once-1.ics', data: EVENT_ONCE, from: Date.UTC(2026, 11, 20, 18), to: Date.UTC(2026, 11, 20, 19) },
      ] },
      { href: '/cal/todos/', name: 'Reminders', comps: ['VTODO'], ctag: 'ctag-todos-1', objects: [{ name: 'todo-1.ics', data: TODO }] },
    ],
    books: [{ href: '/card/main/', name: 'card', objects: [
      { name: 'a.vcf', data: card('a', 'Élodie Martin', 'TEL:+33 6 11 22 33 44\r\nEMAIL:elodie@example.com\r\n') },
      { name: 'b.vcf', data: card('b', 'Bob Zed') },
      { name: 'g.vcf', data: 'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Martin group\r\nX-ADDRESSBOOKSERVER-KIND:group\r\nUID:g\r\nEND:VCARD\r\n' },
    ] }],
  };
}

const PARIS_TZ = [
  'BEGIN:VTIMEZONE', 'TZID:Europe/Paris', 'BEGIN:DAYLIGHT', 'TZOFFSETFROM:+0100', 'RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU',
  'DTSTART:19810329T020000', 'TZNAME:UTC+2', 'TZOFFSETTO:+0200', 'END:DAYLIGHT', 'BEGIN:STANDARD', 'TZOFFSETFROM:+0200',
  'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU', 'DTSTART:19961027T030000', 'TZNAME:UTC+1', 'TZOFFSETTO:+0100', 'END:STANDARD', 'END:VTIMEZONE',
];

const p2 = (n: number): string => String(n).padStart(2, '0');
const wall = (ms: number): string => { const d = new Date(ms); return `${d.getUTCFullYear()}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())}T${p2(d.getUTCHours())}${p2(d.getUTCMinutes())}00`; };

/** An event the way iCloud writes it: full VTIMEZONE, alarm, Apple extension properties. `startMs` is a Paris wall time read as UTC. */
export function icloudEvent(i: number, startMs: number, opts: { rrule?: string; allDay?: boolean } = {}): string {
  const endMs = startMs + 3600_000;
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Apple Inc.//iPhone OS 17.5//EN', 'CALSCALE:GREGORIAN'];
  if (!opts.allDay) lines.push(...PARIS_TZ);
  lines.push('BEGIN:VEVENT', 'CREATED:20261105T101010Z');
  if (opts.allDay) lines.push(`DTEND;VALUE=DATE:${wall(startMs + 86400000).slice(0, 8)}`, 'DTSTAMP:20261105T101010Z', `DTSTART;VALUE=DATE:${wall(startMs).slice(0, 8)}`);
  else lines.push(`DTEND;TZID=Europe/Paris:${wall(endMs)}`, 'DTSTAMP:20261105T101010Z', `DTSTART;TZID=Europe/Paris:${wall(startMs)}`);
  lines.push('LAST-MODIFIED:20261105T101010Z', `LOCATION:12 rue de la Paix\\, 75002 Paris`, 'SEQUENCE:0', `SUMMARY:Réunion projet ${i}`,
    'TRANSP:OPAQUE', `UID:EV-${i}-0000-4000-8000-000000000000`, 'X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC',
    `DESCRIPTION:Ordre du jour\\n- point 1\\n- point 2\\, avec un point-virgule\\; et des accents éàù`);
  if (opts.rrule) lines.push(`RRULE:${opts.rrule}`);
  lines.push('BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:Rappel', 'TRIGGER:-PT15M', 'UID:ALARM-' + i, 'X-WR-ALARMUID:ALARM-' + i, 'END:VALARM', 'END:VEVENT', 'END:VCALENDAR', '');
  return lines.join('\r\n');
}

/** A realistic account: several event calendars, a todo list, a CardDAV book with photos on a share of the cards. */
export function realisticState(o: { calendars?: number; eventsPerCalendar?: number; contacts?: number; photoShare?: number; photoBytes?: number } = {}): FakeDavState {
  const nCal = o.calendars ?? 5, nEv = o.eventsPerCalendar ?? 60, nCon = o.contacts ?? 400, photoShare = o.photoShare ?? 0.3, photoBytes = o.photoBytes ?? 12_000;
  const base = Date.UTC(2026, 11, 14, 9); // Mon 14 Dec 2026, 09:00
  const calendars: FakeCalendar[] = [];
  let n = 0;
  for (let c = 0; c < nCal; c++) {
    const objects: FakeObject[] = [];
    for (let e = 0; e < nEv; e++, n++) {
      // spread over ~14 months around the window: about one event in eight falls in the first week
      const dayOffset = ((e * 7 + c * 3) % 60) - 8; // -8 .. 51 days
      const start = base + dayOffset * 86400000 + (e % 8) * 3600000;
      const recurring = e % 15 === 0;
      const data = icloudEvent(n, start, recurring ? { rrule: 'FREQ=WEEKLY;BYDAY=MO,WE' } : e % 11 === 0 ? { allDay: true } : {});
      objects.push({ name: `EV-${n}.ics`, data, from: start - 3600_000, to: recurring ? Date.UTC(2027, 11, 31) : start + 2 * 3600_000 });
    }
    calendars.push({ href: `/cal/c${c}/`, name: `Calendar ${c}`, comps: ['VEVENT'], color: '#FF2D55FF', ctag: `ctag-${c}`, objects });
  }
  calendars.push({ href: '/cal/todos/', name: 'Reminders', comps: ['VTODO'], ctag: 'ctag-todos', objects: [{ name: 'todo-1.ics', data: TODO }] });
  const photo = (i: number): string => {
    const b64 = (String.fromCharCode(65 + (i % 26)) + 'Zm9vYmFyYmF6').repeat(Math.ceil(photoBytes / 12)).slice(0, photoBytes);
    const folded = (b64.match(/.{1,74}/g) ?? []).join('\r\n ');
    return `PHOTO;ENCODING=b;TYPE=JPEG:${folded}\r\n`;
  };
  const objects: FakeObject[] = [];
  for (let i = 0; i < nCon; i++) {
    const name = `Contact${i} Famille${i % 40}`;
    const extra = `ORG:Société ${i % 25};\r\nTEL;type=CELL;type=VOICE;type=pref:+33 6 ${p2(i % 100)} 22 33 44\r\nitem1.EMAIL;type=INTERNET;type=pref:c${i}@example.com\r\nitem1.X-ABLabel:_$!<Work>!$_\r\nADR;type=HOME;type=pref:;;${i} rue de la Paix;Paris;;75002;France\r\nBDAY:1985-04-${p2(1 + (i % 28))}\r\nNOTE:Rencontré à Lyon\\, 2019\r\nREV:2026-11-02T10:11:12Z\r\nPRODID:-//Apple Inc.//iOS 17.5//EN\r\n${i < nCon * photoShare ? photo(i) : ''}`;
    objects.push({ name: `C-${i}.vcf`, data: card(`C-${i}`, name, extra) });
  }
  objects.push({ name: 'group.vcf', data: 'BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Famille\r\nX-ADDRESSBOOKSERVER-KIND:group\r\nUID:grp\r\nEND:VCARD\r\n' });
  return { calendars, books: [{ href: '/card/main/', name: 'card', objects }] };
}

/* ------------------------------------------------------------------ handler */

export interface FakeDav {
  state: FakeDavState;
  hits: FakeHit[];
  /** Number of objects returned by each REPORT since the last `reset()` (a filtered query returns fewer). */
  returned: number[];
  handle(req: Request): Promise<Response>;
  /** Hits of the last `reset()` window as "METHOD path" strings. */
  summary(): string[];
  /** The object was changed in place: it gets a new ETag. */
  touch(o: FakeObject): void;
  reset(): void;
}

const xmlUtcToMs = (s: string): number => {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/.exec(s);
  return m ? Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!) : Number.NaN;
};

export interface FakeDavOptions {
  latencyMs?: number;
  requireAuth?: boolean;
  /** Answer 400 to an address-data request that lists properties (a server without partial retrieval). */
  rejectPartial?: boolean;
  /** Answer this status to an addressbook-query that carries a `<prop-filter>` (a server that cannot filter). */
  failFilter?: number;
  /** Compare filter text without folding accents (RFC 5051 i;unicode-casemap folds case only). Default: accents are folded too. */
  accentSensitive?: boolean;
  /** Do not return an ETag header on PUT (the server modified the data: the client must read it back). */
  noPutEtag?: boolean;
  /** Answer a sync-collection REPORT with 403 `supported-report` (a server without RFC 6578). */
  syncUnsupported?: boolean;
  /** Return the calendar and address book homes as absolute URLs on this host (iCloud's pNN-caldav.icloud.com). */
  homeHost?: string;
}

export function createFakeDav(state: FakeDavState, opts: FakeDavOptions = {}): FakeDav {
  const hits: FakeHit[] = [];
  const returned: number[] = [];
  let etagSeq = 1;
  const etags = new WeakMap<FakeObject, string>();
  const etagOf = (o: FakeObject): string => { let e = etags.get(o); if (!e) { e = `"e${etagSeq++}"`; etags.set(o, e); } return e; };

  /* sync-collection (RFC 6578): a snapshot of name -> ETag per revision; the token is the revision, a change is found by comparing snapshots,
   * so objects replaced in `state` directly are seen like PUT / DELETE. */
  const history = new Map<FakeBook, Array<Map<string, string>>>();
  const snapshots = (b: FakeBook): Array<Map<string, string>> => {
    let h = history.get(b);
    if (!h) { h = [new Map()]; history.set(b, h); }
    const cur = new Map(b.objects.map((o) => [o.name, etagOf(o)] as const));
    const last = h[h.length - 1]!;
    if (cur.size !== last.size || [...cur].some(([k, v]) => last.get(k) !== v)) h.push(cur);
    return h;
  };

  const multistatus = (items: string[]): string =>
    `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:card="urn:ietf:params:xml:ns:carddav" xmlns:cs="http://calendarserver.org/ns/" xmlns:ca="http://apple.com/ns/ical/">${items.join('')}</d:multistatus>`;
  const resp = (href: string, props: string): string =>
    `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
  const objResp = (href: string, o: FakeObject, kind: 'c' | 'card', data: string): string => {
    const tag = kind === 'c' ? 'calendar-data' : 'address-data';
    return resp(href, `<d:getetag>${etagOf(o)}</d:getetag><${kind}:${tag}>${esc(data)}</${kind}:${tag}>`);
  };
  /** Emulates partial address-data: keeps BEGIN/END/VERSION and the requested properties only. */
  const partialCard = (data: string, names: string[]): string => {
    if (names.length === 0) return data;
    const keep = new Set(names.map((n) => n.toUpperCase()));
    const unfolded = data.replace(/\r?\n[ \t]/g, '');
    return unfolded.split(/\r?\n/).filter((l) => {
      if (!l) return false;
      const name = l.split(/[;:]/)[0]!.replace(/^[^.]*\./, '').toUpperCase();
      return name === 'BEGIN' || name === 'END' || name === 'VERSION' || keep.has(name);
    }).join('\r\n') + '\r\n';
  };

  const fold = (x: string): string => {
    const lower = x.toLowerCase();
    return opts.accentSensitive ? lower : lower.normalize('NFD').replace(/\p{M}+/gu, '');
  };
  const unesc = (x: string): string => x.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  /** `<prop-filter name=X><text-match ...>t</text-match>...</prop-filter>` blocks of an addressbook-query, as [name, texts]. */
  const propFilters = (xml: string): Array<[string, string[]]> =>
    [...xml.matchAll(/<(?:\w+:)?prop-filter\b[^>]*\bname="([^"]+)"[^>]*>([\s\S]*?)<\/(?:\w+:)?prop-filter>/g)]
      .map((m) => [m[1]!.toUpperCase(), [...m[2]!.matchAll(/<(?:\w+:)?text-match\b[^>]*>([^<]*)</g)].map((t) => unesc(t[1]!))]);
  /** anyof: the card matches when one listed property contains one of the texts (match-type contains). */
  const cardMatches = (data: string, filters: Array<[string, string[]]>): boolean => {
    const lines = data.replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
    return filters.some(([name, texts]) => lines.some((l) => {
      const i = l.indexOf(':');
      if (i < 0 || l.slice(0, i).split(';')[0]!.replace(/^[^.]*\./, '').toUpperCase() !== name) return false;
      const value = fold(l.slice(i + 1));
      return texts.some((t) => value.includes(fold(t)));
    }));
  };

  const handle = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const path = url.pathname;
    const body = await req.text();
    if (opts.latencyMs) await new Promise((r) => setTimeout(r, opts.latencyMs));
    const hasAuth = /^Basic /.test(req.headers.get('authorization') ?? '');
    hits.push({ method: req.method, path, depth: req.headers.get('depth') ?? undefined, body, auth: hasAuth, host: url.host });
    const send = (status: number, xml: string, headers: Record<string, string> = {}): Response =>
      new Response(status === 204 || status === 301 || status === 302 ? null : xml, { status, headers: { 'content-type': 'application/xml; charset=utf-8', ...headers } });
    if ((opts.requireAuth ?? true) && !hasAuth) return send(401, '');
    if (path.startsWith('/.well-known/')) return send(301, '', { location: '/' });

    if (req.method === 'PROPFIND') {
      if (path === '/') return send(207, multistatus([resp('/', '<d:current-user-principal><d:href>/principal/</d:href></d:current-user-principal>')]));
      if (path === '/principal/') {
        return send(207, multistatus([resp('/principal/', /addressbook-home-set/.test(body)
          ? `<card:addressbook-home-set><d:href>${opts.homeHost ? `https://${opts.homeHost}:443` : ''}/card/</d:href></card:addressbook-home-set>`
          : `<c:calendar-home-set><d:href>${opts.homeHost ? `https://${opts.homeHost}:443` : ''}/cal/</d:href></c:calendar-home-set>`)]));
      }
      if (path === '/cal/') {
        return send(207, multistatus([
          resp('/cal/', '<d:resourcetype><d:collection/></d:resourcetype>'),
          ...state.calendars.map((c) => resp(c.href,
            `<d:displayname>${esc(c.name)}</d:displayname><d:resourcetype><d:collection/><c:calendar/>${c.subscribed ? '<cs:subscribed/>' : ''}</d:resourcetype>` +
            `<c:supported-calendar-component-set>${c.comps.map((n) => `<c:comp name="${n}"/>`).join('')}</c:supported-calendar-component-set>` +
            (c.color ? `<ca:calendar-color>${c.color}</ca:calendar-color>` : '') + (c.ctag ? `<cs:getctag>${c.ctag}</cs:getctag>` : '') +
            '<d:sync-token>http://example.com/sync/1</d:sync-token>')),
        ]));
      }
      if (path === '/card/') {
        return send(207, multistatus([
          resp('/card/', '<d:resourcetype><d:collection/></d:resourcetype>'),
          ...state.books.map((bk) => resp(bk.href, `<d:displayname>${bk.name ?? 'card'}</d:displayname><d:resourcetype><d:collection/><card:addressbook/></d:resourcetype>`)),
        ]));
      }
      if (state.calendars.some((c) => c.href === path)) {
        return send(207, multistatus([resp(path, '<d:supported-report-set><d:supported-report><d:report><c:calendar-query/></d:report></d:supported-report></d:supported-report-set>')]));
      }
      if (state.books.some((bk) => bk.href === path)) {
        const bk = state.books.find((b) => b.href === path)!;
        if (/getetag/.test(body) && req.headers.get('depth') === '1') {
          return send(207, multistatus([resp(path, '<d:getetag>"book"</d:getetag>'), ...bk.objects.map((o) => resp(path + o.name, `<d:getetag>${etagOf(o)}</d:getetag>`))]));
        }
        return send(207, multistatus([resp(path, `<d:supported-report-set><d:supported-report><d:report><card:addressbook-query/></d:report></d:supported-report>${opts.syncUnsupported ? '' : '<d:supported-report><d:report><d:sync-collection/></d:report></d:supported-report>'}</d:supported-report-set>`)]));
      }
      return send(404, '');
    }

    if (req.method === 'GET') {
      const dir = path.slice(0, path.lastIndexOf('/') + 1), name = path.slice(dir.length);
      const o = (state.calendars.find((c) => c.href === dir) ?? state.books.find((b) => b.href === dir))?.objects.find((x) => x.name === name);
      if (!o) return send(404, '');
      return send(200, o.data, { 'content-type': name.endsWith('.vcf') ? 'text/vcard' : 'text/calendar', etag: etagOf(o) });
    }

    if (req.method === 'REPORT') {
      if (opts.rejectPartial && /<(?:\w+:)?prop name=/.test(body)) return send(400, '');
      const cal = state.calendars.find((c) => c.href === path);
      const book = state.books.find((bk) => bk.href === path);
      const target = cal ?? book;
      if (!target) return send(404, '');
      if (book && /sync-collection/.test(body)) {
        if (opts.syncUnsupported) return send(403, '<?xml version="1.0"?><d:error xmlns:d="DAV:"><d:supported-report/></d:error>');
        const tok = /<(?:\w+:)?sync-token[^>]*>([^<]*)</.exec(body)?.[1] ?? '';
        const h = snapshots(book);
        const m = /^fake-sync-(\d+)$/.exec(tok);
        const rev = tok === '' ? 0 : m ? Number(m[1]) : -1;
        if (rev < 0 || rev >= h.length) return send(403, '<?xml version="1.0"?><d:error xmlns:d="DAV:"><d:valid-sync-token/></d:error>');
        const base = h[rev]!, cur = h[h.length - 1]!;
        const items: string[] = [];
        if (rev === 0) items.push(resp(path, '<d:getetag>"book"</d:getetag>'));
        for (const [name, etag] of cur) if (base.get(name) !== etag) items.push(resp(path + name, `<d:getetag>${etag}</d:getetag>`));
        for (const name of base.keys()) if (!cur.has(name)) items.push(`<d:response><d:href>${path + name}</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response>`);
        return send(207, multistatus(items).replace('</d:multistatus>', `<d:sync-token>fake-sync-${h.length - 1}</d:sync-token></d:multistatus>`));
      }
      const kind = cal ? 'c' : 'card';
      const wanted = [...body.matchAll(/<(?:\w+:)?href[^>]*>([^<]+)</g)].map((m) => m[1]!);
      let objs = target.objects.filter((o) => wanted.length === 0 || wanted.includes(path + o.name));
      const tr = /<(?:\w+:)?time-range\b([^>]*)\/?>/.exec(body);
      if (tr) {
        const s = xmlUtcToMs(/start="([^"]+)"/.exec(tr[1]!)?.[1] ?? ''), e = xmlUtcToMs(/end="([^"]+)"/.exec(tr[1]!)?.[1] ?? '');
        objs = objs.filter((o) => o.from === undefined || o.to === undefined || (o.from < e && o.to > s));
      }
      // VTODO filter: only objects containing a VTODO when the query names the component
      const comp = /comp-filter name="(VEVENT|VTODO)"/.exec(body)?.[1];
      if (comp) objs = objs.filter((o) => o.data.includes(`BEGIN:${comp}`));
      const pf = kind === 'card' ? propFilters(body) : [];
      if (pf.length) {
        if (opts.failFilter) return send(opts.failFilter, '');
        objs = objs.filter((o) => cardMatches(o.data, pf));
      }
      returned.push(objs.length);
      const props = [...body.matchAll(/<(?:\w+:)?prop name="([^"]+)"/g)].map((m) => m[1]!);
      return send(207, multistatus(objs.map((o) => objResp(path + o.name, o, kind, kind === 'card' ? partialCard(o.data, props) : o.data))));
    }

    if (req.method === 'PUT' || req.method === 'DELETE') {
      const dir = path.slice(0, path.lastIndexOf('/') + 1), name = path.slice(dir.length);
      const target = state.calendars.find((c) => c.href === dir) ?? state.books.find((b) => b.href === dir);
      if (!target) return send(404, '');
      const i = target.objects.findIndex((o) => o.name === name);
      const ifMatch = req.headers.get('if-match'), ifNone = req.headers.get('if-none-match');
      if (req.method === 'DELETE') {
        if (i < 0) return send(404, '');
        if (ifMatch && ifMatch !== etagOf(target.objects[i]!)) return send(412, '');
        target.objects.splice(i, 1);
        return send(204, '');
      }
      if (i >= 0 && ifNone === '*') return send(412, '');
      if (i >= 0 && ifMatch && ifMatch !== etagOf(target.objects[i]!)) return send(412, '');
      const obj: FakeObject = { name, data: body };
      if (i >= 0) target.objects[i] = obj; else target.objects.push(obj);
      return send(i >= 0 ? 204 : 201, '', opts.noPutEtag ? {} : { etag: etagOf(obj) });
    }
    return send(405, '');
  };

  return {
    state, hits, returned, handle,
    touch: (o) => { etags.delete(o); },
    summary: () => hits.map((h) => `${h.method} ${h.path}`),
    reset: () => { hits.length = 0; returned.length = 0; },
  };
}

/** A `fetch` that talks to the fake in-process, whatever the host of the URL. */
export function fakeFetch(dav: FakeDav): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => dav.handle(new Request(input as RequestInfo, init))) as typeof fetch;
}
