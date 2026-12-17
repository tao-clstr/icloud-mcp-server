/* Redirect URI allowlist for dynamic client registration. Pure functions: no Workers API, testable under Node. */

const CLAUDE_HOSTS = ['claude.ai', 'claude.com'];
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];
/** Schemes that must never be a redirect target, even when listed in EXTRA_REDIRECT_URIS. */
const FORBIDDEN_SCHEMES = ['javascript:', 'data:', 'file:', 'vbscript:', 'blob:'];

/** ChatGPT, documented by OpenAI (https://developers.openai.com/apps-sdk/build/auth): one fixed callback, plus a
 *  callback of its own for each connector under a fixed path prefix. */
const CHATGPT_ORIGIN = 'https://chatgpt.com';
const CHATGPT_STABLE_PATH = '/connector_platform_oauth_redirect';
const CHATGPT_PREFIX = '/connector/oauth/';

export const isLoopbackHost = (host: string): boolean => LOOPBACK_HOSTS.includes(host);

/** claude.ai / claude.com and their subdomains, or a loopback host. Used for browser origins (CORS-style check). */
export function hostAllowed(host: string): boolean {
  return CLAUDE_HOSTS.some((h) => host === h || host.endsWith('.' + h)) || isLoopbackHost(host);
}

/** Parses EXTRA_REDIRECT_URIS (comma- or whitespace-separated). Entries that are not absolute URIs or that use a
 *  forbidden scheme are dropped. */
export function parseExtraRedirectUris(raw: string | undefined): string[] {
  if (!raw) return [];
  const out: string[] = [];
  for (const item of raw.split(/[\s,]+/)) {
    if (!item) continue;
    try {
      if (FORBIDDEN_SCHEMES.includes(new URL(item).protocol)) continue;
    } catch { continue; }
    out.push(item);
  }
  return out;
}

/** True when a client may register this redirect URI. */
export function redirectUriAllowed(uri: unknown, extra: readonly string[] = []): boolean {
  if (typeof uri !== 'string' || uri === '') return false;
  let u: URL;
  try { u = new URL(uri); } catch { return false; }
  if (FORBIDDEN_SCHEMES.includes(u.protocol)) return false;
  if (u.hash) return false; // RFC 6749 section 3.1.2: no fragment
  // Operator-approved URIs (custom schemes such as cursor://...): exact comparison only.
  if (extra.includes(uri)) return true;
  if (u.username || u.password) return false;
  if (u.protocol === 'https:' && CLAUDE_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith('.' + h))) return true;
  if ((u.protocol === 'http:' || u.protocol === 'https:') && isLoopbackHost(u.hostname)) return true;
  if (u.origin === CHATGPT_ORIGIN) {
    if (u.pathname === CHATGPT_STABLE_PATH) return true;
    if (u.pathname.startsWith(CHATGPT_PREFIX) && u.pathname.length > CHATGPT_PREFIX.length) return true;
  }
  return false;
}
