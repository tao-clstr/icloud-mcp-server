// Helpers to build CallToolResult values: ok(data, text?) / fail(message), with response-size truncation.
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

let maxChars = 60000;

/** Set once by the server from config.maxResponseChars. */
export function setMaxResponseChars(n: number): void {
  maxChars = n;
}

export function truncateText(text: string, limit = maxChars): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n[truncated: ${text.length - limit} more characters. Narrow the query or use a smaller limit.]`;
}

/**
 * Successful result. `data` becomes structuredContent (must be a JSON object); `text` is the human
 * readable rendering (defaults to pretty JSON). The text is truncated to maxResponseChars.
 * If the JSON form is too large, structuredContent carries a truncation marker instead of partial data.
 */
export function ok(data: Record<string, unknown>, text?: string): CallToolResult {
  const rendered = text ?? JSON.stringify(data, null, 2);
  const tooBig = JSON.stringify(data).length > maxChars;
  return {
    content: [{ type: "text", text: truncateText(rendered) }],
    structuredContent: tooBig ? { truncated: true, note: "Result too large; see text or narrow the query." } : data,
  };
}

export function fail(message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: message }], structuredContent: { error: "failed", message } };
}
