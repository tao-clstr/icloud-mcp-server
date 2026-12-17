/* OAuth 2.1 authorization server, stateless: client ids, codes, access and refresh tokens are all sealed
 * (AES-256-GCM, see crypto.ts). Tokens carry NO Apple credentials: they only prove that the holder was
 * approved with the pairing code. The iCloud credentials live in the macOS Keychain and are read per request.
 * Nothing is written to disk.
 *
 * The only server-side state is in memory and is non-essential:
 *  - rate-limit counters,
 *  - the set of consumed `jti` (authorization codes and refresh tokens), kept until their natural expiry.
 *    It exists for single use of codes and refresh rotation / reuse detection. It is lost on restart: that only
 *    re-opens a replay window of at most 5 min for a code (which still needs the PKCE verifier) and lets an old
 *    refresh token live until its expiry.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import express, { type NextFunction, type Request, type Response, Router } from 'express';
import type { AuthContext } from './config.js';
import type { Sealer } from './crypto.js';
import { esc, pageHeaders, renderErrorPage, renderLoginPage } from './loginPage.js';

export interface OAuthDeps {
  config: AuthContext;
  sealer: Sealer;
  /** Expected pairing code (any case, dashes and spaces ignored). */
  pairingCode: string;
  log?: (line: string) => void;
}

const SCOPES = ['mcp', 'offline_access'];
const CLIENT_TTL = 365 * 86400;
const CODE_TTL = 300;
const TX_TTL = 900;
const ACCESS_TTL = 3600;
const REFRESH_TTL = 30 * 86400;

/* ---------- small in-memory helpers ---------- */

class Limiter {
  private m = new Map<string, { n: number; reset: number }>();
  constructor(private max: number, private windowMs: number) {}
  private live(key: string) {
    const e = this.m.get(key);
    if (e && e.reset <= Date.now()) { this.m.delete(key); return undefined; }
    return e;
  }
  blocked(key: string): boolean { return (this.live(key)?.n ?? 0) >= this.max; }
  hit(key: string): void {
    const e = this.live(key);
    if (e) e.n++;
    else {
      if (this.m.size > 20000) { const now = Date.now(); for (const [k, v] of this.m) if (v.reset <= now) this.m.delete(k); if (this.m.size > 20000) this.m.clear(); }
      this.m.set(key, { n: 1, reset: Date.now() + this.windowMs });
    }
  }
  clear(key: string): void { this.m.delete(key); }
}

class Consumed {
  private m = new Map<string, number>();
  /** Returns false if the jti was already consumed. */
  consume(jti: string, expSeconds: number): boolean {
    const now = Date.now();
    if (this.m.size > 50000) for (const [k, v] of this.m) if (v <= now) this.m.delete(k);
    if (this.m.has(jti)) return false;
    this.m.set(jti, expSeconds * 1000 + 60000);
    return true;
  }
}

function isLoopback(u: URL): boolean {
  return u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]');
}
function parseUrl(s: string): URL | undefined { try { return new URL(s); } catch { return undefined; } }

/** Exact match, except loopback redirects (RFC 8252 §7.3) where the port is ignored. */
export function redirectMatches(registered: string[], uri: string): boolean {
  if (registered.includes(uri)) return true;
  const u = parseUrl(uri);
  if (!u || !isLoopback(u) || u.hash) return false;
  return registered.some((r) => {
    const x = parseUrl(r);
    return !!x && isLoopback(x) && x.hostname === u.hostname && x.pathname === u.pathname && x.search === u.search;
  });
}

function cleanName(v: unknown): string {
  const s = typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f<>"'`&]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60) : '';
  return s || 'MCP client';
}

