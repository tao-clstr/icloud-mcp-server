import { describe, it, expect, vi, beforeEach } from 'vitest';
import { makeFakeBackend } from './fakeBackend.js';

const fake = makeFakeBackend();
const m = vi.hoisted(() => ({
  getCredentials: vi.fn(), deleteAll: vi.fn(), getPairingCode: vi.fn(), rotatePairingCode: vi.fn(), getServerSecret: vi.fn(),
  runSetup: vi.fn(), buildMcpServer: vi.fn(), connect: vi.fn(), installService: vi.fn(), uninstallService: vi.fn(),
  startServer: vi.fn(), startTunnel: vi.fn(), deployCloudflare: vi.fn(), native: vi.fn(), nativeOpts: vi.fn(), builderOpts: vi.fn(),
}));
vi.mock('../src/keychain.js', () => ({ getCredentials: m.getCredentials, deleteAll: m.deleteAll, getPairingCode: m.getPairingCode, rotatePairingCode: m.rotatePairingCode, getServerSecret: m.getServerSecret }));
vi.mock('../src/setup.js', () => ({ runSetup: m.runSetup, defaultIO: () => ({ prompt: async () => '', promptHidden: async () => '', out: () => undefined }) }));
vi.mock('../src/deploy.js', () => ({ deployCloudflare: m.deployCloudflare }));
vi.mock('../src/backends.js', async () => {
  const { UserError } = await import('../src/types.js');
  const actual = await vi.importActual<typeof import('../src/backends.js')>('../src/backends.js');
  return {
    parseBackendKind: actual.parseBackendKind,
    defaultBackendKind: async (flag?: string, saved?: string) => (flag ? actual.parseBackendKind(flag) : saved ?? 'icloud'),
    resolveBackendFactory: async (k: string, native?: unknown) => {
      if (k === 'icloud') return () => fake;
      m.nativeOpts(native);
      if (m.native.getMockImplementation()) return m.native;
      throw new UserError('The native Apple backend needs macOS. Use --backend icloud.');
    },
    resolveServerBuilder: async (k: string, native?: unknown) => {
      const { buildMcpServer } = await import('../src/mcp.js');
      if (k === 'icloud') return buildMcpServer;
      m.builderOpts(native);
      return (b: unknown, o?: object) => buildMcpServer(b as never, o);
    },
  };
});
vi.mock('../src/clientConfig.js', () => ({ detectLaunchCommand: () => ({ command: 'icloud-mcp-server', args: ['stdio'] }) }));
vi.mock('../src/serve.js', () => ({ startServer: m.startServer }));
vi.mock('../src/tunnel.js', () => ({ startTunnel: m.startTunnel, tunnelStatus: vi.fn(async () => ({ kind: 'none', running: false, detail: '' })) }));
vi.mock('../src/backend.js', () => ({ createBackend: () => fake }));
vi.mock('../src/mcp.js', () => ({ buildMcpServer: (...a: unknown[]) => { m.buildMcpServer(...a); return { connect: m.connect }; } }));
vi.mock('../src/service.js', () => ({ installService: m.installService, uninstallService: m.uninstallService, serviceState: vi.fn(async () => ({ installed: false, loaded: false, running: false })) }));
vi.mock('@modelcontextprotocol/sdk/server/stdio.js', () => ({ StdioServerTransport: class {} }));

import { run, type CliEnv } from '../src/cli.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let out: string[]; let err: string[]; let env: CliEnv;
const mk = (tty: boolean, extra: NodeJS.ProcessEnv = {}): CliEnv => ({
  out: (s) => out.push(s), err: (s) => err.push(s), stdinIsTTY: tty,
  env: { ICLOUD_MCP_HOME: mkdtempSync(join(tmpdir(), 'icmcp-cli-')), ...extra },
});

