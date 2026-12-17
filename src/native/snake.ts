// Converts the native tool definitions (camelCase arguments and results) to the snake_case convention of this server.
//   - input schemas: keys are renamed (recursively), descriptions, bounds and defaults are kept;
//   - handlers: the arguments are mapped back to the original keys before the native handler is called;
//   - results: the KEYS of the content, of structuredContent and of the output schema are renamed; values and ids never are.
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { truncateText } from "./lib/result.js";
import type { ToolDef } from "./modules/types.js";

/** `maxChars` -> `max_chars`, `calendarIds` -> `calendar_ids`, `isoCountryCode` -> `iso_country_code`, `URLs` -> `urls`. */
export function toSnake(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase();
}

/** `max_chars` -> `maxChars`. */
export function toCamel(key: string): string {
  return key.replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase());
}

/** Only plain identifiers in camelCase are field names. Anything else (ids, dates, codes, already snake_case) is data and is kept. */
const CAMEL_IDENTIFIER = /^[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*$/;
const SNAKE_IDENTIFIER = /^[a-z][a-z0-9]*(_[a-z0-9]+)+$/;

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;

function mapKeys(value: unknown, rename: (k: string) => string): unknown {
  if (Array.isArray(value)) return value.map((v) => mapKeys(v, rename));
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[rename(k)] = mapKeys(v, rename);
  return out;
}

/** Renames the camelCase keys of a JSON value (deeply). Values, ids and keys that are not camelCase identifiers are untouched. */
export function snakeKeys<T = unknown>(value: T): T {
  return mapKeys(value, (k) => (CAMEL_IDENTIFIER.test(k) ? toSnake(k) : k)) as T;
}

/** Inverse of `snakeKeys`, for a JSON value without a schema. */
export function camelKeys<T = unknown>(value: T): T {
  return mapKeys(value, (k) => (SNAKE_IDENTIFIER.test(k) ? toCamel(k) : k)) as T;
}

/* ---------------- input schemas ---------------- */

interface Converted {
  schema: z.ZodType;
  /** Maps a value parsed with the converted schema back to the shape the native handler expects. */
  back(value: unknown): unknown;
}

const same = (s: z.ZodType): Converted => ({ schema: s, back: (v) => v });

type AnyDef = { type: string; [k: string]: unknown };
const defOf = (s: z.ZodType): AnyDef => (s as unknown as { _zod: { def: AnyDef } })._zod.def;
// `parent: true` keeps the description and other metadata registered on the original schema.
const rebuild = (s: z.ZodType, def: AnyDef): z.ZodType => (s as unknown as { clone(d: AnyDef, p: { parent: boolean }): z.ZodType }).clone(def, { parent: true });

const WRAPPERS = new Set(["optional", "nullable", "default", "prefault", "nonoptional", "readonly", "catch"]);

function convertSchema(s: z.ZodType): Converted {
  const def = defOf(s);
  if (def.type === "object") {
    const shape = def.shape as Record<string, z.ZodType>;
    const next: Record<string, z.ZodType> = {};
    const backNames = new Map<string, { name: string; back: Converted["back"] }>();
    for (const [name, child] of Object.entries(shape)) {
      const c = convertSchema(child);
      let key = toSnake(name);
      if (key in next) key = name; // two fields collapse to one snake_case name: keep the original for the second
      next[key] = c.schema;
      backNames.set(key, { name, back: c.back });
    }
    return {
      schema: rebuild(s, { ...def, shape: next }),
      back: (v) => {
        if (!isPlainObject(v)) return v;
        const out: Record<string, unknown> = {};
        for (const [k, val] of Object.entries(v)) {
          const m = backNames.get(k);
          out[m ? m.name : k] = m ? m.back(val) : val;
        }
        return out;
      },
    };
  }
  if (def.type === "array") {
    const c = convertSchema(def.element as z.ZodType);
    return { schema: rebuild(s, { ...def, element: c.schema }), back: (v) => (Array.isArray(v) ? v.map((x) => c.back(x)) : v) };
  }
  if (WRAPPERS.has(def.type)) {
    const c = convertSchema(def.innerType as z.ZodType);
    return { schema: rebuild(s, { ...def, innerType: c.schema }), back: (v) => (v === undefined || v === null ? v : c.back(v)) };
  }
  if (def.type === "union") {
    const options = (def.options as z.ZodType[]).map(convertSchema);
    return {
      schema: rebuild(s, { ...def, options: options.map((o) => o.schema) }),
      back: (v) => (options.find((o) => o.schema.safeParse(v).success) ?? same(s)).back(v),
    };
  }
  return same(s);
}

/** Renames the keys of a zod raw shape (the `inputSchema` / `outputSchema` of a tool) and returns the way back for parsed values. */
export function snakeShape(shape: z.ZodRawShape): { shape: z.ZodRawShape; back(value: Record<string, unknown>): Record<string, unknown> } {
  const c = convertSchema(z.object(shape));
  return {
    shape: (defOf(c.schema).shape as z.ZodRawShape),
    back: (v) => c.back(v) as Record<string, unknown>,
  };
}

/* ---------------- results ---------------- */

function convertResult(result: CallToolResult): CallToolResult {
  const structured = result.structuredContent;
  const out: CallToolResult = { ...result };
  if (structured !== undefined) out.structuredContent = snakeKeys(structured);
  out.content = result.content.map((c) => {
    if (c.type !== "text") return c;
    const rendered = renderSnake(c.text, structured);
    return rendered === undefined ? c : { ...c, text: rendered };
  });
  return out;
}

/** Text that is a JSON rendering (the default of `ok()`) gets the same key renaming; prose is left alone. */
function renderSnake(text: string, structured: unknown): string | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null) return JSON.stringify(snakeKeys(parsed), null, 2);
    return undefined;
  } catch { /* not complete JSON: it may be a truncated rendering of the structured content */ }
  if (structured !== undefined) {
    const original = JSON.stringify(structured, null, 2);
    const probe = original.slice(0, Math.min(original.length, 200));
    if (text.length >= probe.length && text.startsWith(probe) && /\n\[truncated: \d+ more characters\./.test(text)) {
      return truncateText(JSON.stringify(snakeKeys(structured), null, 2));
    }
  }
  return undefined;
}

/** The same tool with snake_case arguments and snake_case result keys. Name, annotations, `write` and `enabledWhen` are kept. */
export function snakeToolDef<S extends z.ZodRawShape>(def: ToolDef<S>): ToolDef {
  const input = snakeShape(def.inputSchema);
  const output = def.outputSchema ? snakeShape(def.outputSchema).shape : undefined;
  return {
    ...def,
    inputSchema: input.shape,
    ...(output ? { outputSchema: output } : {}),
    handler: async (args, ctx) => convertResult(await def.handler(input.back(args as Record<string, unknown>) as never, ctx)),
  } as ToolDef;
}
