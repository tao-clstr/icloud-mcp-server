import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deployVps, normalizeDomain, setEnvVar, type DeployVpsOptions } from '../../src/vps/deployVps.js';

const REAL_ROOT = fileURLToPath(new URL('../../', import.meta.url));
let tmp: string; let root: string; let out: string[];
const KEY = 'cd'.repeat(32);
const rnd = (n: number) => Buffer.alloc(n, 0xcd);

const FILES: Record<string, string> = {
  'docker-compose.yml': 'services:\n  icloud-mcp:\n    build:\n      context: ..\n      dockerfile: docker/Dockerfile\n    image: icloud-mcp-server:local\n    env_file: .env\n    volumes:\n      - icloud-mcp-data:/data\n',
  'compose.caddy.yml': '# caddy overlay\nservices:\n  caddy:\n    image: caddy:2-alpine\n',
  'compose.tailscale.yml': '# tailscale overlay\nservices:\n  tailscale:\n    image: tailscale/tailscale:stable\n',
  'compose.cloudflared.yml': '# cloudflared overlay\nservices:\n  cloudflared:\n    image: cloudflare/cloudflared:latest\n',
  Caddyfile: '{$ICLOUD_MCP_DOMAIN} {\n\treverse_proxy icloud-mcp:3000\n}\n',
  'tailscale-serve.json': '{"TCP":{}}\n',
  '.env.example': '# example\nICLOUD_MCP_DATA_KEY=\nICLOUD_MCP_PUBLIC_URL=\n# ICLOUD_MCP_DOMAIN=mcp.example.com\n# TS_AUTHKEY=\n# TUNNEL_TOKEN=\n',
};
beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), 'icmcp-dvps-'));
  root = path.join(tmp, 'pkg');
  mkdirSync(path.join(root, 'docker'), { recursive: true });
  for (const [k, v] of Object.entries(FILES)) writeFileSync(path.join(root, 'docker', k), v);
  out = [];
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const run = (o: DeployVpsOptions = {}, extra: { packageRoot?: string } = {}) =>
  deployVps({ out: path.join(tmp, 'dest'), ...o }, { out: (s) => out.push(s), packageRoot: extra.packageRoot ?? root, randomBytes: rnd });
const dest = (f: string) => path.join(tmp, 'dest', f);
const mode = (f: string) => statSync(dest(f)).mode & 0o777;

