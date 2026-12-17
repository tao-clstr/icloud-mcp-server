// Contract of the snake_case converter: keys are renamed in both directions, values and ids are never touched.
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { camelKeys, snakeKeys, snakeShape, snakeToolDef, toCamel, toSnake } from '../../src/native/snake.js';
import { getNativeToolDefs } from '../../src/native/adapter/tools.js';
import type { ToolDef } from '../../src/native/modules/types.js';

const ctx = { config: {} as never, appConfig: {}, log: () => undefined };

describe('key conversion', () => {
  it('toSnake / toCamel on the native argument names', () => {
    const pairs: [string, string][] = [
      ['maxChars', 'max_chars'], ['calendarIds', 'calendar_ids'], ['unseenOnly', 'unseen_only'], ['isoCountryCode', 'iso_country_code'],
      ['alarmMinutesBefore', 'alarm_minutes_before'], ['occurrenceDate', 'occurrence_date'], ['dueHasTime', 'due_has_time'], ['id', 'id'], ['limit', 'limit'],
    ];
    for (const [camel, snake] of pairs) {
      expect(toSnake(camel)).toBe(snake);
      expect(toCamel(snake)).toBe(camel);
    }
    expect(toSnake('parseHTMLBody')).toBe('parse_html_body');
    expect(toSnake('contactURL')).toBe('contact_url');
  });

  it('round trip on a nested value; values and ids are unchanged', () => {
    const original = {
      chatId: 'iMessage;-;+15551230001', unreadCount: 2, lastMessage: { sentAt: '2026-03-09T09:00:00-04:00', hasAttachments: true },
      items: [{ eventIdentifier: 'AB12-CD34#occ=2026-03-09T09:00:00Z', allDay: false, tags: ['fooBar', 'baz_qux'] }],
      byDay: { '2026-03-09': { freeSlots: 3 }, 'ABC-123:someId': { someCount: 1 }, Work: { someCount: 2 } },
    };
    const snake = snakeKeys(original);
    expect(snake).toEqual({
      chat_id: 'iMessage;-;+15551230001', unread_count: 2, last_message: { sent_at: '2026-03-09T09:00:00-04:00', has_attachments: true },
      items: [{ event_identifier: 'AB12-CD34#occ=2026-03-09T09:00:00Z', all_day: false, tags: ['fooBar', 'baz_qux'] }],
      by_day: { '2026-03-09': { free_slots: 3 }, 'ABC-123:someId': { some_count: 1 }, Work: { some_count: 2 } },
    });
    // The "someId" in a key that is not a plain identifier (it contains "-" and ":") is data, so it stays.
    expect(Object.keys((snake as unknown as { by_day: object }).by_day)).toContain('ABC-123:someId');
    expect(camelKeys(snake)).toEqual(original);
    expect(snakeKeys(snake)).toEqual(snake);
  });

  it('non-plain values pass through', () => {
    expect(snakeKeys(null)).toBeNull();
    expect(snakeKeys('maxChars')).toBe('maxChars');
    expect(snakeKeys(3)).toBe(3);
    expect(snakeKeys(['aB', { cD: 1 }])).toEqual(['aB', { c_d: 1 }]);
  });
});

