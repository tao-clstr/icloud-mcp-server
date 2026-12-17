// Test-only helpers: a file-based config loader and a server builder over every enabled module. They are not part
// of the library (the library takes its configuration in memory and registers tools on an existing server).
import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ConfigSchema, type AppConfig } from '../../../src/native/config.js';
import { toToolError } from '../../../src/native/lib/errors.js';
import { setMaxResponseChars } from '../../../src/native/lib/result.js';
import { enabledModules, forMcp, isToolExposed } from '../../../src/native/server.js';

/** Reads the JSON file named by APPLE_MCP_CONFIG (missing file = defaults), then applies APPLE_MCP_APPS and APPLE_MCP_READONLY. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  let raw: unknown = {};
  try {
    raw = JSON.parse(readFileSync(env.APPLE_MCP_CONFIG ?? '/nonexistent/config.json', 'utf8'));
  } catch (err) {
    if ((err as { code?: string }).code !== 'ENOENT') throw new Error(`Cannot read config file: ${(err as Error).message}`);
  }
  const cfg = ConfigSchema.parse(raw);
  if (env.APPLE_MCP_READONLY === '1' || env.APPLE_MCP_READONLY === 'true') cfg.readOnly = true;
  if (env.APPLE_MCP_APPS !== undefined && env.APPLE_MCP_APPS.trim() !== '') {
    const allow = new Set(env.APPLE_MCP_APPS.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
    for (const id of Object.keys(cfg.apps) as (keyof AppConfig['apps'])[]) cfg.apps[id].enabled = allow.has(id);
  }
  return cfg;
}

/** Builds an McpServer with the (camelCase) tools of every enabled module, the way the native modules define them. */
export function createServer(config: AppConfig): McpServer {
  setMaxResponseChars(config.maxResponseChars);
  const server = new McpServer({ name: 'native-test', version: '0.0.0' });
  const log = (msg: string) => process.stderr.write(`[native-test] ${msg}\n`);
  for (const mod of enabledModules(config)) {
    const appConfig = config.apps[mod.id] as unknown as Record<string, unknown>;
    for (const tool of mod.tools) {
      if (!isToolExposed(tool, config)) continue;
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
            return forMcp(await tool.handler(args as never, { config, appConfig, log }), tool.outputSchema !== undefined);
          } catch (err) {
            return forMcp(toToolError(err), tool.outputSchema !== undefined);
          }
        },
      );
    }
  }
  return server;
}
