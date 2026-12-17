/* Default handler: the owner's authorization page (pairing code), plus the landing and health routes.
 * The pending authorization request is kept by the OAuth provider (consent transaction: single use, 10 minutes,
 * bound to the browser by a cookie); the form only carries an opaque handle. */
import { AuthorizationError, CimdFetchError, type ConsentDescription } from '@cloudflare/workers-oauth-provider';
import { esc, pageHeaders } from '../loginPage.js';
import type { Env } from './env.js';

const MAX_FAILURES = 5;
const WINDOW_SECONDS = 15 * 60;
const FALLBACK_SCOPE = ['mcp'];

/** Same visual style as the local server's page (kept in sync by hand: that module does not export it). */
const CSS = `
:root{color-scheme:light dark}
*{box-sizing:border-box}
body{margin:0;font:16px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;background:#f5f5f7;color:#1d1d1f;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:16px}
main{background:#fff;max-width:440px;width:100%;padding:28px 24px;border-radius:14px;box-shadow:0 2px 14px rgba(0,0,0,.12)}
h1{font-size:1.3rem;margin:0 0 .5rem}
p{margin:.5rem 0}
.host{font-weight:600;word-break:break-all}
.err{background:#fde8e8;color:#8a1111;border:1px solid #e9a4a4;padding:10px 12px;border-radius:8px}
.warn{background:#fff4d6;color:#5c4400;border:1px solid #e0c36a;padding:10px 12px;border-radius:8px}
label{display:block;font-weight:600;margin:1rem 0 .25rem}
input[type=text]{width:100%;font:inherit;padding:10px;border:1px solid #6e6e73;border-radius:8px;background:#fff;color:#1d1d1f}
input:focus,button:focus,a:focus{outline:3px solid #0050c8;outline-offset:2px}
.row{display:flex;gap:10px;margin-top:1.25rem}
button{flex:1;font:inherit;font-weight:600;padding:12px;border-radius:8px;border:1px solid #0050c8;cursor:pointer}
button.go{background:#0050c8;color:#fff}
button.no{background:#fff;color:#0050c8}
.small{font-size:.875rem;color:#444}
@media (prefers-color-scheme:dark){body{background:#111;color:#f2f2f2}main{background:#1c1c1e}.err{background:#4a1515;color:#ffd6d6;border-color:#8a3a3a}.warn{background:#3d3210;color:#ffe9a8;border-color:#8a7425}input[type=text]{background:#2a2a2c;color:#f2f2f2;border-color:#98989d}button.go{background:#3b82f6;border-color:#3b82f6;color:#fff}button.no{background:#1c1c1e;color:#8ab4ff;border-color:#8ab4ff}.small{color:#c7c7cc}}
`;

const shell = (title: string, body: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)}</title><style>${CSS}</style></head>
<body><main>${body}</main></body></html>`;

function consentPage(d: ConsentDescription, handle: string, error?: string): string {
  return shell('Connect Claude to your iCloud', `
