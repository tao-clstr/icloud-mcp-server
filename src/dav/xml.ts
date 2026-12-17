/* Minimal XML reader for WebDAV multistatus responses (RFC 4918), CalDAV and CardDAV.
 *
 * Why not a general library: the Worker has a 10 ms CPU budget per request and a DAV answer is the one big text it
 * parses. This reader does one linear pass with indexOf, builds a small tree and nothing else.
 *
 * Deliberate limits (all safe for the servers it talks to):
 *  - Namespaces are not resolved: an element is known by its local name (`D:href`, `d:href` and `href` are the same).
 *    The few names this package reads (href, status, prop, displayname, resourcetype, calendar-data, ...) do not clash.
 *  - DOCTYPE and processing instructions are skipped, never interpreted: no entity is ever defined, so no entity
 *    expansion attack is possible. Only the five predefined entities and numeric references are decoded.
 *  - Mixed content is flattened: `text` is all the character data directly inside the element, in order.
 */

export interface XNode {
  /** Local name (prefix removed), case preserved. */
  name: string;
  attrs: Record<string, string> | null;
  children: XNode[];
  /** Character data directly inside the element (entities decoded, CDATA included), not trimmed. */
  text: string;
}

const MAX_DEPTH = 100;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** Decodes the predefined entities and numeric character references. Unknown references are left as they are. */
export function decodeEntities(s: string): string {
  if (s.indexOf('&') === -1) return s;
  return s.replace(/&(?:#(\d+)|#[xX]([0-9a-fA-F]+)|([a-zA-Z]+));/g, (m, dec: string | undefined, hex: string | undefined, name: string | undefined) => {
    if (name !== undefined) return ENTITIES[name] ?? m;
    const cp = dec !== undefined ? Number(dec) : parseInt(hex!, 16);
    if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff || (cp >= 0xd800 && cp < 0xe000)) return m;
    return String.fromCodePoint(cp);
  });
}

const isSpace = (c: number): boolean => c === 32 || c === 9 || c === 10 || c === 13;

/** Parses a document and returns its root element. Throws an Error on input without any element. */
export function parseXml(xml: string): XNode {
  const root: XNode = { name: '#document', attrs: null, children: [], text: '' };
  const stack: XNode[] = [root];
  const len = xml.length;
  let pos = 0;

  while (pos < len) {
    const lt = xml.indexOf('<', pos);
    const top = stack[stack.length - 1]!;
    if (lt === -1) { top.text += decodeEntities(xml.slice(pos)); break; }
    if (lt > pos) top.text += decodeEntities(xml.slice(pos, lt));
    const c1 = xml.charCodeAt(lt + 1);

    if (c1 === 33 /* ! */) {
      if (xml.startsWith('<!--', lt)) {
        const end = xml.indexOf('-->', lt + 4);
        pos = end === -1 ? len : end + 3;
      } else if (xml.startsWith('<![CDATA[', lt)) {
        const end = xml.indexOf(']]>', lt + 9);
        const stop = end === -1 ? len : end;
        top.text += xml.slice(lt + 9, stop);
        pos = end === -1 ? len : end + 3;
      } else { // DOCTYPE, possibly with an internal subset in brackets: skipped, never evaluated
        let i = lt + 2, depth = 0;
        for (; i < len; i++) {
          const c = xml.charCodeAt(i);
          if (c === 91) depth++; else if (c === 93) depth--; else if (c === 62 && depth <= 0) break;
        }
        pos = i + 1;
      }
      continue;
    }
    if (c1 === 63 /* ? */) {
      const end = xml.indexOf('?>', lt + 2);
      pos = end === -1 ? len : end + 2;
      continue;
    }
    if (c1 === 47 /* / */) {
      const end = xml.indexOf('>', lt + 2);
      const closeAt = end === -1 ? len : end;
      let name = xml.slice(lt + 2, closeAt).trim();
      const colon = name.indexOf(':');
      if (colon !== -1) name = name.slice(colon + 1);
      // lenient: close the nearest open element of that name; a stray close tag is ignored
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i]!.name === name) { stack.length = i; break; }
      }
      pos = closeAt + 1;
      continue;
    }

    // start tag
    let i = lt + 1;
    while (i < len) {
      const c = xml.charCodeAt(i);
      if (isSpace(c) || c === 62 || c === 47) break;
      i++;
    }
    let name = xml.slice(lt + 1, i);
    const colon = name.indexOf(':');
    if (colon !== -1) name = name.slice(colon + 1);
    const node: XNode = { name, attrs: null, children: [], text: '' };
    let selfClosing = false;
    for (;;) {
      while (i < len && isSpace(xml.charCodeAt(i))) i++;
      if (i >= len) break;
      const c = xml.charCodeAt(i);
      if (c === 62) { i++; break; }
      if (c === 47) { selfClosing = true; i = xml.indexOf('>', i); i = i === -1 ? len : i + 1; break; }
      const nameStart = i;
      while (i < len) {
        const cc = xml.charCodeAt(i);
        if (cc === 61 || isSpace(cc) || cc === 62 || cc === 47) break;
        i++;
      }
      let an = xml.slice(nameStart, i);
      while (i < len && isSpace(xml.charCodeAt(i))) i++;
      let value = '';
      if (xml.charCodeAt(i) === 61) {
        i++;
        while (i < len && isSpace(xml.charCodeAt(i))) i++;
        const q = xml.charCodeAt(i);
        if (q === 34 || q === 39) {
          const end = xml.indexOf(q === 34 ? '"' : "'", i + 1);
          const stop = end === -1 ? len : end;
          value = decodeEntities(xml.slice(i + 1, stop));
          i = stop + 1;
        } else {
          const vs = i;
          while (i < len && !isSpace(xml.charCodeAt(i)) && xml.charCodeAt(i) !== 62) i++;
          value = decodeEntities(xml.slice(vs, i));
        }
      }
      if (an.startsWith('xmlns')) continue; // namespace declarations carry no data for us
      const ac = an.indexOf(':');
      if (ac !== -1) an = an.slice(ac + 1);
      (node.attrs ??= {})[an] = value;
    }
    top.children.push(node);
    if (!selfClosing) {
      if (stack.length > MAX_DEPTH) throw new Error('XML nesting is too deep');
      stack.push(node);
    }
    pos = i;
  }

  const first = root.children[0];
  if (!first) throw new Error('No XML element in the response');
  return first;
}