beforeEach(() => {
  vi.clearAllMocks();
  out = []; err = []; fake.calls.length = 0; fake.failWith = undefined;
  env = mk(false);
  m.getCredentials.mockResolvedValue({ appleId: 'me@icloud.com', appPassword: 'abcd-efgh-ijkl-mnop' });
  m.getPairingCode.mockResolvedValue('PAIR-1');
  m.rotatePairingCode.mockResolvedValue('PAIR-2');
  m.getServerSecret.mockResolvedValue(Buffer.from('s'));
  m.startTunnel.mockResolvedValue({ publicUrl: 'https://box.example.ts.net', stop: vi.fn(async () => undefined) });
  m.startServer.mockResolvedValue({ port: 3000, close: vi.fn(async () => undefined) });
  m.runSetup.mockResolvedValue({ appleId: 'me@icloud.com', pairingCode: 'x' });
});

describe('default and help', () => {
  it('no argument without TTY starts stdio and writes nothing to stdout', async () => {
    expect(await run([], env)).toBe(0);
    expect(m.buildMcpServer).toHaveBeenCalledWith(fake, { readOnly: false });
    expect(m.connect).toHaveBeenCalled();
    expect(out).toEqual([]);
  });
  it('no argument on a TTY prints the help', async () => {
    env = mk(true);
    expect(await run([], env)).toBe(0);
    expect(out.join('\n')).toContain('Usage: icloud-mcp-server');
    expect(m.connect).not.toHaveBeenCalled();
  });
  it('help and --version', async () => {
    expect(await run(['help'], env)).toBe(0);
    expect(await run(['--version'], env)).toBe(0);
    expect(out[1]).toMatch(/^\d+\.\d+\.\d+/);
  });
});

describe('stdio', () => {
  it('without credentials: message on stderr and exit 1', async () => {
    m.getCredentials.mockResolvedValue(null);
    expect(await run(['stdio'], env)).toBe(1);
    expect(err.join('\n')).toContain('Run: icloud-mcp-server setup');
    expect(out).toEqual([]);
  });
  it('--read-only and the environment variable are forwarded', async () => {
    await run(['stdio', '--read-only'], env);
    expect(m.buildMcpServer).toHaveBeenLastCalledWith(fake, { readOnly: true });
    await run(['stdio'], mk(false, { ICLOUD_MCP_READ_ONLY: '1' }));
    expect(m.buildMcpServer).toHaveBeenLastCalledWith(fake, { readOnly: true });
  });
});

