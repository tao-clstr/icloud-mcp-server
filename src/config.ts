/* Minimal shared constants and validation. No environment is read here. */

export class ConfigError extends Error {}

/** Redirect URIs claude.ai uses for custom connectors. Loopback http redirects are always accepted too. */
export const DEFAULT_REDIRECTS = [
  'https://claude.ai/api/mcp/auth_callback',
  'https://claude.com/api/mcp/auth_callback',
];

/** Validates the public origin and strips trailing slashes. https only, except http on loopback (tests). */
export function normalizePublicUrl(raw: string): string {
  let u: URL;
  try { u = new URL(raw.trim().replace(/\/+$/, '')); } catch { throw new ConfigError('The public URL is not a valid URL.'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && local)) throw new ConfigError('The public URL must be https:// (http only for loopback).');
  if (u.pathname !== '/' || u.search || u.hash || u.username || u.password) throw new ConfigError('The public URL must be an origin only (no path).');
  return u.origin;
}

export interface AuthContext {
  /** https://host, no trailing slash. */
  publicUrl: string;
  /** `${publicUrl}/mcp`, the token audience. */
  resource: string;
  redirectAllowlist: string[];
}

export function authContext(publicUrl: string, extraRedirectUris: string[] = []): AuthContext {
  const origin = normalizePublicUrl(publicUrl);
  return { publicUrl: origin, resource: `${origin}/mcp`, redirectAllowlist: [...DEFAULT_REDIRECTS, ...extraRedirectUris] };
}
