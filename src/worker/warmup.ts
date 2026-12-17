/* Runs one of each kind of MCP request through the SDK and this server's code when the isolate starts, on an empty in-memory backend. The
 * first request that reaches a fresh isolate otherwise pays for V8 compiling the SDK, zod and this server's code on the spot (5 to 30 ms of
 * CPU measured on the free plan, against 10 ms allowed per request), while the global scope of a Worker has its own, much larger, start-up
 * budget. It also builds the `tools/list` answer of both modes.
 *
 * The global scope may not generate random values, set timers or do I/O, which rules out the HTTP transport (it names its streams with
 * `crypto.randomUUID()`): the messages go through a loopback transport instead, so the SDK's protocol layer, the request validation and the
 * tool handlers run, and the HTTP transport (a small part) is left to the first request. Nothing here can reach the network, a credential or
 * a Durable Object, and a failure is ignored: at worst the work is done by the first request instead, as it was before. */
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { JSONRPCMessageSchema, type JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { buildMcpServer } from '../mcp.js';
import type { Backend } from '../types.js';

const EMPTY = {
  mail: {},
  calendar: { listCalendars: async () => [], listEvents: async () => [] },
  contacts: { search: async () => [] },
  reminders: { listLists: async () => ({ lists: [] }), list: async () => [] },
  verify: async () => {},
} as unknown as Backend;

const CALLS: Array<[string, unknown]> = [
  ['initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'warmup', version: '0' } }],
  ['tools/list', {}],
  ['tools/call', { name: 'calendar_list_calendars', arguments: {} }],
  ['tools/call', { name: 'contacts_search', arguments: { query: 'a' } }],
  ['tools/call', { name: 'reminders_list', arguments: {} }],
  ['tools/call', { name: 'calendar_list_events', arguments: { start: '2026-01-01T00:00:00Z', end: '2026-01-02T00:00:00Z' } }],
];

/** Delivers one message to the server and resolves with its answer. */
class Loopback implements Transport {
  onmessage?: (message: JSONRPCMessage) => void;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  private answer?: (message: JSONRPCMessage) => void;
  async start(): Promise<void> {}
  async close(): Promise<void> {}
  async send(message: JSONRPCMessage): Promise<void> { this.answer?.(message); }
  ask(message: JSONRPCMessage): Promise<JSONRPCMessage> {
    return new Promise((resolve) => { this.answer = resolve; this.onmessage?.(message); });
  }
}

export async function warmUp(): Promise<void> {
  try {
    for (const readOnly of [false, true]) {
      let id = 0;
      for (const [method, params] of CALLS) {
        const server = buildMcpServer(EMPTY, { readOnly, staticToolList: true });
        const transport = new Loopback();
        await server.connect(transport);
        // the HTTP transport validates every incoming message with this schema before the server sees it
        const message = JSONRPCMessageSchema.parse({ jsonrpc: '2.0', id: ++id, method, params });
        await transport.ask(message);
      }
    }
  } catch { /* best effort */ }
}