describe('routing', () => {
  it('setup forwards the Apple ID and --read-only', async () => {
    await run(['setup', '--apple-id', 'a@b.c', '--read-only'], env);
    expect(m.runSetup).toHaveBeenCalledWith({ appleId: 'a@b.c', launch: { command: 'icloud-mcp-server', args: ['stdio', '--read-only'] }, readOnly: true, env: env.env });
  });
  it('setup --no-cloudflare is forwarded', async () => {
    await run(['setup', '--no-cloudflare'], env);
    expect(m.runSetup).toHaveBeenCalledWith({ noCloudflare: true, env: env.env });
  });
  it('setup --yes and --backend are forwarded', async () => {
    await run(['setup', '--yes', '--backend', 'icloud'], env);
    expect(m.runSetup).toHaveBeenCalledWith({ yes: true, backend: 'icloud', env: env.env });
    expect(await run(['setup', '--backend', 'nope'], env)).toBe(1);
  });
  it('deploy cloudflare forwards its options', async () => {
    expect(await run(['deploy', 'cloudflare', '--read-only', '--name', 'my-mcp', '--rotate-code', '--yes', '--dry-run'], env)).toBe(0);
    expect(m.deployCloudflare.mock.calls[0]![0]).toEqual({ readOnly: true, name: 'my-mcp', rotateCode: true, yes: true, dryRun: true });
    await run(['deploy', 'cloudflare'], env);
    expect(m.deployCloudflare.mock.calls[1]![0]).toEqual({ readOnly: false, rotateCode: false, yes: false, dryRun: false });
  });
  it('deploy needs a known target', async () => {
    expect(await run(['deploy'], env)).toBe(1);
    expect(await run(['deploy', 'heroku'], env)).toBe(1);
    expect(err.join('\n')).toContain('deploy cloudflare');
    expect(m.deployCloudflare).not.toHaveBeenCalled();
  });
  it('logout needs --yes without a TTY', async () => {
    expect(await run(['logout'], env)).toBe(1);
    expect(m.deleteAll).not.toHaveBeenCalled();
    expect(await run(['logout', '--yes'], env)).toBe(0);
    expect(m.deleteAll).toHaveBeenCalled();
  });
  it('pairing-code shows and rotates', async () => {
    await run(['pairing-code'], env);
    await run(['pairing-code', '--rotate'], env);
    expect(out).toEqual(['PAIR-1', 'PAIR-2']);
  });
  it('install-service and uninstall-service forward --dry-run', async () => {
    await run(['install-service', '--dry-run'], env);
    expect(m.installService.mock.calls[0]![0]).toMatchObject({ dryRun: true, readOnly: false });
    await run(['uninstall-service', '--dry-run'], env);
    expect(m.uninstallService.mock.calls[0]![0]).toMatchObject({ dryRun: true });
  });
  it('direct commands print a table or JSON', async () => {
    expect(await run(['mail', 'folders'], env)).toBe(0);
    expect(out[0]).toContain('FOLDER');
    out.length = 0;
    expect(await run(['contacts', 'search', 'marie', '--json'], env)).toBe(0);
    expect(JSON.parse(out[0]!)[0].fullName).toBe('Marie Dupont');
    out.length = 0;
    expect(await run(['mail', 'read', 'INBOX', '42'], env)).toBe(0);
    expect(out[0]).toContain('Facture');
    expect(await run(['reminders', 'list', '--all'], env)).toBe(0);
    expect(await run(['calendar', 'events'], env)).toBe(0);
  });
  it('mail send without --yes is refused, nothing sent', async () => {
    expect(await run(['mail', 'send', '--to', 'a@b.c', '--subject', 'S', '--body', 'B'], env)).toBe(1);
    expect(err.join('\n')).toContain('Nothing was sent');
    expect(fake.calls).not.toContain('mail.send');
  });
  it('mail send --yes sends', async () => {
    expect(await run(['mail', 'send', '--to', 'a@b.c', '--subject', 'S', '--body', 'B', '--yes'], env)).toBe(0);
    expect(fake.calls).toContain('mail.send');
  });
  it('mail send is refused in read-only mode', async () => {
    expect(await run(['mail', 'send', '--to', 'a@b.c', '--subject', 'S', '--body', 'B', '--yes'], mk(false, { ICLOUD_MCP_READ_ONLY: '1' }))).toBe(1);
    expect(fake.calls).not.toContain('mail.send');
  });
});

describe('errors', () => {
  it('unknown command and unknown option exit 1 on stderr', async () => {
    expect(await run(['nope'], env)).toBe(1);
    expect(err[0]).toContain('Unknown command');
    expect(await run(['mail', 'folders', '--bogus'], env)).toBe(1);
    expect(out).toEqual([]);
  });
  it('direct commands without credentials say to run setup', async () => {
    m.getCredentials.mockResolvedValue(null);
    expect(await run(['mail', 'folders'], env)).toBe(1);
    expect(err[0]).toContain('Run: icloud-mcp-server setup');
  });
  it('UserError from the backend is printed cleanly', async () => {
    const { UserError } = await import('../src/types.js');
    fake.failWith = new UserError('Mailbox unavailable');
    expect(await run(['mail', 'folders'], env)).toBe(1);
    expect(err).toEqual(['Mailbox unavailable']);
  });
});

