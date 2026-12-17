/* Cloudflare Worker entry point: OAuth 2.1 provider (for claude.ai) + stateless MCP endpoint at /mcp.
 * OAuth state lives in one SQLite Durable Object (strongly consistent); MCP itself has no sessions: every
 * authenticated request builds a throw-away MCP server. */
import { OAuthProvider } from '@cloudflare/workers-oauth-provider';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { buildMcpServer } from '../mcp.js';
import { defaultHandler } from './authorize.js';
import { createWorkerBackend } from './backend.js';
import type { Bindings, Env } from './env.js';
import { hostAllowed, parseExtraRedirectUris, redirectUriAllowed } from './redirects.js';
import { createRecordCache, createStoreKV, OAuthStore } from './store.js';
import { warmUp } from './warmup.js';

/** Durable Object class of the OAuth storage (must be exported by the entry point). */
export { OAuthStore };

/** Compiles the MCP path now, in the global scope of the isolate, instead of in its first request (see warmup.ts). Not awaited: it must never delay start-up. */
void warmUp();

const jsonError = (status: number, code: number, message: string, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null }), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra },
  });

/** Only reached with a valid access token. Never logs bodies or Authorization headers. */
const apiHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = request.headers.get('origin');
    if (origin) {
      let o: URL | null = null;
      try { o = new URL(origin); } catch { /* invalid */ }
      if (!o || !(o.origin === new URL(request.url).origin || hostAllowed(o.hostname))) return jsonError(403, -32000, 'Forbidden origin');
    }
    if (request.method !== 'POST') return jsonError(405, -32000, 'Method not allowed.', { Allow: 'POST' });

    const server = buildMcpServer(createWorkerBackend(env), { readOnly: env.READ_ONLY === '1', staticToolList: true });
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    try {
      await server.connect(transport);
      return await transport.handleRequest(request);
    } catch {
      return jsonError(500, -32603, 'Internal server error');
    }
  },
};

/** Registrations may only redirect to claude.ai / claude.com, loopback, ChatGPT's documented callbacks, or an exact
 *  URI listed by the operator in EXTRA_REDIRECT_URIS (see redirects.ts). */
function registrationCallback(extra: readonly string[]) {
  return ({ clientMetadata }: { clientMetadata: Record<string, unknown> }) => {
    const uris = Array.isArray(clientMetadata.redirect_uris) ? clientMetadata.redirect_uris : [];
    for (const u of uris) {
      if (!redirectUriAllowed(u, extra)) return { description: 'redirect_uri is not allowed', status: 400 };
    }
  };
}

/** The public URL is the one of the request (workers.dev host, or `http://localhost:<port>` in dev), and the
 *  provider fixes its resource URL and the extra redirect list at construction: keep one provider per origin and
 *  EXTRA_REDIRECT_URIS value. */
const providers = new Map<string, OAuthProvider<Env>>();
const MAX_PROVIDERS = 8;

function providerFor(origin: string, extraRaw: string | undefined): OAuthProvider<Env> {
  // Keyed by the raw setting: the list is only parsed when a provider is built, not on every request.
  const cacheKey = `${origin}\n${extraRaw ?? ''}`;
  let p = providers.get(cacheKey);
  if (!p) {
    const extra = parseExtraRedirectUris(extraRaw);
    if (providers.size >= MAX_PROVIDERS) providers.clear();
    p = new OAuthProvider<Env>({
      apiRoute: '/mcp',
      apiHandler: apiHandler as never,
      defaultHandler: defaultHandler as never,
      authorizeEndpoint: '/authorize',
      tokenEndpoint: '/token',
      clientRegistrationEndpoint: '/register',
      scopesSupported: ['mcp', 'offline_access'],
      requiredScopes: ['mcp'],
      accessTokenTTL: 3600,
      // Custom schemes (cursor://...) are only ever accepted through EXTRA_REDIRECT_URIS: the callback below decides.
      allowPrivateUseRedirectUris: true,
      clientRegistrationCallback: registrationCallback(extra),
      resourceMetadata: {
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        bearer_methods_supported: ['header'],
        resource_name: 'iCloud MCP server',
      },
    });
    providers.set(cacheKey, p);
  }
  return p;
}

/** Access-token records read from the Durable Object in the last few seconds (memory of this isolate only, see store.ts). */
const tokenRecords = createRecordCache();

export default {
  async fetch(request: Request, env: Bindings, ctx: unknown): Promise<Response> {
    let provider: OAuthProvider<Env>;
    try {
      provider = providerFor(new URL(request.url).origin, env.EXTRA_REDIRECT_URIS);
    } catch {
      return new Response('Bad request', { status: 400 });
    }
    // The provider reads and writes through env.OAUTH_KV: hand it the strongly consistent store. The stub is only created
    // when a call needs it, so a request whose token record is cached makes no Durable Object call at all.
    const providerEnv = { ...env, OAUTH_KV: createStoreKV(() => env.OAUTH_STORE.get(env.OAUTH_STORE.idFromName('oauth')), tokenRecords) } as unknown as Env;
    return provider.fetch(request, providerEnv, ctx as never);
  },
};
