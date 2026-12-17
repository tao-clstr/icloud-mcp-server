import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSetup, type SetupIO } from '../src/setup.js';
import { getCredentials } from '../src/keychain.js';

const mac = process.platform === 'darwin';
const PW = 'abcd-efgh-ijkl-mnop';
const launch = { command: 'npx', args: ['-y', 'icloud-mcp-server', 'stdio'] };

function fakeIO(answers: { id?: string; pw?: string; rest?: string[] }) {
  const lines: string[] = [];
  const prompts: string[] = [];
  const rest = [...(answers.rest ?? [])];
  let first = true;
  const io: SetupIO = {
    prompt: async (q) => {
      prompts.push(q);
      if (first) { first = false; return answers.id ?? ''; }
      return rest.shift() ?? '';
    },
    promptHidden: async () => answers.pw ?? '',
    out: (s) => { lines.push(s); },
  };
  return { io, lines, prompts };
}

describe.skipIf(!mac)('runSetup --backend icloud on a Mac (test keychain)', () => {
  let dir = '';
  let path = '';
  beforeAll(() => {
    delete process.env.ICLOUD_APPLE_ID;
    delete process.env.ICLOUD_APP_PASSWORD;
    dir = mkdtempSync(join(tmpdir(), 'icloud-mcp-setup-'));
    path = join(dir, 'test.keychain-db');
    execFileSync('/usr/bin/security', ['create-keychain', '-p', 'testpw', path]);
    execFileSync('/usr/bin/security', ['unlock-keychain', '-p', 'testpw', path]);
  });
  afterAll(() => {
    try { execFileSync('/usr/bin/security', ['delete-keychain', path]); } catch { /* ignore */ }
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('stores credentials after a successful verification and prints the snippets', async () => {
    const { io, lines } = fakeIO({ id: 'me@example.com', pw: 'ABCD EFGH IJKL MNOP' });
    let verified: unknown;
    const r = await runSetup({ io, keychain: path, launch, platform: 'macos', backend: 'icloud', verify: async (c) => { verified = c; } });
    expect(verified).toEqual({ appleId: 'me@example.com', appPassword: PW });
    expect(await getCredentials({ keychain: path })).toEqual({ appleId: 'me@example.com', appPassword: PW });
    expect(r.pairingCode).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    const out = lines.join('\n');
    expect(out).toContain('Keychain');
    expect(out).toContain(r.pairingCode);
    expect(out).toContain('claude_desktop_config.json');
    expect(out).toContain('claude mcp add icloud -- npx -y icloud-mcp-server stdio');
    expect(out).toContain('.cursor/mcp.json');
    expect(out).not.toContain(PW);
    expect(out).not.toContain('ABCD EFGH');
  });

  it('offers the Cloudflare deployment (default no) and reuses the credentials when accepted', async () => {
    const asked = fakeIO({ id: 'cf@example.com', pw: PW, rest: ['y'] });
    const got: unknown[] = [];
    await runSetup({ io: asked.io, keychain: path, launch, platform: 'macos', backend: 'icloud', verify: async () => undefined, deploy: async (c) => { got.push(c); } });
    expect(got).toEqual([{ appleId: 'cf@example.com', appPassword: PW }]);
    expect(asked.lines.join('\n')).toContain("On your Mac (default): direct access to every account in Apple's apps");
    const declined = fakeIO({ id: 'cf2@example.com', pw: PW, rest: [''] });
    let called = false;
    await runSetup({ io: declined.io, keychain: path, launch, platform: 'macos', backend: 'icloud', verify: async () => undefined, deploy: async () => { called = true; } });
    expect(called).toBe(false);
  });

  it('stores nothing when verification fails', async () => {
    const { io } = fakeIO({ id: 'bad@example.com', pw: 'qqqq-wwww-eeee-rrrr' });
    await expect(
      runSetup({ io, keychain: path, launch, platform: 'macos', backend: 'icloud', verify: async () => { throw new Error('Login refused'); } }),
    ).rejects.toThrow(/Nothing was stored/);
    const c = await getCredentials({ keychain: path });
    expect(c?.appleId).not.toBe('bad@example.com');
  });

  it('rejects a malformed password without verifying or storing', async () => {
    const { io } = fakeIO({ id: 'bad2@example.com', pw: 'my-normal-password-1' });
    let called = false;
    await expect(
      runSetup({ io, keychain: path, launch, platform: 'macos', backend: 'icloud', verify: async () => { called = true; } }),
    ).rejects.toThrow(/xxxx-xxxx-xxxx-xxxx/);
    expect(called).toBe(false);
    expect((await getCredentials({ keychain: path }))?.appleId).not.toBe('bad2@example.com');
  });
});

describe.each(['windows', 'linux'] as const)('runSetup on %s (no Keychain)', (platform) => {
  // If the Keychain were touched, this unusable path would make the call fail.
  const keychain = '/nonexistent/never-used.keychain-db';
  const common = { keychain, launch, platform, verify: async () => undefined };

  it('stores nothing, recommends the Worker, deploys by default with the same credentials', async () => {
    const { io, lines, prompts } = fakeIO({ id: 'me@example.com', pw: 'ABCD EFGH IJKL MNOP', rest: ['', ''] });
    const got: unknown[] = [];
    const r = await runSetup({ io, ...common, deploy: async (c) => { got.push(c); } });
    expect(got).toEqual([{ appleId: 'me@example.com', appPassword: PW }]);
    expect(r.pairingCode).toBeUndefined();
    const out = lines.join('\n');
    expect(out).toContain('Nothing is stored on this computer');
    expect(out).toContain('(Recommended)');
    expect(out).not.toMatch(/Keychain/i);
    expect(out).not.toContain(PW);
    expect(prompts[1]).toBe('[Y/n] ');
    expect(prompts[2]).toContain('[y/N]');
    expect(out).not.toContain('ICLOUD_APP_PASSWORD'); // deployed: local stdio not requested by default
  });

  it('declining Cloudflare leads to the local stdio snippets with environment variable names only', async () => {
    const { io, lines } = fakeIO({ id: 'me@example.com', pw: PW, rest: ['n', ''] });
    let called = false;
    await runSetup({ io, ...common, deploy: async () => { called = true; } });
    expect(called).toBe(false);
    const out = lines.join('\n');
    expect(out).toContain('ICLOUD_APPLE_ID');
    expect(out).toContain('ICLOUD_APP_PASSWORD');
    expect(out).toContain('claude mcp add icloud --env ICLOUD_APPLE_ID=');
    expect(out).toContain('"env"');
    expect(out).not.toContain(PW);
    if (platform === 'windows') expect(out).toContain('%APPDATA%');
  });

  it('--no-cloudflare skips the offer', async () => {
    const { io, lines } = fakeIO({ id: 'me@example.com', pw: PW, rest: ['y'] });
    let called = false;
    await runSetup({ io, ...common, noCloudflare: true, deploy: async () => { called = true; } });
    expect(called).toBe(false);
    expect(lines.join('\n')).not.toContain('Everywhere, no computer left on');
  });

  it('a failed deployment does not abort setup', async () => {
    const { io, lines } = fakeIO({ id: 'me@example.com', pw: PW, rest: ['y', 'n'] });
    await runSetup({ io, ...common, deploy: async () => { throw new Error('wrangler deploy failed (exit code 1).'); } });
    expect(lines.join('\n')).toContain('Cloudflare deployment failed: wrangler deploy failed');
    expect(lines.join('\n')).toContain('icloud-mcp-server deploy cloudflare');
  });

  it('rejects a malformed password before anything else', async () => {
    const { io } = fakeIO({ id: 'me@example.com', pw: 'normal-password' });
    await expect(runSetup({ io, ...common })).rejects.toThrow(/xxxx-xxxx-xxxx-xxxx/);
  });
});

/** Answers in order, for the native flow: four grants, the toolsets, then the Cloudflare offer, then Apple ID. */
function queueIO(answers: string[], hidden = PW) {
  const lines: string[] = [];
  const prompts: string[] = [];
  const q = [...answers];
  const io: SetupIO = {
    prompt: async (p) => { prompts.push(p); return q.shift() ?? ''; },
    promptHidden: async (p) => { prompts.push(p); return hidden; },
    out: (s) => { lines.push(s); },
  };
  return { io, lines, prompts };
}

describe('runSetup native (default on a Mac)', () => {
  // The Keychain must never be touched here: this path would make any access fail.
  const keychain = '/nonexistent/never-used.keychain-db';
  const status = async () => [
    { app: 'calendar' as const, available: true, permission: 'granted' as const, detail: 'ok' },
    { app: 'mail' as const, available: false, permission: 'denied' as const, detail: 'no Full Disk Access', fix: 'Full Disk Access' },
  ];
  const helperOk = async () => ({ status: 'present' as const, path: '/h/apple-mcp-helper' });
  const base = { keychain, launch, platform: 'macos' as const, ensureHelper: helperOk, nativeStatus: status };

  it('asks no Apple ID first, grants one app at a time, prints status and stdio configs without env', async () => {
    const { io, lines, prompts } = queueIO(['y', 'n', 'y', 'n', 'n']); // calendar y, reminders n, contacts y, photos n, Cloudflare n
    const granted: string[] = [];
    const r = await runSetup({ io, ...base, grant: async (app) => { granted.push(app); return { app, granted: true, status: 'granted', dryRun: false }; },
      verify: async () => { throw new Error('must not verify'); } });
    expect(granted).toEqual(['calendar', 'contacts']);
    expect(prompts[0]).toBe('Grant Calendar now? (y/n) ');
    expect(prompts.some((p) => /Apple ID/.test(p))).toBe(false);
    expect(r.native).toBe(true);
    const out = lines.join('\n');
    expect(out).toContain("On your Mac (default): direct access to every account in Apple's apps");
    expect(out).not.toContain('Do it now?');
    expect(out).toContain('macOS will ask whether to allow access to your Calendars');
    expect(out).toContain('Full Disk Access');
    expect(out).toContain('Automation');
    expect(out).toContain('quit and reopen');
    expect(out).toContain('calendar: ready');
    expect(out).toContain('mail: needs attention');
    expect(out).toContain('Missing or unverified: mail');
    expect(out).toContain('icloud-mcp-server grant reminders');
    expect(out).toContain('icloud-mcp-server grant photos');
    expect(out).not.toContain('icloud-mcp-server grant calendar');
    expect(out).toContain('claude mcp add icloud -- npx -y icloud-mcp-server stdio --backend apple-native');
    expect(out).not.toContain('"env"');
    expect(out).not.toContain('ICLOUD_APP_PASSWORD');
    expect(out).not.toContain('Pairing code');
  });

  it('a denied grant is reported with where to fix it', async () => {
    const { io, lines } = queueIO(['y', 'n', 'n', 'n', 'n']);
    await runSetup({ io, ...base, grant: async (app) => ({ app, granted: false, status: 'denied', dryRun: false, fix: 'System Settings > Privacy & Security > Calendars' }) });
    const out = lines.join('\n');
    expect(out).toContain('Calendar: not granted (denied)');
    expect(out).toContain('System Settings > Privacy & Security > Calendars');
    expect(out).toContain('icloud-mcp-server grant calendar');
  });

  it('Cloudflare is offered last; on yes it asks the Apple ID and password, verifies, then deploys', async () => {
    const { io, prompts } = queueIO(['n', 'n', 'n', 'n', '', 'y', 'me@example.com']);
    let verified: unknown;
    const got: unknown[] = [];
    const r = await runSetup({ io, ...base, grant: async () => { throw new Error('no grant expected'); },
      verify: async (c) => { verified = c; }, deploy: async (c) => { got.push(c); } });
    expect(prompts.indexOf('Deploy to Cloudflare now? [y/N] ')).toBeGreaterThan(prompts.indexOf('Grant Photos now? (y/n) '));
    expect(prompts.slice(-2)).toEqual(['Apple ID (email): ', 'App-specific password (xxxx-xxxx-xxxx-xxxx, input hidden): ']);
    expect(verified).toEqual({ appleId: 'me@example.com', appPassword: PW });
    expect(got).toEqual([{ appleId: 'me@example.com', appPassword: PW }]);
    expect(r.appleId).toBe('me@example.com');
  });

  it('a rejected password does not abort setup and nothing is deployed', async () => {
    const { io, lines } = queueIO(['n', 'n', 'n', 'n', '', 'y', 'me@example.com']);
    let called = false;
    await runSetup({ io, ...base, verify: async () => { throw new Error('Login refused'); }, deploy: async () => { called = true; } });
    expect(called).toBe(false);
    expect(lines.join('\n')).toContain('Apple rejected these credentials');
    expect(lines.join('\n')).toContain('icloud-mcp-server deploy cloudflare');
  });

  it('--no-cloudflare never asks', async () => {
    const { io, prompts } = queueIO(['n', 'n', 'n', 'n', '', 'y']);
    await runSetup({ io, ...base, noCloudflare: true });
    expect(prompts.some((p) => /Cloudflare/.test(p))).toBe(false);
  });

  it('--yes asks nothing, requests no permission, deploys nothing and lists the manual commands', async () => {
    const { io, lines, prompts } = queueIO([]);
    let helperCalls = 0;
    await runSetup({ io, ...base, yes: true, ensureHelper: async () => { helperCalls++; return helperOk(); },
      grant: async () => { throw new Error('no grant in --yes'); }, deploy: async () => { throw new Error('no deploy in --yes'); } });
    expect(prompts).toEqual([]);
    expect(helperCalls).toBe(1);
    const out = lines.join('\n');
    for (const a of ['calendar', 'reminders', 'contacts', 'photos']) expect(out).toContain(`icloud-mcp-server grant ${a}`);
    expect(out).toContain('icloud-mcp-server grant all');
  });

  it('without a helper the four grants are skipped and listed, not requested', async () => {
    const { io, lines, prompts } = queueIO(['n']);
    await runSetup({ io, ...base, ensureHelper: async () => ({ status: 'unavailable', reason: 'offline' }),
      grant: async () => { throw new Error('no grant without helper'); } });
    expect(prompts.some((p) => /^Grant /.test(p))).toBe(false);
    expect(lines.join('\n')).toContain('they need the helper');
    expect(lines.join('\n')).toContain('icloud-mcp-server grant photos');
  });

  it('a failing status check does not abort setup', async () => {
    const { io, lines } = queueIO(['n', 'n', 'n', 'n', 'n']);
    await runSetup({ io, ...base, nativeStatus: async () => { throw new Error('boom'); } });
    expect(lines.join('\n')).toContain('status unavailable: boom');
  });

  it('--yes lists every app with its authorisation, the optional switches and what macOS shows, and calls no grant', async () => {
    const { io, lines, prompts } = queueIO([]);
    const real = async () => [
      { app: 'photos' as const, available: true, permission: 'granted' as const, detail: 'ok' },
      { app: 'safari' as const, available: false, permission: 'denied' as const, detail: 'no Full Disk Access', fix: 'Full Disk Access' },
    ];
    await runSetup({ io, ...base, nativeStatus: real, yes: true, grant: async () => { throw new Error('no grant in --yes'); }, deploy: async () => { throw new Error('no deploy'); } });
    expect(prompts).toEqual([]);
    const out = lines.join('\n');
    expect(out).toContain('What Claude can reach on this Mac (16 apps)');
    for (const t of ['Mail', 'Calendar', 'Contacts', 'Reminders', 'Notes', 'Messages', 'Photos', 'Music', 'Files / iCloud Drive', 'Safari', 'Voice Memos', 'Shortcuts', 'Books', 'Podcasts', 'Pages / Numbers / Keynote', 'Maps']) expect(out).toContain(`  ${t}`);
    expect(out).toMatch(/Photos\s+read \+ write\s+ready/);
    expect(out).toMatch(/Safari\s+read\s+needs attention/);
    expect(out).toMatch(/Calendar\s+read \+ write\s+unknown/); // not in the passive status list: not guessed
    for (const f of ['--allow-send', '--allow-shortcut-run[=Name1,Name2]', '--allow-photos-delete', '--allow-files-write', '--allow-iwork-export']) expect(out).toContain(f);
    for (const k of ['allowSend', 'allowShortcutRun', 'allowPhotosDelete', 'allowFilesWrite', 'allowIworkExport']) expect(out).toContain(k);
    expect(out).toContain('Recently Deleted');
    expect(out).toContain('What macOS will show:');
    expect(out).toContain('Only calendar, reminders, contacts and photos have a prompt');
    expect(out).toContain('Full Disk Access (Mail, Notes, Messages, Safari, Voice Memos, Books, Podcasts, Maps, Files/iCloud Drive');
    expect(out).toContain('Automation (Notes, Mail, Music writes; Messages send; iWork export)');
  });

  describe('toolsets', () => {
    let home: string;
    beforeAll(() => { home = mkdtempSync(join(tmpdir(), 'icmcp-setup-ts-')); });
    afterAll(() => { rmSync(home, { recursive: true, force: true }); });
    const savedKey = async (env: NodeJS.ProcessEnv) => (await import('../src/appConfig.js')).loadAppConfig(env).toolsets;

    it('--yes: core only, no question, nothing saved', async () => {
      const env = { ICLOUD_MCP_HOME: join(home, 'yes') };
      const { io, lines, prompts } = queueIO([]);
      await runSetup({ io, ...base, env, yes: true });
      expect(prompts).toEqual([]);
      expect(lines.join('\n')).toContain('core only, no toolset saved');
      expect(await savedKey(env)).toBeUndefined();
      expect(lines.join('\n')).not.toContain('--toolsets photos');
    });

    it('lists numbered toolsets and Enter keeps the core only (no key written)', async () => {
      const env = { ICLOUD_MCP_HOME: join(home, 'enter') };
      const { io, lines, prompts } = queueIO(['n', 'n', 'n', 'n', '', 'n']);
      await runSetup({ io, ...base, env });
      const out = lines.join('\n');
      expect(out).toMatch(/\n\s+1\. status \(16 tools\)/);
      expect(out).toContain('photos-advanced (14 tools)');
      expect(out).toContain('toolsets_enable');
      expect(prompts.filter((p) => /Toolsets to load/.test(p))).toHaveLength(1);
      expect(await savedKey(env)).toBeUndefined();
      expect(out).toContain('claude mcp add icloud -- npx -y icloud-mcp-server stdio --backend apple-native\n');
    });

    it('numbers and names are accepted; the key is saved and the client snippets carry --toolsets', async () => {
      const env = { ICLOUD_MCP_HOME: join(home, 'pick') };
      const { io, lines } = queueIO(['n', 'n', 'n', 'n', '7, files', 'n']);
      await runSetup({ io, ...base, env });
      expect(await savedKey(env)).toEqual(['photos-advanced', 'files']);
      const out = lines.join('\n');
      expect(out).toContain('Saved: toolsets = photos-advanced, files');
      expect(out).toContain('claude mcp add icloud -- npx -y icloud-mcp-server stdio --backend apple-native --toolsets photos-advanced,files');
      expect(out).toContain('"--toolsets"');
    });

    it('a wrong answer is explained and asked again', async () => {
      const env = { ICLOUD_MCP_HOME: join(home, 'again') };
      const { io, lines, prompts } = queueIO(['n', 'n', 'n', 'n', '99', 'nope', 'all', 'n']);
      await runSetup({ io, ...base, env });
      expect(lines.join('\n')).toContain('"99" is not a toolset number or name');
      expect(prompts.filter((p) => /Toolsets to load/.test(p))).toHaveLength(3);
      expect(await savedKey(env)).toEqual(['all']);
    });
  });

  it('the native backend is refused off macOS', async () => {
    await expect(runSetup({ io: queueIO([]).io, platform: 'linux', backend: 'apple-native' })).rejects.toThrow(/needs macOS/);
  });
});