/* ---------------------------------------------------------------- tree helpers */

export function child(n: XNode | undefined, name: string): XNode | undefined {
  if (!n) return undefined;
  for (const c of n.children) if (c.name === name) return c;
  return undefined;
}

export function childrenNamed(n: XNode | undefined, name: string): XNode[] {
  return n ? n.children.filter((c) => c.name === name) : [];
}

/** Trimmed text of an element, or undefined when absent or empty. */
export function textOf(n: XNode | undefined): string | undefined {
  if (!n) return undefined;
  const t = n.text.trim();
  return t === '' ? undefined : t;
}

/* ---------------------------------------------------------------- multistatus */

export interface DavResponse {
  /** The href exactly as the server sent it (absolute URL or absolute path). */
  href: string;
  /** Status of the response element itself (e.g. 404 for a deleted member in a sync report). */
  status?: number;
  /** Properties of the propstat blocks answered 2xx, by local name. */
  props: Map<string, XNode>;
}

const statusCode = (s: string | undefined): number | undefined => {
  const m = s ? /\s(\d{3})(?:\s|$)/.exec(s) : null;
  return m ? Number(m[1]) : undefined;
};

/** Reads a 207 multistatus body. A body that is not a multistatus yields an empty list. */
export function parseMultistatus(xml: string): DavResponse[] {
  return parseMultistatusToken(xml).responses;
}

/** Same, plus the `sync-token` of a sync-collection report (RFC 6578), a child of the multistatus itself. */
export function parseMultistatusToken(xml: string): { responses: DavResponse[]; syncToken?: string } {
  const root = parseXml(xml);
  if (root.name !== 'multistatus') return { responses: [] };
  const out: DavResponse[] = [];
  for (const r of root.children) {
    if (r.name !== 'response') continue;
    const props = new Map<string, XNode>();
    for (const ps of r.children) {
      if (ps.name !== 'propstat') continue;
      const st = statusCode(textOf(child(ps, 'status')));
      if (st !== undefined && (st < 200 || st >= 300)) continue;
      const prop = child(ps, 'prop');
      if (prop) for (const p of prop.children) if (!props.has(p.name)) props.set(p.name, p);
    }
    out.push({ href: textOf(child(r, 'href')) ?? '', status: statusCode(textOf(child(r, 'status'))), props });
  }
  const syncToken = textOf(child(root, 'sync-token'));
  return { responses: out, ...(syncToken ? { syncToken } : {}) };
}

/** Names of the elements inside a property such as resourcetype (`<d:collection/><c:calendar/>` gives collection, calendar). */
export const childNames = (n: XNode | undefined): string[] => (n ? n.children.map((c) => c.name) : []);