describe('deploy vps', () => {
  it('writes compose, the Caddy overlay and Caddyfile, and a filled .env (0600)', () => {
    const r = run({ proxy: 'caddy', domain: 'mcp.example.com' });
    expect(readdirSync(dest('.')).sort()).toEqual(['.env', 'Caddyfile', 'compose.caddy.yml', 'docker-compose.yml']);
    expect(r.files.map((f) => f.name)).toEqual(['docker-compose.yml', 'compose.caddy.yml', 'Caddyfile', '.env']);
    const compose = readFileSync(dest('docker-compose.yml'), 'utf8');
    expect(compose).toContain(`context: ${JSON.stringify(root)}`);
    expect(compose).not.toContain('context: ..');
    expect(compose).toContain('dockerfile: docker/Dockerfile');
    expect(compose).toContain('image: icloud-mcp-server:local');
    expect(readFileSync(dest('Caddyfile'), 'utf8')).toBe(FILES.Caddyfile);
    const env = readFileSync(dest('.env'), 'utf8');
    expect(env).toContain(`ICLOUD_MCP_DATA_KEY=${KEY}`);
    expect(env).toContain('ICLOUD_MCP_PUBLIC_URL=https://mcp.example.com');
    expect(env).toMatch(/^ICLOUD_MCP_DOMAIN=mcp\.example\.com$/m);
    expect(env).toContain('COMPOSE_FILE=docker-compose.yml:compose.caddy.yml');
    expect(env).toContain('# TS_AUTHKEY=');
    if (process.platform !== 'win32') { // POSIX permission bits do not exist on Windows (NTFS reports 0o666)
      expect(mode('.env')).toBe(0o600);
      expect(mode('docker-compose.yml')).toBe(0o644);
    }
    expect(r.publicUrl).toBe('https://mcp.example.com');
  });

  it('ends with the exact commands to run', () => {
    run({ proxy: 'caddy', domain: 'mcp.example.com' });
    const text = out.join('\n');
    expect(text).toContain(`cd ${path.join(tmp, 'dest')}`);
    expect(text).toContain('docker compose up -d --build');
    expect(text).toContain('docker compose exec -it icloud-mcp node dist/index.js setup --mode vps');
    expect(text).toContain('https://mcp.example.com/mcp');
    expect(text).toContain('DNS: point mcp.example.com');
    expect(text).not.toContain(KEY);
  });

  it('a new random key each time (randomBytes(32), 64 hex characters)', () => {
    deployVps({ out: path.join(tmp, 'a'), proxy: 'none' }, { out: () => undefined, packageRoot: root });
    deployVps({ out: path.join(tmp, 'b'), proxy: 'none' }, { out: () => undefined, packageRoot: root });
    const k = (d: string) => /^ICLOUD_MCP_DATA_KEY=([0-9a-f]{64})$/m.exec(readFileSync(path.join(tmp, d, '.env'), 'utf8'))?.[1];
    expect(k('a')).toBeTruthy();
    expect(k('b')).toBeTruthy();
    expect(k('a')).not.toBe(k('b'));
  });

  it.each([
    ['tailscale', 'compose.tailscale.yml', ['tailscale-serve.json'], /TS_AUTHKEY/],
    ['cloudflare', 'compose.cloudflared.yml', [], /TUNNEL_TOKEN/],
    ['none', undefined, [], /Edit \.env first/],
  ] as const)('proxy %s', (proxy, overlay, extras, hint) => {
    run({ proxy, ...(proxy === 'none' ? {} : { domain: 'icloud-mcp.tail1234.ts.net' }) });
    const names = readdirSync(dest('.')).sort();
    expect(names).toEqual(['.env', 'docker-compose.yml', ...(overlay ? [overlay] : []), ...extras].sort());
    const env = readFileSync(dest('.env'), 'utf8');
    if (overlay) expect(env).toContain(`COMPOSE_FILE=docker-compose.yml:${overlay}`);
    else expect(env).not.toContain('COMPOSE_FILE');
    expect(out.join('\n')).toMatch(hint);
  });

  it('caddy needs a domain; a domain alone chooses caddy; a bad domain or proxy is refused; nothing is written', () => {
    expect(() => run({ proxy: 'caddy' })).toThrow(/needs --domain/);
    expect(existsSync(dest('.'))).toBe(false);
    run({ domain: 'https://MCP.Example.com/' });
    expect(existsSync(dest('compose.caddy.yml'))).toBe(true);
    expect(() => run({ domain: 'mcp.example.com/path' }, {})).toThrow(/host name/);
    expect(() => normalizeDomain('localhost')).toThrow();
    expect(() => run({ proxy: 'nginx' as never })).toThrow(/--proxy must be/);
  });

  it('--image keeps only image: (no build section)', () => {
    run({ proxy: 'none', image: 'ghcr.io/me/icloud-mcp-server:1.2' });
    const c = readFileSync(dest('docker-compose.yml'), 'utf8');
    expect(c).toContain('image: ghcr.io/me/icloud-mcp-server:1.2');
    expect(c).not.toMatch(/build:|context:|dockerfile:/);
    expect(c).toContain('env_file: .env');
    expect(out.join('\n')).toContain('docker compose pull && docker compose up -d');
    expect(out.join('\n')).not.toContain('--build');
    expect(() => run({ image: 'bad name; rm' }, {})).toThrow(/--image/);
  });

  it('handles the flow-style build section as well', () => {
    writeFileSync(path.join(root, 'docker', 'docker-compose.yml'), 'services:\n  icloud-mcp:\n    build: { context: .., dockerfile: docker/Dockerfile }\n    image: icloud-mcp-server:local\n');
    run({ proxy: 'none' });
    expect(readFileSync(dest('docker-compose.yml'), 'utf8')).toContain(`build: { context: ${JSON.stringify(root)}, dockerfile: docker/Dockerfile }`);
    rmSync(dest('.'), { recursive: true });
    run({ proxy: 'none', image: 'x/y:z' });
    expect(readFileSync(dest('docker-compose.yml'), 'utf8')).toBe('services:\n  icloud-mcp:\n    image: x/y:z\n');
  });

  it('never overwrites without --force, and writes nothing in that case', () => {
    run({ proxy: 'none' });
    writeFileSync(dest('.env'), 'MINE=1\n');
    writeFileSync(dest('docker-compose.yml'), 'mine\n');
    expect(() => run({ proxy: 'none' })).toThrow(/already exist[^]*Nothing was written[^]*--force/);
    expect(readFileSync(dest('.env'), 'utf8')).toBe('MINE=1\n');
    expect(readFileSync(dest('docker-compose.yml'), 'utf8')).toBe('mine\n');
  });

  it('--force overwrites but keeps the existing data key (a new one would lock the data volume)', () => {
    run({ proxy: 'none' });
    writeFileSync(dest('.env'), `ICLOUD_MCP_DATA_KEY=${'ab'.repeat(32)}\nOTHER=1\n`, { mode: 0o644 });
    out.length = 0;
    run({ proxy: 'caddy', domain: 'mcp.example.com', force: true });
    const env = readFileSync(dest('.env'), 'utf8');
    expect(env).toContain(`ICLOUD_MCP_DATA_KEY=${'ab'.repeat(32)}`);
    expect(env).not.toContain('OTHER=1');
    expect(env).toContain('ICLOUD_MCP_PUBLIC_URL=https://mcp.example.com');
    if (process.platform !== 'win32') expect(mode('.env')).toBe(0o600); // POSIX permission bits do not exist on Windows
    expect(out.join('\n')).toContain('existing ICLOUD_MCP_DATA_KEY');
  });

  it('--print shows everything with the key hidden and writes nothing', () => {
    run({ proxy: 'caddy', domain: 'mcp.example.com', print: true });
    expect(existsSync(dest('.'))).toBe(false);
    const text = out.join('\n');
    for (const t of ['--- docker-compose.yml', '--- compose.caddy.yml', '--- Caddyfile', '--- .env (mode 600)', 'ICLOUD_MCP_PUBLIC_URL=https://mcp.example.com', '<64 hex characters, hidden>', 'docker compose up -d --build']) expect(text).toContain(t);
    expect(text).not.toContain(KEY);
    expect(text).not.toMatch(/[0-9a-f]{64}/);
  });

  it('--print does not even create the folder or read an existing .env', () => {
    mkdirSync(dest('.'), { recursive: true });
    writeFileSync(dest('.env'), `ICLOUD_MCP_DATA_KEY=${'ab'.repeat(32)}\n`);
    run({ proxy: 'none', print: true, force: true });
    expect(out.join('\n')).not.toContain('ab'.repeat(32));
    expect(readdirSync(dest('.'))).toEqual(['.env']);
  });

  it('fails clearly when the docker/ folder is missing', () => {
    expect(() => run({ proxy: 'none' }, { packageRoot: path.join(tmp, 'empty') })).toThrow(/was not found/);
  });

  it('setEnvVar replaces a plain or commented line, or appends', () => {
    expect(setEnvVar('A=\nB=2\n', 'A', 'x')).toBe('A=x\nB=2\n');
    expect(setEnvVar('# A=old\n', 'A', 'x')).toBe('A=x\n');
    expect(setEnvVar('B=2', 'A', '$&x')).toBe('B=2\nA=$&x\n');
  });

  it('works on the real docker/ files of this repository', () => {
    const r = deployVps({ out: path.join(tmp, 'real'), proxy: 'caddy', domain: 'mcp.example.com' }, { out: () => undefined, packageRoot: REAL_ROOT, randomBytes: rnd });
    expect(r.files.map((f) => f.name)).toEqual(['docker-compose.yml', 'compose.caddy.yml', 'Caddyfile', '.env']);
    const c = readFileSync(path.join(tmp, 'real', 'docker-compose.yml'), 'utf8');
    expect(c).toContain(`context: ${JSON.stringify(REAL_ROOT.replace(/[\\/]+$/, ''))}`);
    expect(c).toContain('icloud-mcp-data:/data');
    const env = readFileSync(path.join(tmp, 'real', '.env'), 'utf8');
    expect(env).toMatch(/^ICLOUD_MCP_DATA_KEY=[0-9a-f]{64}$/m);
    expect(env).toMatch(/^ICLOUD_MCP_PUBLIC_URL=https:\/\/mcp\.example\.com$/m);
    expect(env).toMatch(/^ICLOUD_MCP_DOMAIN=mcp\.example\.com$/m);
  });
});
