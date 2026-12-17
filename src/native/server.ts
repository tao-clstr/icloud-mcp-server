// Tool exposure rules shared by the registration code: enabled modules, readOnly and per-tool gates.
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { AppConfig } from "./config.js";
import { ALL_MODULES } from "./modules/index.js";
import type { AppModule, ToolDef } from "./modules/types.js";

export function enabledModules(config: AppConfig): AppModule[] {
  return ALL_MODULES.filter((m) => config.apps[m.id].enabled);
}

/** Whether a tool is exposed under this config (readOnly hides write tools; enabledWhen adds per-tool gates). */
export function isToolExposed(tool: ToolDef, config: AppConfig): boolean {
  if (tool.write && config.readOnly) return false;
  if (tool.enabledWhen && !tool.enabledWhen(config)) return false;
  return true;
}

/**
 * MCP clients validate `structuredContent` against the tool's outputSchema even when `isError` is true, and an
 * error object never matches it. So for a tool that declares an outputSchema, error results go over the wire as
 * text only; tools without one keep the structured error ({ error, ... }). The CLI keeps it in both cases.
 */
export function forMcp(result: CallToolResult, hasOutputSchema: boolean): CallToolResult {
  if (!hasOutputSchema || !result.isError || result.structuredContent === undefined) return result;
  const { structuredContent: _dropped, ...rest } = result;
  return rest;
}
