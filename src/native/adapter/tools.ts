// Native MCP tools for a host MCP server: the same ToolDefs as this package's own server, filtered by the same
// rules (module enabled, readOnly hides write tools, per-tool gates such as allowSend).
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ConfigSchema, type AppConfig } from "../config.js";
import { toToolError } from "../lib/errors.js";
import { setMaxResponseChars } from "../lib/result.js";
import { enabledModules, forMcp, isToolExposed } from "../server.js";
import type { AppId, AppModule, ToolDef } from "../modules/types.js";
import { toolsetOf } from "../toolsets.js";
import { CONSUMER_TOOL_NAMES } from "./icloud-contract.js";

/** Apps with no iCloud-protocol equivalent: their tools never collide with the consumer's. */
export const NATIVE_ONLY_APPS: readonly AppId[] = ["notes", "messages", "photos", "music", "files", "safari", "voicememos", "shortcuts", "books", "podcasts", "iwork", "maps"];

export interface NativeToolOptions {
  /** Only these apps (default: every enabled app). */
  apps?: readonly AppId[];
  /** Tool names to leave out (for example the ones the host already provides). */
  skip?: Iterable<string>;
  /** Prepended to every tool name, for example "apple_" gives apple_mail_search. Default: none. */
  namePrefix?: string;
  /** Applied to every tool before it is listed or registered (for example the snake_case conversion). */
  transform?: (tool: ToolDef) => ToolDef;
  /** When `readOnly` is on, also hide every tool whose `readOnlyHint` is false, not only the ones marked `write`. */
  strictReadOnly?: boolean;
  /** Only the tools of these toolsets (see ../toolsets.ts). Default: no filtering, every tool of the enabled apps. */
  toolsets?: ReadonlySet<string>;
}

/** Why a tool of an enabled app is not exposed under `cfg`, or undefined when it is. (Toolset loading is a separate question.) */
export function hiddenReason(t: ToolDef, cfg: AppConfig, options: Pick<NativeToolOptions, "strictReadOnly"> = {}): string | undefined {
  if (cfg.readOnly && (t.write || (options.strictReadOnly && !t.annotations.readOnlyHint))) return "write tool, hidden in read-only mode";
  if (!isToolExposed(t, cfg)) return "gated by an opt-in switch";
  return undefined;
}

function exposedTools(mod: AppModule, cfg: AppConfig, options: NativeToolOptions): ToolDef[] {
  if (options.apps && !options.apps.includes(mod.id)) return [];
  const skip = new Set(options.skip ?? []);
  return mod.tools
    .filter((t) => !skip.has(t.name) && hiddenReason(t, cfg, options) === undefined && (!options.toolsets || options.toolsets.has(toolsetOf(t.name) ?? "")))
    .map((t) => (options.transform ? options.transform(t) : t));
}

/** ToolDefs of the enabled apps, honouring readOnly and enabledWhen. Names carry no prefix unless `namePrefix` is set. */
export function getNativeToolDefs(config: Partial<AppConfig> = {}, options: NativeToolOptions = {}): ToolDef[] {
  const cfg = ConfigSchema.parse(config);
  return enabledModules(cfg).flatMap((mod) =>
    exposedTools(mod, cfg, options).map((t) => (options.namePrefix ? { ...t, name: `${options.namePrefix}${t.name}` } : t)),
  );
}

/** Names among the native tools that the consumer already uses (default: its documented tool names). */
export function nativeToolNameCollisions(config: Partial<AppConfig> = {}, existing: Iterable<string> = CONSUMER_TOOL_NAMES, options: NativeToolOptions = {}): string[] {
  const taken = new Set(existing);
  return getNativeToolDefs(config, options).map((t) => t.name).filter((n) => taken.has(n));
}

/**
 * Registers the native tools on an existing McpServer. A name the server already has makes the MCP SDK throw, so restrict
 * with `options.apps` (see NATIVE_ONLY_APPS), `options.skip` or `options.namePrefix` first. Returns the registered names.
 */
export function registerNativeTools(server: McpServer, config: Partial<AppConfig> = {}, options: NativeToolOptions = {}): string[] {
  const cfg = ConfigSchema.parse(config);
  setMaxResponseChars(cfg.maxResponseChars);
  const names: string[] = [];
  for (const mod of enabledModules(cfg)) {
    const appConfig = cfg.apps[mod.id] as unknown as Record<string, unknown>;
    for (const original of exposedTools(mod, cfg, options)) {
      const tool = options.namePrefix ? { ...original, name: `${options.namePrefix}${original.name}` } : original;
      registerToolDef(server, tool, cfg, appConfig);
      names.push(tool.name);
    }
  }
  return names;
}

/** Registers one ToolDef on `server` with the same result handling as every native tool (errors become tool errors). */
export function registerToolDef(server: McpServer, tool: ToolDef, cfg: AppConfig, appConfig: Record<string, unknown> = {}): void {
  const log = (msg: string) => process.stderr.write(`[icloud-mcp-server] ${msg}\n`);
  server.registerTool(
    tool.name,
    {
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema,
      ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
      annotations: { ...tool.annotations, title: tool.annotations.title ?? tool.title },
    },
    async (args: unknown) => {
      try {
        return forMcp(await tool.handler(args as never, { config: cfg, appConfig, log }), tool.outputSchema !== undefined);
      } catch (err) {
        return forMcp(toToolError(err), tool.outputSchema !== undefined);
      }
    },
  );
}