<h1>Connect to your iCloud</h1>
<p><span class="host">${esc(d.clientName)}</span> wants to access your iCloud Mail, Calendar, Contacts and Reminders.</p>
<p>After you approve, you will be sent back to <span class="host">${esc(d.redirectHost)}</span>.</p>
${d.redirectIsLoopback ? '<p class="warn">This sends access to an app on your own computer. Continue only if you just started signing in from it.</p>' : ''}
${error ? `<p class="err" role="alert">${esc(error)}</p>` : ''}
<form method="post" autocomplete="off">
<input type="hidden" name="handle" value="${esc(handle)}">
<label for="pairing_code">Pairing code</label>
<input id="pairing_code" name="pairing_code" type="text" autocomplete="off" required placeholder="XXXX-XXXX" spellcheck="false" autocapitalize="characters" maxlength="64">
<p class="small">Shown when you ran the deploy command. Lost it? Run it again to set a new one.</p>
<div class="row"><button class="go" type="submit" name="decision" value="approve">Connect</button><button class="no" type="submit" name="decision" value="deny" formnovalidate>Cancel</button></div>
</form>
<p class="small">Your iCloud credentials stay in this Worker. They are never sent to Claude.</p>`);
}

function html(body: string, status: number, headers: Headers, redirectOrigin?: string): Response {
  const h = new Headers(headers);
  for (const [k, v] of Object.entries(pageHeaders(redirectOrigin ? [redirectOrigin] : []))) h.set(k, v);
  return new Response(body, { status, headers: h });
}

function errorPage(title: string, message: string, status = 400): Response {
  return html(shell(title, `<h1>${esc(title)}</h1><p class="err" role="alert">${esc(message)}</p><p class="small">You can close this tab and start again from the app.</p>`), status, new Headers());
}

/** Compares two strings in constant time (by hashing both, then XOR-ing the digests). */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([crypto.subtle.digest('SHA-256', enc.encode(a)), crypto.subtle.digest('SHA-256', enc.encode(b))]);
  const x = new Uint8Array(ha), y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}

export const normalizeCode = (s: string): string => s.toUpperCase().replace(/[\s-]+/g, '');

const failKey = (request: Request) => `fail:${request.headers.get('cf-connecting-ip') ?? 'unknown'}`;

async function failureCount(env: Env, request: Request): Promise<number> {
  const v = await env.OAUTH_KV.get(failKey(request));
  const n = v ? Number.parseInt(v, 10) : 0;
  return Number.isFinite(n) ? n : 0;
}

async function recordFailure(env: Env, request: Request, current: number): Promise<void> {
  await env.OAUTH_KV.put(failKey(request), String(current + 1), { expirationTtl: WINDOW_SECONDS });
}

function describeFailure(e: unknown): Response {
  if (e instanceof AuthorizationError) return errorPage('Cannot authorize', e.description || 'The authorization request is not valid.');
  if (e instanceof CimdFetchError) return errorPage('Cannot authorize', 'This app could not be verified.');
  throw e;
}

async function authorize(request: Request, env: Env): Promise<Response> {
  const oauth = env.OAUTH_PROVIDER;
  if (request.method === 'GET') {
    try {
      const authRequest = await oauth.parseAuthRequest(request);
      const details = await oauth.describeConsent(authRequest);
      const consent = await oauth.beginConsent(authRequest);
      return html(consentPage(details, consent.handle), 200, consent.headers, new URL(details.redirectUri).origin);
    } catch (e) {
      if (e instanceof AuthorizationError && e.redirectTo) return Response.redirect(e.redirectTo, 302);
      return describeFailure(e);
    }
  }
  if (request.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, POST' } });

  const form = await request.formData().catch(() => null);
  if (!form) return errorPage('Cannot authorize', 'The form could not be read.');
  const handle = String(form.get('handle') ?? '');

  try {
    if (form.get('decision') === 'deny') {
      const denied = await oauth.denyConsent(request, handle);
      const headers = new Headers(denied.headers);
      headers.set('Location', denied.redirectTo);
      return new Response(null, { status: 302, headers });
    }

    const failures = await failureCount(env, request);
    if (failures >= MAX_FAILURES) {
      return errorPage('Too many attempts', 'Too many wrong pairing codes. Try again in 15 minutes.', 429);
    }
    const expected = normalizeCode(env.OWNER_CODE ?? '');
    const given = normalizeCode(String(form.get('pairing_code') ?? ''));
    // Fail closed when the secret is missing or trivially short.
    const good = expected.length >= 8 && (await safeEqual(given, expected));
    if (!good) {
      await recordFailure(env, request, failures);
      // The consent handle was not consumed: show the same page again with an error.
      const authRequest = await oauth.parseAuthRequest(request);
      const details = await oauth.describeConsent(authRequest);
      return html(consentPage(details, handle, 'Wrong pairing code.'), 403, new Headers(), new URL(details.redirectUri).origin);
    }

    const approved = await oauth.approveConsent(request, handle);
    const scope = approved.request.scope.length ? approved.request.scope : FALLBACK_SCOPE;
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: 'owner',
      metadata: {},
      scope,
      props: { owner: true },
    });
    await env.OAUTH_KV.delete(failKey(request));
    const headers = new Headers(approved.headers);
    headers.set('Location', redirectTo);
    headers.set('Cache-Control', 'no-store');
    return new Response(null, { status: 302, headers });
  } catch (e) {
    return describeFailure(e);
  }
}

/** Typed with the Node/DOM `Request`/`Response` (the Workers typings clash with @types/node); cast at the provider. */
export const defaultHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/authorize') return authorize(request, env);
    if (url.pathname === '/healthz') return new Response('ok', { headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } });
    if (url.pathname === '/') {
      return new Response(`iCloud MCP server running. Add ${url.origin}/mcp as a custom connector in claude.ai.\n`, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
    return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  },
};
