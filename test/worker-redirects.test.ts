import { describe, expect, it } from 'vitest';
import { hostAllowed, parseExtraRedirectUris, redirectUriAllowed } from '../src/worker/redirects.js';

describe('redirectUriAllowed', () => {
  it.each([
    'https://claude.ai/api/mcp/auth_callback',
    'https://claude.com/api/mcp/auth_callback',
    'https://app.claude.ai/cb',
    'http://localhost/callback',
    'http://localhost:8123/callback',
    'http://127.0.0.1:54321/cb',
    'http://[::1]:9999/cb',
    'https://chatgpt.com/connector_platform_oauth_redirect',
    'https://chatgpt.com/connector/oauth/abc123',
  ])('accepts %s', (u) => expect(redirectUriAllowed(u)).toBe(true));

  it.each([
    'https://evil.example/cb',
    'https://chatgpt.com.evil.example/connector_platform_oauth_redirect',
    'https://chatgpt.com.evil.example/connector/oauth/abc',
    'https://chatgpt.com/connector/oauthX',
    'https://chatgpt.com/connector/oauth/',
    'https://chatgpt.com/connector/oauth/../x',
    'https://chatgpt.com/connector_platform_oauth_redirect/x',
    'https://chatgpt.com:8443/connector_platform_oauth_redirect',
    'http://chatgpt.com/connector_platform_oauth_redirect',
    'https://chatgpt.com@evil.example/connector/oauth/abc',
    'https://evilclaude.ai/cb',
    'https://claude.ai.evil.example/cb',
    'http://claude.ai/cb',
    'https://claude.ai/cb#frag',
    'javascript:alert(1)',
    'data:text/html,hi',
    'file:///etc/passwd',
    'cursor://anysphere.cursor-retrieval/oauth/callback',
    'not a url',
    '',
  ])('refuses %s', (u) => expect(redirectUriAllowed(u)).toBe(false));

  it('refuses non-strings', () => {
    expect(redirectUriAllowed(undefined)).toBe(false);
    expect(redirectUriAllowed(42)).toBe(false);
  });

  it('accepts an extra URI by exact comparison only', () => {
    const extra = parseExtraRedirectUris('cursor://anysphere.cursor-retrieval/oauth/callback, https://client.example/cb');
    expect(extra).toHaveLength(2);
    expect(redirectUriAllowed('cursor://anysphere.cursor-retrieval/oauth/callback', extra)).toBe(true);
    expect(redirectUriAllowed('https://client.example/cb', extra)).toBe(true);
    expect(redirectUriAllowed('cursor://anysphere.cursor-retrieval/oauth/callback2', extra)).toBe(false);
    expect(redirectUriAllowed('https://client.example/cb/', extra)).toBe(false);
    expect(redirectUriAllowed('https://client.example/other', extra)).toBe(false);
  });

  it('never accepts javascript:, data: or file: even when listed', () => {
    const extra = parseExtraRedirectUris('javascript:alert(1) data:text/html,x file:///etc/passwd https://ok.example/cb');
    expect(extra).toEqual(['https://ok.example/cb']);
    expect(redirectUriAllowed('javascript:alert(1)', ['javascript:alert(1)'])).toBe(false);
  });
});

describe('parseExtraRedirectUris', () => {
  it('splits on commas and whitespace and drops junk', () => {
    expect(parseExtraRedirectUris(undefined)).toEqual([]);
    expect(parseExtraRedirectUris('')).toEqual([]);
    expect(parseExtraRedirectUris(' a://b/c,,  https://x.example/y\nvscode://z/w ,nonsense')).toEqual(['a://b/c', 'https://x.example/y', 'vscode://z/w']);
  });
});

describe('hostAllowed', () => {
  it('matches claude hosts, their subdomains and loopback only', () => {
    for (const h of ['claude.ai', 'a.claude.com', 'localhost', '127.0.0.1', '[::1]']) expect(hostAllowed(h)).toBe(true);
    for (const h of ['evil.example', 'notclaude.ai', 'claude.ai.evil.example', 'chatgpt.com']) expect(hostAllowed(h)).toBe(false);
  });
});