describe('serve', () => {
  it('without credentials: error', async () => {
    m.getCredentials.mockResolvedValue(null);
    expect(await run(['serve'], env)).toBe(1);
    expect(err[0]).toContain('Run: icloud-mcp-server setup');
    expect(m.startTunnel).not.toHaveBeenCalled();
  });
  it('starts tunnel then server and prints the connector URL', async () => {
    const before = process.listenerCount('SIGTERM');
    expect(await run(['serve', '--port', '4001', '--tunnel', 'none', '--read-only'], env)).toBe(0);
    expect(m.startTunnel.mock.calls[0]![0]).toMatchObject({ kind: 'none', port: 4001 });
    expect(m.startServer.mock.calls[0]![0]).toMatchObject({ port: 4001, publicUrl: 'https://box.example.ts.net', pairingCode: 'PAIR-1', readOnly: true });
    expect(out[0]).toBe('Connector URL: https://box.example.ts.net/mcp');
    expect(out.join('\n')).not.toContain('PAIR-1');
    process.removeAllListeners('SIGTERM'); process.removeAllListeners('SIGINT');
    expect(before).toBeGreaterThanOrEqual(0);
  });
  it('rejects an invalid tunnel or port', async () => {
    expect(await run(['serve', '--tunnel', 'ngrok'], env)).toBe(1);
    expect(await run(['serve', '--port', '99999'], env)).toBe(1);
  });
  it('Cloudflare options need both values', async () => {
    expect(await run(['serve', '--hostname', 'a.example.com'], env)).toBe(1);
    expect(err.at(-1)).toContain('both');
  });
});

describe('--backend', () => {
  it('apple-native is refused cleanly when the native module cannot load (stdio, serve, direct)', async () => {
    for (const argv of [['stdio', '--backend', 'apple-native'], ['serve', '--backend', 'apple-native', '--tunnel', 'none'], ['mail', 'folders', '--backend=apple-native']]) {
      err.length = 0;
      expect(await run(argv, env)).toBe(1);
      expect(err).toEqual(['The native Apple backend needs macOS. Use --backend icloud.']);
    }
    expect(m.startTunnel).not.toHaveBeenCalled();
    expect(m.getCredentials).not.toHaveBeenCalled();
  });
  it('an unknown value is refused', async () => {
    expect(await run(['mail', 'folders', '--backend', 'x'], env)).toBe(1);
    expect(err[0]).toContain('--backend must be icloud or apple-native');
    expect(await run(['stdio', '--backend', 'x'], env)).toBe(1);
  });
  it('icloud works with the flag; a native backend needs no credentials', async () => {
    expect(await run(['mail', 'folders', '--backend', 'icloud'], env)).toBe(0);
    m.getCredentials.mockReset();
    m.getCredentials.mockResolvedValue(null);
    const nativeBackend = makeFakeBackend();
    m.native.mockReturnValue(nativeBackend);
    expect(await run(['mail', 'folders', '--backend', 'apple-native'], env)).toBe(0);
    expect(m.native).toHaveBeenCalledWith({ appleId: '', appPassword: '' });
    expect(nativeBackend.calls).toContain('mail.listFolders');
    expect(m.getCredentials).not.toHaveBeenCalled();
  });
  it('stdio on the native backend: no Keychain, sending refused by default, --allow-send and the config key enable it', async () => {
    const nativeBackend = makeFakeBackend();
    m.native.mockReturnValue(nativeBackend);
    expect(await run(['stdio', '--backend', 'apple-native'], env)).toBe(0);
    expect(m.nativeOpts).toHaveBeenLastCalledWith({ readOnly: false, allowSend: false });
    expect(m.builderOpts).toHaveBeenLastCalledWith({ readOnly: false, allowSend: false });
    expect(m.buildMcpServer).toHaveBeenLastCalledWith(nativeBackend, { readOnly: false });
    expect(m.getCredentials).not.toHaveBeenCalled();
    await run(['stdio', '--backend', 'apple-native', '--allow-send', '--read-only'], env);
    expect(m.nativeOpts).toHaveBeenLastCalledWith({ readOnly: true, allowSend: true });
    const { saveAppConfig, defaultAppConfig } = await import('../src/appConfig.js');
    saveAppConfig({ ...defaultAppConfig(), backend: 'apple-native', allowSend: true }, env.env);
    await run(['stdio'], env);
    expect(m.nativeOpts).toHaveBeenLastCalledWith({ readOnly: false, allowSend: true });
    expect(m.getCredentials).not.toHaveBeenCalled();
  });
  it('direct commands accept --allow-send on the native backend', async () => {
    m.native.mockReturnValue(makeFakeBackend());
    await run(['mail', 'folders', '--backend', 'apple-native', '--allow-send'], env);
    expect(m.nativeOpts).toHaveBeenLastCalledWith({ readOnly: false, allowSend: true });
  });
  it('serve on the native backend: no Keychain for credentials, same server builder, --allow-send is not saved', async () => {
    m.native.mockReturnValue(makeFakeBackend());
    expect(await run(['serve', '--backend', 'apple-native', '--tunnel', 'none', '--allow-send'], env)).toBe(0);
    process.removeAllListeners('SIGTERM'); process.removeAllListeners('SIGINT');
    expect(m.nativeOpts).toHaveBeenLastCalledWith({ readOnly: false, allowSend: true });
    const started = m.startServer.mock.calls[0]![0] as { credentials: () => Promise<unknown>; buildServer: unknown };
    expect(typeof started.buildServer).toBe('function');
    expect(await started.credentials()).toEqual({ appleId: '', appPassword: '' });
    expect(m.getCredentials).not.toHaveBeenCalled();
    const saved = JSON.parse(await (await import('node:fs/promises')).readFile(join(env.env.ICLOUD_MCP_HOME!, 'config.json'), 'utf8'));
    expect(saved.backend).toBe('apple-native');
    expect(saved.allowSend).toBeUndefined();
  });
  it('serve --backend is saved in the config', async () => {
    await run(['serve', '--backend', 'icloud', '--tunnel', 'none'], env);
    expect(JSON.parse(await (await import('node:fs/promises')).readFile(join(env.env.ICLOUD_MCP_HOME!, 'config.json'), 'utf8')).backend).toBe('icloud');
    process.removeAllListeners('SIGTERM'); process.removeAllListeners('SIGINT');
  });
});

