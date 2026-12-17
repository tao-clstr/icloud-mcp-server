import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureHelper, parseSha256, ENTITLEMENTS_PLIST, type Runner } from '../src/native/helperInstall.js';
import { helperCacheDir, helperCandidates, resolveHelperPath } from '../src/native/lib/helper.js';

const ARCHIVE = Buffer.from('fake-archive-bytes');
const SHA = createHash('sha256').update(ARCHIVE).digest('hex');

let dir = '';
let cache = '';
let out: string[];
const io = () => ({ out: (s: string) => { out.push(s); } });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'icmcp-helper-'));
  cache = join(dir, 'cache');
  out = [];
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Fake codesign/tar: `signed` is the set of paths whose signature is valid; a --force sign adds the path. */
function fakeRun(opts: { validAfterSign?: boolean } = {}) {
  const calls: string[][] = [];
  const signed = new Set<string>();
  const run: Runner = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd.endsWith('codesign') && args[0] === '-v') return { code: signed.has(args[1]!) ? 0 : 1, stdout: '', stderr: 'invalid' };
    if (cmd.endsWith('codesign') && args[0] === '--force') {
      expect(args).toContain('--entitlements');
      if (opts.validAfterSign !== false) signed.add(args[args.length - 1]!);
      return { code: 0, stdout: '', stderr: '' };
    }
    if (cmd.endsWith('tar')) {
      writeFileSync(join(args[args.indexOf('-C') + 1]!, 'apple-mcp-helper'), 'binary');
      return { code: 0, stdout: '', stderr: '' };
    }
    return { code: 1, stdout: '', stderr: 'unexpected' };
  };
  return { run, calls, signed };
}

const dl = (urls: string[], over: Record<string, Buffer | Error> = {}) => async (url: string): Promise<Buffer> => {
  urls.push(url);
  const hit = over[url];
  if (hit instanceof Error) throw hit;
  if (hit) return hit;
  return url.endsWith('.sha256') ? Buffer.from(`${SHA}  apple-mcp-helper-universal.tar.gz\n`) : ARCHIVE;
};

