import { describe, expect, it } from 'vitest';
import { child, childNames, childrenNamed, decodeEntities, parseMultistatus, parseXml, textOf } from '../src/dav/xml.js';

const wrap = (inner: string, ns = 'xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"'): string => `<?xml version="1.0" encoding="UTF-8"?><D:multistatus ${ns}>${inner}</D:multistatus>`;

describe('parseXml', () => {
  it('ignores namespace prefixes, whatever they are', () => {
    for (const [p, c] of [['D', 'C'], ['d', 'cal'], ['ns0', 'ns1'], ['', 'x']] as const) {
      const pre = (n: string, q: string) => (q ? `${q}:${n}` : n);
      const xml = `<${pre('multistatus', p)} xmlns${p ? ':' + p : ''}="DAV:"><${pre('response', p)}><${pre('href', p)}>/a/</${pre('href', p)}><${pre('propstat', p)}><${pre('prop', p)}><${pre('displayname', p)}>Home</${pre('displayname', p)}><${c}:calendar-data xmlns:${c}="urn:ietf:params:xml:ns:caldav">X</${c}:calendar-data></${pre('prop', p)}><${pre('status', p)}>HTTP/1.1 200 OK</${pre('status', p)}></${pre('propstat', p)}></${pre('response', p)}></${pre('multistatus', p)}>`;
      const r = parseMultistatus(xml);
      expect(r).toHaveLength(1);
      expect(r[0]!.href).toBe('/a/');
      expect(textOf(r[0]!.props.get('displayname'))).toBe('Home');
      expect(textOf(r[0]!.props.get('calendar-data'))).toBe('X');
    }
  });

  it('decodes the predefined entities and numeric references', () => {
    expect(decodeEntities('a &amp; b &lt;c&gt; &quot;d&quot; &apos;e&apos; &#233; &#x1F600; &unknown; &#xZZ;')).toBe('a & b <c> "d" \'e\' \u00e9 \u{1F600} &unknown; &#xZZ;');
    const n = parseXml('<a x="1 &amp; 2">&lt;b&gt;</a>');
    expect(n.text).toBe('<b>');
    expect(n.attrs).toEqual({ x: '1 & 2' });
  });

  it('keeps CDATA verbatim, including markup and entities, and mixes it with text', () => {
    const n = parseXml('<a>x<![CDATA[<b>&amp; ]]]]><![CDATA[>]]>y</a>');
    expect(n.text).toBe('x<b>&amp; ]]>y');
    expect(n.children).toHaveLength(0);
  });

  it('handles self-closing elements, comments, processing instructions and a DOCTYPE without expanding entities', () => {
    const n = parseXml('<?xml version="1.0"?><!-- hi --><!DOCTYPE a [<!ENTITY boom "&boom;&boom;">]><a><b/><c></c><!-- x --><d>&boom;</d></a>');
    expect(childNames(n)).toEqual(['b', 'c', 'd']);
    expect(textOf(child(n, 'd'))).toBe('&boom;');
  });

  it('reads attributes with either quote and keeps the text of a multi-line calendar-data intact', () => {
    const ics = 'BEGIN:VCALENDAR\r\nSUMMARY:Caf\u00e9 &amp; cr\u00e8me\r\nEND:VCALENDAR\r\n';
    const n = parseXml(`<r><x a='1' b="2">${ics}</x></r>`);
    expect(child(n, 'x')!.attrs).toEqual({ a: '1', b: '2' });
    expect(textOf(child(n, 'x'))).toBe(ics.replace('&amp;', '&').trim());
  });

  it('rejects malformed or hostile input without hanging', () => {
    expect(() => parseXml('')).toThrow(/No XML element/);
    expect(() => parseXml('plain text')).toThrow();
    // a truncated body is read as far as it goes rather than failing the whole call
    expect(parseXml('<a><b>x</b>').children.map((c) => c.name)).toEqual(['b']);
    expect(() => parseXml('<a>'.repeat(5000) + '</a>'.repeat(5000))).toThrow(/deep/i);
  });
});

describe('parseMultistatus', () => {
  it('keeps only the 2xx propstat and lists each response with its own status', () => {
    const r = parseMultistatus(wrap(`
      <D:response><D:href>/cal/home/</D:href>
        <D:propstat><D:prop><D:displayname>Home</D:displayname></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>
        <D:propstat><D:prop><D:getctag/></D:prop><D:status>HTTP/1.1 404 Not Found</D:status></D:propstat>
      </D:response>
      <D:response><D:href>/cal/gone.ics</D:href><D:status>HTTP/1.1 404 Not Found</D:status></D:response>`));
    expect(r.map((x) => x.href)).toEqual(['/cal/home/', '/cal/gone.ics']);
    expect([...r[0]!.props.keys()]).toEqual(['displayname']);
    expect(r[1]!.status).toBe(404);
  });

  it('exposes the element names inside a property (resourcetype)', () => {
    const r = parseMultistatus(wrap('<D:response><D:href>/a/</D:href><D:propstat><D:prop><D:resourcetype><D:collection/><C:calendar/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>'));
    expect(childNames(r[0]!.props.get('resourcetype'))).toEqual(['collection', 'calendar']);
    expect(childrenNamed(r[0]!.props.get('resourcetype'), 'calendar')).toHaveLength(1);
  });

  it('returns an empty list for something that is not a multistatus, and for an empty one', () => {
    expect(parseMultistatus('<html><body>Bad gateway</body></html>')).toEqual([]);
    expect(parseMultistatus(wrap(''))).toEqual([]);
  });

  it('decodes accents and encoded hrefs as sent', () => {
    const r = parseMultistatus(wrap('<D:response><D:href>/card/Caf%C3%A9 &amp; Co.vcf</D:href></D:response>'));
    expect(r[0]!.href).toBe('/card/Caf%C3%A9 & Co.vcf');
  });
});