describe('grant', () => {
  const ok = (app: string) => ({ app, granted: true, status: 'granted', dryRun: false });
  it('grants one app through the injected function and says a prompt will appear', async () => {
    const calls: string[] = [];
    expect(await run(['grant', 'calendar'], env, { platform: 'darwin', grant: async (a) => { calls.push(a); return ok(a) as never; } })).toBe(0);
    expect(calls).toEqual(['calendar']);
    expect(out.join('\n')).toContain('A prompt will appear on your screen');
    expect(out.join('\n')).toContain('calendar: granted');
  });
  it('all grants the four apps in turn and returns 1 when one is refused', async () => {
    const calls: string[] = [];
    const code = await run(['grant', 'all'], env, { platform: 'darwin', grant: async (a) => {
      calls.push(a);
      return (a === 'photos' ? { app: a, granted: false, status: 'denied', dryRun: false, fix: 'System Settings > Privacy & Security > Photos' } : ok(a)) as never;
    } });
    expect(calls).toEqual(['reminders', 'calendar', 'contacts', 'photos']);
    expect(code).toBe(1);
    expect(out.join('\n')).toContain('photos: not granted (denied). Enable it in System Settings > Privacy & Security > Photos.');
  });
  it('rejects an unknown app and a missing one without granting', async () => {
    const grant = vi.fn();
    expect(await run(['grant', 'mail'], env, { platform: 'darwin', grant })).toBe(1);
    expect(await run(['grant'], env, { platform: 'darwin', grant })).toBe(1);
    expect(err.join('\n')).toContain('Usage: icloud-mcp-server grant <reminders|calendar|contacts|photos|all>');
    expect(grant).not.toHaveBeenCalled();
  });
  it('refuses off macOS', async () => {
    const grant = vi.fn();
    expect(await run(['grant', 'calendar'], env, { platform: 'linux', grant })).toBe(1);
    expect(err.join('\n')).toContain('needs macOS');
    expect(grant).not.toHaveBeenCalled();
  });
});