describe('ensureHelper', () => {
  it('does nothing when a helper is already present and validly signed', async () => {
    const existing = join(dir, 'existing');
    writeFileSync(existing, 'x');
    const f = fakeRun();
    f.signed.add(existing);
    const urls: string[] = [];
    const r = await ensureHelper({ io: io(), run: f.run, download: dl(urls), candidates: [existing], cacheDir: cache, platform: 'darwin' });
    expect(r).toEqual({ status: 'present', path: existing });
    expect(urls).toEqual([]);
  });

  it('downloads from the Release of this version, checks the SHA-256, installs in the cache and signs ad hoc', async () => {
    const f = fakeRun();
    const urls: string[] = [];
    const r = await ensureHelper({ io: io(), run: f.run, download: dl(urls), candidates: [], cacheDir: cache, version: '9.9.9', platform: 'darwin' });
    const path = join(cache, 'apple-mcp-helper');
    expect(r).toEqual({ status: 'downloaded', path });
    expect(urls).toEqual([
      'https://github.com/tao-clstr/icloud-mcp-server/releases/download/v9.9.9/apple-mcp-helper-universal.tar.gz',
      'https://github.com/tao-clstr/icloud-mcp-server/releases/download/v9.9.9/apple-mcp-helper-universal.tar.gz.sha256',
    ]);
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o111).not.toBe(0); // no execute bit on Windows
    expect(f.calls.some((c) => c[1] === '--force' && c.includes('-s') && c.includes('-'))).toBe(true);
    expect(ENTITLEMENTS_PLIST).toContain('com.apple.security.personal-information.calendars');
  });

  it('does not re-sign a download whose signature is already valid', async () => {
    const f = fakeRun();
    const base = f.run;
    const run: Runner = async (cmd, args) => (cmd.endsWith('codesign') && args[0] === '-v' ? { code: 0, stdout: '', stderr: '' } : base(cmd, args));
    await ensureHelper({ io: io(), run, download: dl([]), candidates: [], cacheDir: cache, version: '1.0.0', platform: 'darwin' });
    expect(f.calls.some((c) => c[1] === '--force')).toBe(false);
  });

  it('refuses a wrong SHA-256, installs nothing, and falls back to a local build', async () => {
    const f = fakeRun();
    const urls: string[] = [];
    const bad = 'f'.repeat(64);
    const over = { 'https://github.com/tao-clstr/icloud-mcp-server/releases/download/v1.0.0/apple-mcp-helper-universal.tar.gz.sha256': Buffer.from(bad) };
    let built = 0;
    const r = await ensureHelper({
      io: io(), run: f.run, download: dl(urls, over), candidates: [], cacheDir: cache, version: '1.0.0', platform: 'darwin',
      buildable: () => true, build: async () => { built++; return '/built/apple-mcp-helper'; },
    });
    expect(r).toEqual({ status: 'built', path: '/built/apple-mcp-helper' });
    expect(built).toBe(1);
    expect(existsSync(join(cache, 'apple-mcp-helper'))).toBe(false);
    expect(out.join('\n')).toContain('SHA-256 mismatch');
  });

  it('on a 404 without Swift tools, explains what to install and builds nothing', async () => {
    const f = fakeRun();
    let built = 0;
    const r = await ensureHelper({
      io: io(), run: f.run, candidates: [], cacheDir: cache, version: '1.0.0', platform: 'darwin',
      download: async (u) => { throw new Error(`HTTP 404 for ${u}`); },
      buildable: () => false, build: async () => { built++; return 'x'; },
    });
    expect(r.status).toBe('unavailable');
    expect(built).toBe(0);
    const text = out.join('\n');
    expect(text).toContain('HTTP 404');
    expect(text).toContain('xcode-select --install');
    expect(text).toContain('Mail, Notes, Messages and Music work without the helper');
  });

  it('a failed build ends with the manual steps', async () => {
    const r = await ensureHelper({
      io: io(), run: fakeRun().run, candidates: [], cacheDir: cache, version: '1.0.0', platform: 'darwin',
      download: async () => { throw new Error('offline'); }, buildable: () => true, build: async () => { throw new Error('swift exploded'); },
    });
    expect(r.status).toBe('unavailable');
    expect(out.join('\n')).toContain('swift exploded');
    expect(out.join('\n')).toContain('xcode-select --install');
  });

  it('re-signs a cached helper whose signature is invalid, without downloading', async () => {
    mkdirSync(cache, { recursive: true });
    const cached = join(cache, 'apple-mcp-helper');
    writeFileSync(cached, 'x');
    const f = fakeRun();
    const urls: string[] = [];
    const r = await ensureHelper({ io: io(), run: f.run, download: dl(urls), candidates: [cached], cacheDir: cache, platform: 'darwin' });
    expect(r).toEqual({ status: 'present', path: cached });
    expect(urls).toEqual([]);
    expect(f.calls.some((c) => c[1] === '--force')).toBe(true);
  });

  it('is unavailable off macOS', async () => {
    const r = await ensureHelper({ io: io(), platform: 'linux' });
    expect(r.status).toBe('unavailable');
  });
});

describe('parseSha256', () => {
  it('takes the first 64-hex token', () => {
    expect(parseSha256(`${SHA.toUpperCase()}  file\n`)).toBe(SHA);
    expect(parseSha256('not a hash')).toBeNull();
    expect(parseSha256('abc')).toBeNull();
  });
});

describe('helper path resolution', () => {
  const saved = process.env.HOME;
  const savedProfile = process.env.USERPROFILE; // os.homedir() reads USERPROFILE on Windows, HOME elsewhere
  const savedHelper = process.env.APPLE_MCP_HELPER;
  afterEach(() => {
    if (saved === undefined) delete process.env.HOME; else process.env.HOME = saved;
    if (savedProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedProfile;
    if (savedHelper === undefined) delete process.env.APPLE_MCP_HELPER; else process.env.APPLE_MCP_HELPER = savedHelper;
  });

  it('looks in ~/Library/Application Support/icloud-mcp-server/bin and finds a helper placed there', () => {
    process.env.HOME = dir;
    process.env.USERPROFILE = dir;
    delete process.env.APPLE_MCP_HELPER;
    const cacheDir = helperCacheDir();
    expect(cacheDir).toBe(join(dir, 'Library', 'Application Support', 'icloud-mcp-server', 'bin'));
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(cacheDir, 'apple-mcp-helper'), 'x');
    const all = helperCandidates();
    expect(all[all.length - 1]).toBe(join(cacheDir, 'apple-mcp-helper'));
    // Ignore the in-repo copies so that the answer can only come from the cache.
    expect(resolveHelperPath(all.filter((c) => c.startsWith(dir)))).toBe(join(cacheDir, 'apple-mcp-helper'));
  });

  it('$APPLE_MCP_HELPER comes first', () => {
    process.env.APPLE_MCP_HELPER = join(dir, 'custom');
    expect(helperCandidates()[0]).toBe(join(dir, 'custom'));
  });
});
