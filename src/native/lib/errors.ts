// Error types shared by all modules, and the mapping from any thrown value to an MCP tool error.
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

/** Thrown when macOS denies access (TCC / Full Disk Access / Automation). Carries a human fix. */
export class PermissionNeededError extends Error {
  readonly app: string;
  readonly instruction: string;
  constructor(app: string, instruction: string, message?: string) {
    super(message ?? `Permission needed for ${app}. ${instruction}`);
    this.name = "PermissionNeededError";
    this.app = app;
    this.instruction = instruction;
  }
}

/** Thrown for bad caller input that zod could not express (unknown id, bad date range...). */
export class InvalidInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidInputError";
  }
}

/** Thrown when a requested item does not exist. */
export class NotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotFoundError";
  }
}

/** Convert any thrown value into an MCP tool error result (isError: true). Never leaks stack traces. */
export function toToolError(err: unknown): CallToolResult {
  let text: string;
  let structured: Record<string, unknown>;
  if (err instanceof PermissionNeededError) {
    text = `${err.message}`;
    structured = { error: "permission_denied", app: err.app, instruction: err.instruction };
  } else if (err instanceof InvalidInputError) {
    text = `Invalid input: ${err.message}`;
    structured = { error: "invalid", message: err.message };
  } else if (err instanceof NotFoundError) {
    text = `Not found: ${err.message}`;
    structured = { error: "not_found", message: err.message };
  } else {
    const message = err instanceof Error ? err.message : String(err);
    text = `Internal error: ${message}`;
    structured = { error: "internal", message };
  }
  return { isError: true, content: [{ type: "text", text }], structuredContent: structured };
}
