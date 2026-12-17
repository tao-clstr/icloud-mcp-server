/* `vps serve`: the HTTP server of the VPS mode (OAuth + /mcp + /auth + /download) on top of createApp. */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type express from 'express';
import { startServer } from '../serve.js';
import { UserError, type Backend } from '../types.js';
import { authRouter, SETUP_COMMAND } from './authPage.js';
import { downloadRouter } from './downloadRoute.js';
import type { LinkSigner } from './links.js';
import type { VpsAccount, VpsEnv, VpsStore } from './types.js';

/** The pieces owned by the other VPS modules, injectable so tests run with fakes. */
export interface VpsDeps {
  readVpsEnv(env: NodeJS.ProcessEnv): VpsEnv;
  createVpsStore(dataDir: string, key: Buffer): VpsStore;
  createVpsAccount(o: { store: VpsStore; env: VpsEnv; log?: (line: string) => void }): VpsAccount;
  createLinkSigner(secret: Buffer, publicUrl?: string, ttlSeconds?: number): LinkSigner;
  createVpsBackend(account: VpsAccount): Promise<Backend>;
  createVpsServerBuilder(o: { account: VpsAccount; env: VpsEnv; links: LinkSigner }): Promise<(backend: Backend, opts?: { readOnly?: boolean }) => McpServer>;
}

/** The real modules, loaded on first use (a command that needs none of them does not pay for them). */
export async function loadVpsDeps(): Promise<VpsDeps> {
  const [env, store, account, links, server] = await Promise.all([
    import('./env.js'), import('./store.js'), import('./account.js'), import('./links.js'), import('./server.js'),
  ]);
  return {
    readVpsEnv: env.readVpsEnv,
    createVpsStore: store.createVpsStore,
    createVpsAccount: account.createVpsAccount,
    createLinkSigner: links.createLinkSigner,
    createVpsBackend: server.createVpsBackend,
    createVpsServerBuilder: server.createVpsServerBuilder,
  } as VpsDeps;
}

export interface VpsServeOptions {
  /** Process environment (ICLOUD_MCP_*). */
  env: NodeJS.ProcessEnv;
  /** Overrides ICLOUD_MCP_PORT / ICLOUD_MCP_HOST (0 = any free port). */
  port?: number;
  host?: string;
  /** Sober log: never receives secrets, tokens or codes. */
  log?: (line: string) => void;
  deps?: VpsDeps;
}

export interface VpsServer {
  port: number;
  host: string;
  publicUrl: string;
  account: VpsAccount;
  store: VpsStore;
  /** Stops listening, then closes the account (sidecar). */
  close(): Promise<void>;
}

export const NOT_SET_UP_MESSAGE = `iCloud is not set up on this server (or ICLOUD_MCP_DATA_KEY does not match the data volume). Run \`${SETUP_COMMAND}\` on the server.`;

export async function startVpsServer(o: VpsServeOptions): Promise<VpsServer> {
  const deps = o.deps ?? await loadVpsDeps();
  const log = o.log ?? (() => {});
  const env = deps.readVpsEnv(o.env);
  if (!env.publicUrl) {
    throw new UserError('ICLOUD_MCP_PUBLIC_URL is not set. Set it to the https address clients reach (for example https://icloud.example.com), the one your reverse proxy, Tailscale Funnel or Cloudflare Tunnel serves.');
  }
  const publicUrl = env.publicUrl;
  const host = o.host ?? env.host;
  const port = o.port ?? env.port;

  const store = deps.createVpsStore(env.dataDir, env.dataKey);
  const account = deps.createVpsAccount({ store, env, log });
  let started = false;
  try {
    const secrets = await store.loadServerSecrets();
    const links = deps.createLinkSigner(secrets.secret, publicUrl);
    const backend = await deps.createVpsBackend(account);
    const buildServer = await deps.createVpsServerBuilder({ account, env, links });

    const extraRoutes = (app: express.Express) => {
      app.use('/auth', authRouter({ account, pairingCode: secrets.pairingCode, secret: secrets.secret, publicUrl, log }));
      app.use('/download', downloadRouter({ account, links, log }));
    };
    const srv = await startServer({
      port, host, publicUrl, secret: secrets.secret, pairingCode: secrets.pairingCode,
      // The Keychain does not exist here: the encrypted store says whether an account is set up.
      credentials: async () => {
        const c = await store.loadCredentials();
        return c ? { appleId: c.appleId, appPassword: c.appPassword ?? '' } : null;
      },
      backendFactory: () => backend,
      buildServer,
      readOnly: env.readOnly,
      extraRoutes,
      notSetUpMessage: NOT_SET_UP_MESSAGE,
      log,
    });
    started = true;
    return {
      port: srv.port, host, publicUrl, account, store,
      close: async () => {
        try { await srv.close(); } finally { await account.close().catch(() => undefined); }
      },
    };
  } finally {
    if (!started) await account.close().catch(() => undefined);
  }
}

/** `vps serve`: starts the server, prints how to reach it, and closes cleanly on SIGTERM / SIGINT. Resolves once listening. */
export async function runVpsServer(o: VpsServeOptions & { out: (s: string) => void; stdinIsTTY?: boolean; exit?: (code: number) => void; signals?: boolean }): Promise<VpsServer> {
  const srv = await startVpsServer(o);
  o.out(`Listening on ${srv.host}:${srv.port}`);
  o.out(`Connector URL: ${srv.publicUrl}/mcp`);
  o.out(`Sign-in page for the Apple code: ${srv.publicUrl}/auth`);
  o.out('Pairing code: run `icloud-mcp-server vps pairing-code` (in Docker: docker compose exec icloud-mcp node dist/index.js vps pairing-code)');
  if (o.signals !== false) {
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      void srv.close().catch(() => undefined).finally(() => (o.exit ?? process.exit)(0));
    };
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  }
  return srv;
}