describe('status', () => {
  it('mentions the last Cloudflare deployment', async () => {
    const { saveAppConfig, defaultAppConfig } = await import('../src/appConfig.js');
    const cfg = defaultAppConfig();
    cfg.cloudflare = { name: 'icloud-mcp', url: 'https://icloud-mcp.me.workers.dev' };
    saveAppConfig(cfg, env.env);
    expect(await run(['status'], env)).toBe(0);
    expect(out.join('\n')).toContain('Cloudflare Worker: icloud-mcp (https://icloud-mcp.me.workers.dev, connector https://icloud-mcp.me.workers.dev/mcp)');
  });
  it('with the native backend, status does not read the Keychain', async () => {
    const { saveAppConfig, defaultAppConfig } = await import('../src/appConfig.js');
    saveAppConfig({ ...defaultAppConfig(), backend: 'apple-native' }, env.env);
    expect(await run(['status'], env, { nativeStatus: async () => [
      { app: 'calendar', available: true, permission: 'granted', detail: 'ok' },
      { app: 'notes', available: false, permission: 'denied', detail: 'no Full Disk Access', fix: 'Full Disk Access' },
    ] })).toBe(0);
    expect(out.join('\n')).toContain('Permissions per app');
    expect(out.join('\n')).toContain('calendar: ready');
    expect(out.join('\n')).toContain('notes: needs attention');
    expect(out.join('\n')).toContain('Backend: apple-native');
    expect(out.join('\n')).toContain('Credentials: not needed');
    expect(out.join('\n')).toContain('Sending (mail_send, messages_send): refused');
    expect(m.getCredentials).not.toHaveBeenCalled();
  });
  it('shows no Cloudflare line without a deployment', async () => {
    await run(['status'], env);
    expect(out.join('\n')).not.toContain('Cloudflare Worker');
  });
});

