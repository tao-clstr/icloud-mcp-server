/* The tool definitions are built once per process and shared by the throw-away server of every request. These tests pin what a client
 * sees (names, JSON Schemas, annotations: test/fixtures/tools-snapshot.json was taken from the code that built them on every request),
 * that the cached `tools/list` is exactly what the SDK itself produces, and that requests running at the same time never mix. */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { buildMcpServer, type McpOptions } from '../src/mcp.js';
import type { Backend } from '../src/types.js';
import { stubBackendFactory } from './stubBackend.js';

const snapshot = JSON.parse(readFileSync(new URL('./fixtures/tools-snapshot.json', import.meta.url), 'utf8')) as Record<string, Array<{ name: string }>>;
const stub = (): Backend => stubBackendFactory({ appleId: 'a@example.com', appPassword: 'aaaa-bbbb-cccc-dddd' });

async function handle(backend: Backend, opts: McpOptions, method: string, params: unknown, id = 1): Promise<{ result?: any; error?: any }> {
  const server = buildMcpServer(backend, opts);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  const res = await transport.handleRequest(new Request('http://localhost/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  }));
  return (await res.json()) as { result?: any; error?: any };
}

const MODES: Array<[string, McpOptions, number]> = [
  ['normal', {}, 18],
  ['readOnly', { readOnly: true }, 9],
  ['sendDisabled', { sendEnabled: false }, 17],
];

describe.each([['SDK handler', false], ['cached list', true]])('tools/list (%s)', (_label, staticToolList) => {
  it.each(MODES)('%s mode: same tools, JSON Schemas and annotations as before the definitions were hoisted', async (mode, opts, count) => {
    const { result } = await handle(stub(), { ...opts, staticToolList }, 'tools/list', {});
    expect(result.tools).toHaveLength(count);
    expect(snapshot[mode]).toHaveLength(count);
    expect(result.tools).toEqual(snapshot[mode]);
    // the order is part of what a client sees
    expect(result.tools.map((t: { name: string }) => t.name)).toEqual(snapshot[mode]!.map((t) => t.name));
  });

  it('read-only mode lists only read-only tools, normal mode lists the 18 tools', async () => {
    const all = (await handle(stub(), { staticToolList }, 'tools/list', {})).result.tools;
    const ro = (await handle(stub(), { readOnly: true, staticToolList }, 'tools/list', {})).result.tools;
    expect(all.map((t: { name: string }) => t.name)).toContain('mail_send');
    expect(ro.every((t: { annotations: { readOnlyHint: boolean } }) => t.annotations.readOnlyHint === true)).toBe(true);
    expect(all.filter((t: { annotations: { readOnlyHint: boolean } }) => t.annotations.readOnlyHint).map((t: { name: string }) => t.name)).toEqual(ro.map((t: { name: string }) => t.name));
  });
});

it('the schemas are shared: a new server registers the very same zod objects', async () => {
  const a = buildMcpServer(stub()) as unknown as { _registeredTools: Record<string, { inputSchema: unknown }> };
  const b = buildMcpServer(stub()) as unknown as { _registeredTools: Record<string, { inputSchema: unknown }> };
  for (const name of Object.keys(a._registeredTools)) expect(b._registeredTools[name]!.inputSchema, name).toBe(a._registeredTools[name]!.inputSchema);
  expect(Object.keys(a._registeredTools)).toHaveLength(18);
});

describe('requests that run at the same time', () => {
  /** A backend that answers after `delay` ms and says whose it is. */
  const tagged = (tag: string, delay: number): Backend => {
    const b = stub();
    const wait = () => new Promise((r) => setTimeout(r, delay));
    b.calendar.listCalendars = async () => { await wait(); return [{ id: `cal-${tag}`, name: tag, readOnly: false }]; };
    b.contacts.search = async (q: string) => { await wait(); return [{ id: `c-${tag}`, fullName: `${tag}:${q}`, emails: [], phones: [] }] as never; };
    return b;
  };

  it('never mix their answers, their ids or their modes', async () => {
    const jobs: Array<Promise<{ result?: any; error?: any }>> = [];
    const expected: string[] = [];
    for (let i = 0; i < 12; i++) {
      const tag = `t${i}`;
      const delay = (12 - i) * 3; // the last one started finishes first
      if (i % 3 === 0) { jobs.push(handle(tagged(tag, delay), { staticToolList: true }, 'tools/call', { name: 'calendar_list_calendars', arguments: {} }, 100 + i)); expected.push(`cal-${tag}`); }
      else if (i % 3 === 1) { jobs.push(handle(tagged(tag, delay), {}, 'tools/call', { name: 'contacts_search', arguments: { query: `q${i}` } }, 100 + i)); expected.push(`${tag}:q${i}`); }
      else { jobs.push(handle(tagged(tag, delay), { readOnly: true, staticToolList: true }, 'tools/list', {}, 100 + i)); expected.push('list-ro'); }
    }
    const results = await Promise.all(jobs);
    results.forEach((r, i) => {
      if (expected[i] === 'list-ro') { expect(r.result.tools, `request ${i}`).toHaveLength(9); return; }
      const text = JSON.stringify(r.result);
      expect(text, `request ${i}`).toContain(expected[i]!);
      for (const other of expected) if (other !== expected[i] && other !== 'list-ro' && !expected[i]!.includes(other) && !other.includes(expected[i]!)) expect(text, `request ${i} must not hold ${other}`).not.toContain(other);
    });
  });

  it('a read-only server and a read-write one built together keep their own tools', async () => {
    const [rw, ro] = await Promise.all([
      handle(stub(), { staticToolList: true }, 'tools/list', {}),
      handle(stub(), { readOnly: true, staticToolList: true }, 'tools/list', {}),
    ]);
    expect(rw.result.tools).toHaveLength(18);
    expect(ro.result.tools).toHaveLength(9);
    // and the read-only server refuses a write tool it never registered
    const refused = await handle(stub(), { readOnly: true, staticToolList: true }, 'tools/call', { name: 'calendar_delete_event', arguments: { event_id: 'x' } });
    expect(JSON.stringify(refused)).toMatch(/not found/i);
  });

  it('validates arguments with the shared schema, request after request', async () => {
    for (let i = 0; i < 3; i++) {
      const bad = await handle(stub(), {}, 'tools/call', { name: 'mail_read', arguments: { folder: 'INBOX', uid: 'x' } });
      expect(JSON.stringify(bad)).toMatch(/Invalid arguments for tool mail_read/);
      const good = await handle(stub(), {}, 'tools/call', { name: 'mail_search', arguments: { text: 'x' } });
      expect(good.result.isError).not.toBe(true);
    }
  });
});
