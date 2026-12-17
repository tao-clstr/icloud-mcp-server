/* Members of a REPORT answer. */
import { resolveHref } from './http.js';
import { parseMultistatus, textOf } from './xml.js';

export interface DavObject { url: string; etag?: string; data: string }

/** The members of a REPORT answer that carry a payload under the property `prop`. */
export function objectsOf(xml: string, requestUrl: string, prop: 'calendar-data' | 'address-data'): DavObject[] {
  const out: DavObject[] = [];
  for (const r of parseMultistatus(xml)) {
    const data = r.props.get(prop)?.text;
    if (!data || !data.trim()) continue;
    const etag = textOf(r.props.get('getetag'));
    out.push({ url: resolveHref(r.href, requestUrl), ...(etag ? { etag } : {}), data });
  }
  return out;
}
