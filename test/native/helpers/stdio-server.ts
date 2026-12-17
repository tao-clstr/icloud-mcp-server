// Test-only entry point: serves every enabled native module over stdio (camelCase tools, config from the environment).
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer, loadConfig } from './legacy.js';

await createServer(loadConfig()).connect(new StdioServerTransport());