describe('schema conversion', () => {
  const shape = {
    maxChars: z.number().int().min(100).max(1000).default(500).describe('Max body characters'),
    calendarIds: z.array(z.string().min(1)).max(5).optional().describe('Calendars'),
    recurrence: z.object({ daysOfWeek: z.array(z.string()).optional().describe('Days'), count: z.number().int().optional() }).optional().describe('Repeat rule'),
    id: z.string().describe('Item id'),
  };

  it('renames keys recursively and keeps descriptions, bounds and defaults', () => {
    const { shape: out } = snakeShape(shape);
    expect(Object.keys(out)).toEqual(['max_chars', 'calendar_ids', 'recurrence', 'id']);
    const js = (s: z.ZodRawShape) => z.toJSONSchema(z.object(s), { io: 'input' }) as unknown as { properties: Record<string, Record<string, unknown>>; required?: string[] };
    const before = js(shape);
    const after = js(out);
    expect(after.properties.max_chars).toEqual(before.properties.maxChars);
    expect(after.properties.calendar_ids).toEqual(before.properties.calendarIds);
    expect(after.properties.id).toEqual(before.properties.id);
    expect(Object.keys((after.properties.recurrence as { properties: object }).properties)).toEqual(['days_of_week', 'count']);
    expect((after.properties.recurrence as { description: string }).description).toBe('Repeat rule');
    expect(after.required).toEqual(['id']);
    const parsed = z.object(out).parse({ id: 'x', recurrence: { days_of_week: ['MO'] } });
    expect(parsed).toEqual({ max_chars: 500, id: 'x', recurrence: { days_of_week: ['MO'] } });
    expect(() => z.object(out).parse({ id: 'x', max_chars: 5 })).toThrow();
  });

  it('back() restores the original keys, values untouched', () => {
    const { shape: out, back } = snakeShape(shape);
    const parsed = z.object(out).parse({ id: 'ABC_def', calendar_ids: ['cal_one', 'camelCaseValue'], recurrence: { days_of_week: ['MO', 'tu_x'] } });
    expect(back(parsed)).toEqual({ maxChars: 500, id: 'ABC_def', calendarIds: ['cal_one', 'camelCaseValue'], recurrence: { daysOfWeek: ['MO', 'tu_x'] } });
  });

  it('every real native tool: key names map one to one and come back exactly', () => {
    const defs = getNativeToolDefs({ apps: { mail: { allowSend: true }, messages: { allowSend: true } } as never });
    expect(defs.length).toBe(150);
    for (const d of defs) {
      const { shape: out, back } = snakeShape(d.inputSchema);
      const originals = Object.keys(d.inputSchema);
      expect(Object.keys(out), d.name).toEqual(originals.map(toSnake));
      const args = Object.fromEntries(Object.keys(out).map((k) => [k, 'v']));
      expect(Object.keys(back(args)), d.name).toEqual(originals);
    }
  });
});

describe('tool definition conversion', () => {
  const seen: unknown[] = [];
  const tool: ToolDef = {
    name: 'demo_search', title: 'Demo', description: 'Demo tool.',
    inputSchema: { queryText: z.string().describe('Text'), maxResults: z.number().int().max(10).default(5).describe('Cap') },
    outputSchema: { totalCount: z.number(), items: z.array(z.object({ itemId: z.string() })) },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    write: false,
    enabledWhen: () => true,
    handler: async (args) => {
      seen.push(args);
      const data = { totalCount: 1, items: [{ itemId: 'Some-ID_abc' }], nextPage: null };
      return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], structuredContent: data };
    },
  };

  it('keeps name, annotations, write and enabledWhen; renames schema keys', () => {
    const s = snakeToolDef(tool);
    expect(s.name).toBe('demo_search');
    expect(s.annotations).toEqual(tool.annotations);
    expect(s.write).toBe(false);
    expect(s.enabledWhen).toBe(tool.enabledWhen);
    expect(Object.keys(s.inputSchema)).toEqual(['query_text', 'max_results']);
    expect(Object.keys(s.outputSchema!)).toEqual(['total_count', 'items']);
  });

  it('the handler receives camelCase arguments and returns snake_case keys with unchanged values', async () => {
    const s = snakeToolDef(tool);
    const res = (await s.handler(z.object(s.inputSchema).parse({ query_text: 'caf', max_results: 3 }), ctx)) as CallToolResult;
    expect(seen.at(-1)).toEqual({ queryText: 'caf', maxResults: 3 });
    expect(res.structuredContent).toEqual({ total_count: 1, items: [{ item_id: 'Some-ID_abc' }], next_page: null });
    expect(JSON.parse((res.content[0] as { text: string }).text)).toEqual(res.structuredContent);
    // The converted structured content validates against the converted output schema.
    expect(() => z.object(s.outputSchema!).passthrough().parse(res.structuredContent)).not.toThrow();
  });

  it('prose text and error results keep their message', async () => {
    const prose: ToolDef = { ...tool, handler: async () => ({ isError: true, content: [{ type: 'text', text: 'Not found: someItemId missing' }], structuredContent: { error: 'not_found', message: 'someItemId missing' } }) };
    const res = (await snakeToolDef(prose).handler({ query_text: 'x', max_results: 1 } as never, ctx)) as CallToolResult;
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toBe('Not found: someItemId missing');
    expect(res.structuredContent).toEqual({ error: 'not_found', message: 'someItemId missing' });
  });
});
