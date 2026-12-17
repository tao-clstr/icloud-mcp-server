import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installService, serviceState, servicePlist, uninstallService, xmlEscape, type Exec } from '../src/service.js';

let home: string;
let calls: string[][];
const exec: Exec = async (file, args) => { calls.push([file, ...args]); return { stdout: '', stderr: '' }; };
const base = { label: 'com.icloud-mcp-server', nodePath: '/usr/local/bin/node', scriptPath: '/usr/local/lib/node_modules/icloud-mcp-server/dist/index.js', args: ['serve'], logDir: '/Users/x/Library/Logs/icloud-mcp-server', path: '/opt/homebrew/bin:/usr/bin' };

beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'icmcp-svc-')); calls = []; });
afterEach(() => rmSync(home, { recursive: true, force: true }));

const opts = (extra = {}) => ({ home, uid: 501, exec, out: () => undefined, platform: 'darwin' as const, nodePath: '/usr/local/bin/node', scriptPath: '/usr/local/lib/node_modules/icloud-mcp-server/dist/index.js', ...extra });

describe('servicePlist', () => {
  it('contains the required keys', () => {
    const p = servicePlist({ ...base, home: '/Users/x' });
    for (const k of ['Label', 'ProgramArguments', 'RunAtLoad', 'KeepAlive', 'ThrottleInterval', 'StandardOutPath', 'StandardErrorPath', 'EnvironmentVariables', 'WorkingDirectory', 'PATH']) {
      expect(p).toContain(`<key>${k}</key>`);
    }
    expect(p).toContain('<string>/usr/local/bin/node</string>');
    expect(p).toContain('<string>serve</string>');
    expect(p).toContain('<integer>10</integer>');
    expect(p).toContain('serve.log</string>');
    expect(p).toContain('serve.err.log</string>');
    expect(p).toContain('<key>WorkingDirectory</key>\n  <string>/Users/x</string>');
  });
  it('escapes XML special characters', () => {
    const p = servicePlist({ ...base, scriptPath: '/Users/A & B/<x>/index.js' });
    expect(p).toContain('/Users/A &amp; B/&lt;x&gt;/index.js');
    expect(p).not.toContain('A & B');
    expect(xmlEscape(`"'`)).toBe('&quot;&apos;');
  });
  it.skipIf(process.platform !== 'darwin')('passes plutil -lint, even with & and spaces', () => {
    const f = join(home, 'test.plist');
    writeFileSync(f, servicePlist({ ...base, scriptPath: '/Users/A & B/my dir/index.js', args: ['serve', '--read-only'] }));
    expect(execFileSync('/usr/bin/plutil', ['-lint', f], { encoding: 'utf8' })).toContain('OK');
  });
});

describe('installService', () => {
  it('dry-run runs nothing and writes nothing', async () => {
    const out: string[] = [];
    const r = await installService(opts({ dryRun: true, out: (s: string) => out.push(s) }));
    expect(calls).toEqual([]);
    expect(existsSync(r.plistPath)).toBe(false);
    expect(existsSync(join(home, 'Library'))).toBe(false);
    expect(out.join('\n')).toContain('<key>Label</key>');
    expect(out.join('\n')).toContain('launchctl bootstrap gui/501');
  });
  it('calls bootout, bootstrap, enable in order', async () => {
    const r = await installService(opts());
    expect(calls).toEqual([
      ['launchctl', 'bootout', 'gui/501/com.icloud-mcp-server'],
      ['launchctl', 'bootstrap', 'gui/501', r.plistPath],
      ['launchctl', 'enable', 'gui/501/com.icloud-mcp-server'],
    ]);
    expect(readFileSync(r.plistPath, 'utf8')).toContain('<string>serve</string>');
    expect(existsSync(join(home, 'Library', 'Logs', 'icloud-mcp-server'))).toBe(true);
  });
  it('ignores a failing bootout', async () => {
    const failing: Exec = async (f, a) => { calls.push([f, ...a]); if (a[0] === 'bootout') throw new Error('not loaded'); return { stdout: '', stderr: '' }; };
    await installService(opts({ exec: failing }));
    expect(calls.map((c) => c[1])).toEqual(['bootout', 'bootstrap', 'enable']);
  });
  it('keeps --read-only in the arguments', async () => {
    const r = await installService(opts({ readOnly: true }));
    expect(r.plist).toContain('<string>--read-only</string>');
  });
  it('refuses an npx install', async () => {
    await expect(installService(opts({ scriptPath: '/Users/x/.npm/_npx/abc/node_modules/icloud-mcp-server/dist/index.js' })))
      .rejects.toThrow('Install globally first: npm i -g github:tao-clstr/icloud-mcp-server');
    expect(calls).toEqual([]);
  });
  it('refuses a relative script path', async () => {
    await expect(installService(opts({ scriptPath: 'dist/index.js' }))).rejects.toThrow(/absolute/);
  });
  it('refuses on non-macOS', async () => {
    await expect(installService(opts({ platform: 'linux' }))).rejects.toThrow(/macOS/);
  });
});

describe('uninstallService', () => {
  it('boots out and removes the plist, keeps logs', async () => {
    const r = await installService(opts());
    calls = [];
    await uninstallService(opts());
    expect(calls).toEqual([['launchctl', 'bootout', 'gui/501/com.icloud-mcp-server']]);
    expect(existsSync(r.plistPath)).toBe(false);
    expect(existsSync(join(home, 'Library', 'Logs', 'icloud-mcp-server'))).toBe(true);
  });
  it('dry-run does nothing', async () => {
    mkdirSync(join(home, 'Library', 'LaunchAgents'), { recursive: true });
    const f = join(home, 'Library', 'LaunchAgents', 'com.icloud-mcp-server.plist');
    writeFileSync(f, 'x');
    await uninstallService(opts({ dryRun: true }));
    expect(calls).toEqual([]);
    expect(existsSync(f)).toBe(true);
  });
});

describe('serviceState', () => {
  it('parses launchctl print', async () => {
    const e: Exec = async () => ({ stdout: 'x = {\n\tstate = running\n\tpid = 1234\n\tlast exit code = 0\n}', stderr: '' });
    expect(await serviceState(opts({ exec: e }))).toMatchObject({ loaded: true, running: true, pid: 1234, lastExitCode: 0 });
  });
  it('reports not loaded when launchctl fails', async () => {
    const e: Exec = async () => { throw new Error('Could not find service'); };
    expect(await serviceState(opts({ exec: e }))).toMatchObject({ loaded: false, running: false });
  });
});