const b64u = (b: Buffer) => b.toString('base64url');
const s256 = (v: string) => b64u(createHash('sha256').update(v).digest());
function safeEq(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const isRec = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Uppercase, no dashes or spaces. */
export function normalizePairingCode(v: string): string { return v.toUpperCase().replace(/[-\s]/g, ''); }
const sha = (v: string) => createHash('sha256').update(v).digest();

interface ClientClaims { redirect_uris: string[]; client_name: string }
interface TxClaims { client_id: string; client_name: string; redirect_uri: string; code_challenge: string; resource: string; scope: string; state?: string }
interface CodeClaims { client_id: string; redirect_uri: string; code_challenge: string; resource: string; scope: string; jti: string; exp: number }
interface AccessClaims { client_id: string; aud: string; scope: string; jti: string }
interface RefreshClaims { client_id: string; resource: string; scope: string; jti: string; exp: number }

/** Used by /mcp. Throws a generic error if invalid, expired, wrong kind or wrong audience. */
export function verifyAccessToken(sealer: Sealer, config: AuthContext, token: string): { client_id: string; scope: string } {
  const c = sealer.open<AccessClaims>('access', token);
  if (c.aud !== config.resource) throw new Error('Invalid token.');
  return { client_id: c.client_id, scope: c.scope };
}

/* ---------- router ---------- */

export function oauthRouter(deps: OAuthDeps): Router {
  const { config, sealer } = deps;
  const log = deps.log ?? (() => {});
  const expected = sha(normalizePairingCode(deps.pairingCode));
  const router = Router();
  const consumed = new Consumed();
  const loginIp = new Limiter(5, 15 * 60_000);
  const loginAll = new Limiter(20, 3600_000);
  const regIp = new Limiter(30, 3600_000);

  const cors = (_req: Request, res: Response, next: NextFunction) => {
    res.set({
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, MCP-Protocol-Version',
      'Access-Control-Max-Age': '86400',
    });
    if (_req.method === 'OPTIONS') { res.status(204).end(); return; }
    next();
  };
  const body = [express.urlencoded({ extended: false, limit: '16kb' }), express.json({ limit: '16kb' })];

  /* --- metadata --- */
  const prm = (_req: Request, res: Response) => {
    res.json({ resource: config.resource, authorization_servers: [config.publicUrl], scopes_supported: ['mcp'], bearer_methods_supported: ['header'] });
  };
  router.use(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server'], cors);
  router.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'], prm);
  router.get('/.well-known/oauth-authorization-server', (_req, res) => {
    res.json({
      issuer: config.publicUrl,
      authorization_endpoint: `${config.publicUrl}/authorize`,
      token_endpoint: `${config.publicUrl}/token`,
      registration_endpoint: `${config.publicUrl}/register`,
      revocation_endpoint: `${config.publicUrl}/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: SCOPES,
      authorization_response_iss_parameter_supported: true,
    });
  });

  /* --- dynamic client registration (RFC 7591): the client_id IS the sealed registration --- */
  router.use(['/register', '/token', '/revoke'], cors);
  const regErr = (res: Response, error: string, d: string, status = 400) => res.status(status).set('Cache-Control', 'no-store').json({ error, error_description: d });

  router.post('/register', ...body, (req, res) => {
    if (regIp.blocked(req.ip ?? '?')) return regErr(res, 'invalid_request', 'Too many registrations.', 429);
    regIp.hit(req.ip ?? '?');
    const b = req.body;
    if (!isRec(b)) return regErr(res, 'invalid_client_metadata', 'JSON body required.');
    const uris = b.redirect_uris;
    if (!Array.isArray(uris) || uris.length < 1 || uris.length > 5 || !uris.every((u) => typeof u === 'string' && u.length <= 512)) {
      return regErr(res, 'invalid_redirect_uri', 'redirect_uris must list 1 to 5 URIs.');
    }
    for (const u of uris as string[]) {
      const p = parseUrl(u);
      const ok = !!p && !p.hash && !p.username && !p.password && (config.redirectAllowlist.includes(u) || isLoopback(p));
      if (!ok) return regErr(res, 'invalid_redirect_uri', 'This redirect URI is not allowed on this server.');
    }
    if (b.token_endpoint_auth_method !== undefined && b.token_endpoint_auth_method !== 'none') return regErr(res, 'invalid_client_metadata', 'Only public clients (token_endpoint_auth_method "none") are supported.');
    if (b.grant_types !== undefined && !(Array.isArray(b.grant_types) && b.grant_types.every((g) => g === 'authorization_code' || g === 'refresh_token'))) return regErr(res, 'invalid_client_metadata', 'Unsupported grant_types.');
    if (b.response_types !== undefined && !(Array.isArray(b.response_types) && b.response_types.every((g) => g === 'code'))) return regErr(res, 'invalid_client_metadata', 'Unsupported response_types.');
    const name = cleanName(b.client_name);
    const redirect_uris = uris as string[];
    const client_id = sealer.seal('client', { redirect_uris, client_name: name }, CLIENT_TTL);
    res.status(201).set('Cache-Control', 'no-store').json({
      client_id,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: name,
      redirect_uris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: SCOPES.join(' '),
    });
  });

  /* --- authorize --- */
  const errorPage = (res: Response, status: number, msg: string) => {
    res.status(status).set(pageHeaders()).send(renderErrorPage('Cannot continue', msg));
  };
  const redirectBack = (res: Response, redirect_uri: string, params: Record<string, string | undefined>) => {
    const u = new URL(redirect_uri);
    for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, v);
    u.searchParams.set('iss', config.publicUrl);
    res.redirect(302, u.toString());
  };
  const showLogin = (res: Response, tx: TxClaims, txToken: string, opts: { status?: number; error?: string } = {}) => {
    const origin = new URL(tx.redirect_uri).origin;
    res.status(opts.status ?? 200).set(pageHeaders([origin])).send(renderLoginPage({
      redirectHost: new URL(tx.redirect_uri).host, tx: txToken, error: opts.error,
    }));
  };

  router.get('/authorize', (req, res) => {
    const q = req.query as Record<string, unknown>;
    const client_id = str(q.client_id);
    const redirect_uri = str(q.redirect_uri);
    let client: ClientClaims;
    try { client = sealer.open<ClientClaims>('client', client_id); } catch { return errorPage(res, 400, 'Unknown or expired client. Remove and re-add the connector.'); }
    if (!redirect_uri || !redirectMatches(client.redirect_uris, redirect_uri)) return errorPage(res, 400, 'The redirect URI does not match this client.');
    const state = str(q.state);
    const fail = (error: string, d: string) => redirectBack(res, redirect_uri, { error, error_description: d, state });
    if (q.response_type !== 'code') return fail('unsupported_response_type', 'response_type must be code');
    const challenge = str(q.code_challenge);
    if (!challenge || !/^[A-Za-z0-9_-]{43}$/.test(challenge) || q.code_challenge_method !== 'S256') return fail('invalid_request', 'PKCE with S256 is required');
    const resource = q.resource === undefined ? config.resource : str(q.resource);
    if (resource !== config.resource) return fail('invalid_target', 'unknown resource');
    const scopeReq = q.scope === undefined ? ['mcp'] : (str(q.scope) ?? '\0').split(' ').filter(Boolean);
    if (!scopeReq.length || !scopeReq.every((s) => SCOPES.includes(s))) return fail('invalid_scope', 'unsupported scope');
    if (state !== undefined && state.length > 2048) return fail('invalid_request', 'state too long');
    const tx: TxClaims = { client_id: client_id!, client_name: client.client_name, redirect_uri, code_challenge: challenge, resource, scope: [...new Set(scopeReq)].join(' '), state };
    const txToken = sealer.seal('tx', { ...tx }, TX_TTL);
    showLogin(res, tx, txToken);
  });

  router.post('/authorize', express.urlencoded({ extended: false, limit: '16kb' }), (req, res) => {
    const f = (isRec(req.body) ? req.body : {}) as Record<string, unknown>;
    let tx: TxClaims;
    const txToken = str(f.tx);
    try { tx = sealer.open<TxClaims>('tx', txToken); } catch { return errorPage(res, 400, 'This sign-in page has expired. Start again from the app.'); }
    if (f.deny !== undefined) return redirectBack(res, tx.redirect_uri, { error: 'access_denied', state: tx.state });

    const ip = req.ip ?? '?';
    // Checked before the code itself: while locked out, even the right code is refused.
    if (loginIp.blocked(ip) || loginAll.blocked('all')) {
      log(`authorize: locked out (${loginIp.blocked(ip) ? 'ip' : 'global'})`);
      return showLogin(res, tx, txToken!, { status: 429, error: 'Too many attempts. Please wait and try again later.' });
    }
    const given = normalizePairingCode((str(f.pairing_code) ?? '').slice(0, 64));
    const match = timingSafeEqual(sha(given), expected);
    if (!match) {
      loginIp.hit(ip);
      loginAll.hit('all');
      log('authorize: pairing code rejected');
      return showLogin(res, tx, txToken!, { status: 401, error: 'Incorrect pairing code.' });
    }
    // A correct code is not consumed: the owner may connect several clients.
    loginIp.clear(ip);
    const code = sealer.seal('code', {
      client_id: tx.client_id, redirect_uri: tx.redirect_uri, code_challenge: tx.code_challenge,
      resource: tx.resource, scope: tx.scope, jti: b64u(randomBytes(16)),
    }, CODE_TTL);
    log('authorize: client approved');
    redirectBack(res, tx.redirect_uri, { code, state: tx.state });
  });

  /* --- token --- */
  const tokErr = (res: Response, error: string, d: string, status = 400) => {
    res.status(status).set({ 'Cache-Control': 'no-store', Pragma: 'no-cache' }).json({ error, error_description: d });
  };
  const issue = (res: Response, c: { client_id: string; scope: string }) => {
    const access_token = sealer.seal('access', { client_id: c.client_id, aud: config.resource, scope: c.scope, jti: b64u(randomBytes(16)) }, ACCESS_TTL);
    const refresh_token = sealer.seal('refresh', { client_id: c.client_id, resource: config.resource, scope: c.scope, jti: b64u(randomBytes(16)) }, REFRESH_TTL);
    res.status(200).set({ 'Cache-Control': 'no-store', Pragma: 'no-cache' }).json({ access_token, token_type: 'Bearer', expires_in: ACCESS_TTL, refresh_token, scope: c.scope });
  };

  router.post('/token', ...body, (req, res) => {
    const b = isRec(req.body) ? req.body : undefined;
    if (!b) return tokErr(res, 'invalid_request', 'Send application/x-www-form-urlencoded or JSON.');
    const grant = str(b.grant_type);
    const client_id = str(b.client_id);
    if (!client_id) return tokErr(res, 'invalid_request', 'client_id is required.');
    try { sealer.open('client', client_id); } catch { return tokErr(res, 'invalid_client', 'Unknown client.', 401); }
    const resource = b.resource === undefined ? config.resource : str(b.resource);
    if (resource !== config.resource) return tokErr(res, 'invalid_target', 'Unknown resource.');

    if (grant === 'authorization_code') {
      const code = str(b.code), verifier = str(b.code_verifier), redirect_uri = str(b.redirect_uri);
      if (!code || !verifier || !redirect_uri) return tokErr(res, 'invalid_request', 'code, code_verifier and redirect_uri are required.');
      let c: CodeClaims;
      try { c = sealer.open<CodeClaims>('code', code); } catch { return tokErr(res, 'invalid_grant', 'Invalid authorization code.'); }
      // Burn the code on first presentation, even if the checks below fail.
      if (!consumed.consume(c.jti, c.exp)) return tokErr(res, 'invalid_grant', 'Invalid authorization code.');
      if (c.client_id !== client_id || c.redirect_uri !== redirect_uri || c.resource !== resource) return tokErr(res, 'invalid_grant', 'Invalid authorization code.');
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || !safeEq(s256(verifier), c.code_challenge)) return tokErr(res, 'invalid_grant', 'Invalid authorization code.');
      return issue(res, c);
    }
    if (grant === 'refresh_token') {
      const rt = str(b.refresh_token);
      if (!rt) return tokErr(res, 'invalid_request', 'refresh_token is required.');
      let c: RefreshClaims;
      try { c = sealer.open<RefreshClaims>('refresh', rt); } catch { return tokErr(res, 'invalid_grant', 'Invalid refresh token.'); }
      if (c.client_id !== client_id || c.resource !== resource) return tokErr(res, 'invalid_grant', 'Invalid refresh token.');
      if (!consumed.consume(c.jti, c.exp)) return tokErr(res, 'invalid_grant', 'Invalid refresh token.');
      let scope = c.scope;
      if (b.scope !== undefined) {
        const want = (str(b.scope) ?? '\0').split(' ').filter(Boolean);
        const have = c.scope.split(' ');
        if (!want.length || !want.every((s) => have.includes(s))) return tokErr(res, 'invalid_scope', 'Requested scope exceeds the original grant.');
        scope = [...new Set(want)].join(' ');
      }
      return issue(res, { client_id, scope });
    }
    return tokErr(res, 'unsupported_grant_type', 'Use authorization_code or refresh_token.');
  });

  /* --- revoke (RFC 7009) ---
   * Always 200. Without server-side state there is nothing to delete: a token stays valid until it expires.
   * Real revocation = regenerate the token-sealing secret (invalidates everything). */
  router.post('/revoke', ...body, (_req, res) => {
    res.status(200).set('Cache-Control', 'no-store').json({});
  });

  /* Malformed bodies etc. */
  router.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    const status = typeof (err as { status?: unknown })?.status === 'number' ? (err as { status: number }).status : 400;
    res.status(status >= 400 && status < 500 ? status : 400).set('Cache-Control', 'no-store').json({ error: 'invalid_request', error_description: 'Malformed request.' });
  });

  return router;
}

export { esc };