describe('native switches (--apps, --disable-apps, --allow-*)', () => {
  const NATIVE = ['stdio', '--backend', 'apple-native'];
  const last = () => m.nativeOpts.mock.lastCall?.[0];
  beforeEach(() => { m.native.mockReturnValue(makeFakeBackend()); });

  it('help lists every switch, the valid app names and ICLOUD_MCP_APPS', async () => {
    await run(['help'], env);
    const h = out.join('\n');
    for (const f of ['--apps a,b,c', '--disable-apps a,b', '--allow-shortcut-run[=Name1,Name2]', '--allow-photos-delete', '--allow-files-write', '--allow-iwork-export', 'ICLOUD_MCP_APPS']) expect(h).toContain(f);
    expect(h).toContain('messages, notes, reminders, calendar, contacts, photos, music, mail, files, safari, voicememos, shortcuts, books, podcasts, iwork, maps');
  });
  it('a default launch turns nothing on', async () => {
    await run(NATIVE, env);
    expect(last()).toEqual({ readOnly: false, allowSend: false });
  });
  it('every flag is passed for this launch, in both --x v and --x=v forms', async () => {
    await run([...NATIVE, '--apps', 'photos,safari', '--disable-apps=safari', '--allow-files-write', '--allow-photos-delete', '--allow-iwork-export', '--allow-shortcut-run'], env);
    expect(last()).toEqual({ readOnly: false, allowSend: false, apps: ['photos', 'safari'], disableApps: ['safari'], allowFilesWrite: true, allowShortcutRun: true, allowPhotosDelete: true, allowIworkExport: true });
  });
  it('--allow-shortcut-run=A,B names the allowed shortcuts; a bare word after it is not taken as a value', async () => {
    await run([...NATIVE, '--allow-shortcut-run=Morning,Night Mode'], env);
    expect(last()).toMatchObject({ allowShortcutRun: true, allowedShortcuts: ['Morning', 'Night Mode'] });
    expect(await run([...NATIVE, '--allow-shortcut-run', 'Morning'], env)).toBe(1); // stray positional: rejected, not swallowed
    expect(await run([...NATIVE, '--allow-shortcut-run='], env)).toBe(1);
  });
  it('an unknown app is refused with the valid list, before any backend is built', async () => {
    m.nativeOpts.mockClear();
    expect(await run([...NATIVE, '--apps', 'photos,fax'], env)).toBe(1);
    expect(err.join('\n')).toMatch(/--apps: unknown app "fax"\. Valid apps: messages, notes, reminders, calendar, contacts, photos, music, mail, files, safari, voicememos, shortcuts, books, podcasts, iwork, maps/);
    expect(await run([...NATIVE, '--disable-apps', 'nope'], env)).toBe(1);
    expect(await run([...NATIVE, '--apps'], env)).toBe(1);
    expect(m.nativeOpts).not.toHaveBeenCalled();
  });
  it('ICLOUD_MCP_APPS sets the allow-list; the flag wins; a bad value is refused', async () => {
    env = mk(false, { ICLOUD_MCP_APPS: 'mail, notes' });
    await run(NATIVE, env);
    expect(last()).toMatchObject({ apps: ['mail', 'notes'] });
    await run([...NATIVE, '--apps', 'maps'], env);
    expect(last()).toMatchObject({ apps: ['maps'] });
    env = mk(false, { ICLOUD_MCP_APPS: 'mail,bogus' });
    expect(await run(NATIVE, env)).toBe(1);
    expect(err.join('\n')).toContain('ICLOUD_MCP_APPS: unknown app "bogus"');
  });
  it('the saved config keys are the persistent switches; a launch flag is never saved', async () => {
    const { saveAppConfig, defaultAppConfig, loadAppConfig } = await import('../src/appConfig.js');
    saveAppConfig({ ...defaultAppConfig(), backend: 'apple-native', apps: ['photos', 'files', 'shortcuts'], disableApps: ['files'], allowFilesWrite: true,
      allowShortcutRun: true, allowedShortcuts: ['Morning'], allowPhotosDelete: true, allowIworkExport: true }, env.env);
    await run(['stdio'], env);
    expect(last()).toEqual({ readOnly: false, allowSend: false, apps: ['photos', 'files', 'shortcuts'], disableApps: ['files'], allowFilesWrite: true,
      allowShortcutRun: true, allowedShortcuts: ['Morning'], allowPhotosDelete: true, allowIworkExport: true });
    // serve with flags: the file keeps exactly what it had
    const before = JSON.stringify(loadAppConfig(env.env));
    await run(['serve', '--tunnel', 'none', '--allow-photos-delete', '--allow-iwork-export', '--disable-apps', 'maps', '--apps', 'maps'], env);
    const after = loadAppConfig(env.env);
    expect(JSON.stringify({ ...after, tunnel: undefined })).toBe(JSON.stringify({ ...JSON.parse(before), tunnel: undefined }));
    expect(after.disableApps).toEqual(['files']);
  });
  it('serve and the direct commands accept the switches too', async () => {
    await run(['serve', '--backend', 'apple-native', '--tunnel', 'none', '--allow-files-write', '--apps', 'files'], env);
    expect(last()).toMatchObject({ apps: ['files'], allowFilesWrite: true });
    await run(['mail', 'folders', '--backend', 'apple-native', '--apps', 'mail', '--allow-photos-delete'], env);
    expect(last()).toMatchObject({ apps: ['mail'], allowPhotosDelete: true });
  });
});
