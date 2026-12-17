import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configPath, defaultAppConfig, loadAppConfig, saveAppConfig, validateAppConfig } from '../src/appConfig.js';

let dir: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'icmcp-cfg-')); env = { ICLOUD_MCP_HOME: join(dir, 'h') }; });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('appConfig', () => {
  it('returns defaults when no file exists', () => {
    expect(loadAppConfig(env)).toEqual({ port: 3000, tunnel: { kind: 'tailscale' } });
  });
  it('honours ICLOUD_MCP_HOME', () => {
    expect(configPath(env)).toBe(join(dir, 'h', 'config.json'));
  });
  it('round-trips and writes mode 0600', () => {
    const cfg = { port: 4000, tunnel: { kind: 'cloudflare' as const, cloudflare: { tunnelName: 'my-tunnel', hostname: 'mcp.example.com' } }, extraRedirectUris: ['https://x.example/cb'], readOnly: true };
    saveAppConfig(cfg, env);
    if (process.platform !== 'win32') expect(statSync(configPath(env)).mode & 0o777).toBe(0o600); // POSIX permission bits do not exist on Windows
    expect(loadAppConfig(env)).toEqual(cfg);
  });
  it('rejects invalid values', () => {
    const bad: unknown[] = [
      [], { port: 0 }, { port: 70000 }, { port: '3000' }, { port: 1.5 },
      { tunnel: { kind: 'ngrok' } }, { tunnel: { kind: 'cloudflare' } },
      { tunnel: { kind: 'cloudflare', cloudflare: { tunnelName: 'a b', hostname: 'x.example.com' } } },
      { tunnel: { kind: 'cloudflare', cloudflare: { tunnelName: 'a', hostname: 'nohost' } } },
      { extraRedirectUris: 'x' }, { extraRedirectUris: ['javascript:alert(1)'] }, { extraRedirectUris: ['nope'] },
      { readOnly: 'yes' }, { password: 'x' }, { tunnel: { kind: 'none', port: 3 } },
    ];
    for (const b of bad) expect(() => validateAppConfig(b), JSON.stringify(b)).toThrow();
  });
  it('fails on malformed JSON', () => {
    mkdirSync(join(dir, 'h'), { recursive: true });
    writeFileSync(configPath(env), '{nope');
    expect(() => loadAppConfig(env)).toThrow(/not valid JSON/);
  });
  it('does not save an invalid config', () => {
    expect(() => saveAppConfig({ ...defaultAppConfig(), port: -1 }, env)).toThrow();
  });
});

describe('appConfig backend and cloudflare', () => {
  it('round-trips backend and the last Cloudflare deployment', () => {
    const cfg = { port: 3000, tunnel: { kind: 'none' as const }, backend: 'apple-native' as const,
      cloudflare: { name: 'icloud-mcp', url: 'https://icloud-mcp.me.workers.dev', deployedAt: '2026-12-17T10:00:00.000Z' } };
    saveAppConfig(cfg, env);
    expect(loadAppConfig(env)).toEqual(cfg);
  });
  it('rejects a bad backend, an http URL and unknown keys', () => {
    expect(() => validateAppConfig({ backend: 'x' })).toThrow(/backend/);
    expect(() => validateAppConfig({ cloudflare: { name: 'ok', url: 'http://a.b' } })).toThrow(/https/);
    expect(() => validateAppConfig({ cloudflare: { name: 'Bad Name' } })).toThrow(/name/);
    expect(() => validateAppConfig({ cloudflare: { name: 'ok', token: 'x' } })).toThrow(/unknown key/);
  });
});

describe('appConfig native switches', () => {
  const full = { apps: ['photos', 'safari'] as const, disableApps: ['maps'] as const, allowFilesWrite: true, allowShortcutRun: true, allowedShortcuts: ['Morning'], allowPhotosDelete: true, allowIworkExport: true };
  it('round-trips the persistent switches', () => {
    const cfg = { ...defaultAppConfig(), ...full, apps: [...full.apps], disableApps: [...full.disableApps] };
    saveAppConfig(cfg, env);
    expect(loadAppConfig(env)).toEqual(cfg);
  });
  it('is off by default: no key is written for a default config', () => {
    for (const k of ['apps', 'disableApps', 'allowFilesWrite', 'allowShortcutRun', 'allowedShortcuts', 'allowPhotosDelete', 'allowIworkExport']) expect(defaultAppConfig()).not.toHaveProperty(k);
  });
  it('rejects unknown apps (with the valid list) and wrong types', () => {
    expect(() => validateAppConfig({ apps: ['photos', 'fax'] })).toThrow(/"apps": unknown app "fax"\. Valid apps: messages, notes/);
    expect(() => validateAppConfig({ disableApps: ['fax'] })).toThrow(/disableApps/);
    expect(() => validateAppConfig({ apps: 'photos' })).toThrow(/array/);
    expect(() => validateAppConfig({ apps: [] })).toThrow(/at least one app/);
    for (const k of ['allowFilesWrite', 'allowShortcutRun', 'allowPhotosDelete', 'allowIworkExport']) expect(() => validateAppConfig({ [k]: 'yes' }), k).toThrow(/boolean/);
    expect(() => validateAppConfig({ allowedShortcuts: 'Morning' })).toThrow(/array/);
    expect(() => validateAppConfig({ allowedShortcuts: [''] })).toThrow(/shortcut names/);
  });
});
