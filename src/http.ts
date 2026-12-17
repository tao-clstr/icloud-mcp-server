/* Express app: OAuth routes + stateless Streamable HTTP MCP endpoint. Never logs bodies or Authorization headers. */
import express, { type NextFunction, type Request, type Response } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { authContext, type AuthContext } from './config.js';
import { createSealer } from './crypto.js';
import { oauthRouter, verifyAccessToken } from './oauth.js';
import type { Backend, BackendFactory, Creds } from './types.js';

export interface AppOptions {
  publicUrl: string;
  secret: Buffer;
  pairingCode: string;
  credentials: () => Promise<Creds | null>;
  backendFactory: BackendFactory;
  buildServer: (backend: Backend, o?: { readOnly?: boolean }) => McpServer;
  readOnly?: boolean;
  extraRedirectUris?: string[];
  log?: (line: string) => void;
  /** Routes mounted after the OAuth routes and before /mcp (VPS mode: /auth, /download). */
  extraRoutes?: (app: express.Express) => void;
  /** Message of the 503 that /mcp answers while no credentials are stored. */
  notSetUpMessage?: string;
}

const ALLOWED_ORIGIN_HOSTS = ['claude.ai', 'claude.com'];

function originAllowed(origin: string | undefined, config: AuthContext): boolean {
  if (!origin) return true;
  let u: URL;
  try { u = new URL(origin); } catch { return false; }
  if (u.origin === config.publicUrl) return true;
  if (u.protocol === 'https:' && ALLOWED_ORIGIN_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith('.' + h))) return true;
  return u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
}

export function createApp(opts: AppOptions): express.Express {
  const { backendFactory, buildServer, credentials } = opts;
  if (opts.secret.length < 32) throw new Error('The token secret must be at least 32 bytes.');
  const config = authContext(opts.publicUrl, opts.extraRedirectUris);
  const sealer = createSealer(opts.secret);
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // the local tunnel is one proxy hop

  app.get('/healthz', (_req, res) => { res.type('text/plain').send('ok'); });
  app.get('/', (_req, res) => {
    res.type('text/plain').send(`iCloud MCP server \u2014 add ${config.publicUrl}/mcp as a custom connector in claude.ai\n`);
  });

  app.use(oauthRouter({ config, sealer, pairingCode: opts.pairingCode, log: opts.log }));
  opts.extraRoutes?.(app);

  const resourceMetadata = `${config.publicUrl}/.well-known/oauth-protected-resource`;
  const unauthorized = (res: Response, invalid: boolean) => {
    res.status(401).set('WWW-Authenticate', `Bearer resource_metadata="${resourceMetadata}", scope="mcp"${invalid ? ', error="invalid_token"' : ''}`)
      .json({ jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized' }, id: null });
  };

  app.use('/mcp', (req: Request, res: Response, next: NextFunction) => {
    const origin = req.get('origin');
    if (!originAllowed(origin, config)) { res.status(403).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Forbidden origin' }, id: null }); return; }
    if (origin) {
      res.set({ 'Access-Control-Allow-Origin': origin, Vary: 'Origin' });
    }
    res.set({
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id',
      'Access-Control-Expose-Headers': 'WWW-Authenticate',
    });
    if (req.method === 'OPTIONS') { res.status(204).end(); return; }
    next();
  });

  const methodNotAllowed = (_req: Request, res: Response) => {
    res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
  };
  app.get('/mcp', methodNotAllowed);
  app.delete('/mcp', methodNotAllowed);

  app.post('/mcp', express.json({ limit: '4mb' }), async (req, res) => {
    const m = /^Bearer\s+(\S+)$/i.exec(req.get('authorization') ?? '');
    if (!m) return unauthorized(res, false);
    try { verifyAccessToken(sealer, config, m[1]!); } catch { return unauthorized(res, true); }
    let creds: Creds | null;
    try { creds = await credentials(); } catch { creds = null; }
    if (!creds) {
      res.status(503).json({ jsonrpc: '2.0', error: { code: -32002, message: opts.notSetUpMessage ?? 'iCloud is not set up on this Mac. Run `icloud-mcp-server setup` on the Mac.' }, id: null });
      return;
    }
    const server = buildServer(backendFactory(creds), { readOnly: opts.readOnly === true });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { void transport.close().catch(() => {}); void server.close().catch(() => {}); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch {
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal server error' }, id: null });
    }
  });

  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    res.status(400).json({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null });
  });
  return app;
}
