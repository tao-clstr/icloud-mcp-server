/* VPS mode entry points used by the HTTP server and the CLI: the composite backend, and the builder of one MCP server per request. */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { buildMcpServer } from '../mcp.js';
import type { Backend } from '../types.js';
import { createVpsCompositeBackend } from './backend.js';
import type { LinkSigner } from './links.js';
import { registerVpsTools } from './tools.js';
import { resolveVpsToolsets } from './toolsets.js';
import type { VpsAccount, VpsEnv } from './types.js';

export async function createVpsBackend(account: VpsAccount): Promise<Backend> {
  await account.protocolCreds(); // loads the stored credentials once: a wrong ICLOUD_MCP_DATA_KEY fails here, at start
  return createVpsCompositeBackend(account);
}

/**
 * The function that builds one MCP server for a request: the 18 common tools (without Mail, Calendar and Contacts when no
 * app-specific password is stored), the core VPS tools and the toolsets loaded so far. The loaded set is shared by every server
 * this builder creates (`serve` builds one per request) and lives in memory only, like the Mac mode.
 */
export async function createVpsServerBuilder(o: { account: VpsAccount; env: VpsEnv; links: LinkSigner }): Promise<(backend: Backend, opts?: { readOnly?: boolean }) => McpServer> {
  const { account, env, links } = o;
  const loaded = resolveVpsToolsets(env.toolsets);
  let hasAppPassword = (await account.protocolCreds()) !== null;
  // The password may be added later (setup, /auth): the next server built picks it up through the account's cached flag.
  const live = (account as { hasAppPassword?: () => boolean }).hasAppPassword;
  const current = (): boolean => (typeof live === 'function' ? live.call(account) : hasAppPassword);
  return (backend, opts = {}) => {
    hasAppPassword = current();
    const readOnly = opts.readOnly === true || env.readOnly;
    const skipApps: ReadonlySet<string> = hasAppPassword ? new Set<string>() : new Set(['mail', 'calendar', 'contacts']);
    const server = buildMcpServer(backend, { readOnly, sendEnabled: env.allowSend, ...(skipApps.size ? { skipApps } : {}) });
    registerVpsTools({ server, account, env, links, readOnly, loaded, skipApps, registered: new Set() }, loaded);
    return server;
  };
}
