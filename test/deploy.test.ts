import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  bulkArgs, deployArgs, deployCloudflare, normalisePassword, npxCommand, parseWorkerUrl, quoteWindowsArg, redact,
  wranglerConfigPath, type DeployDeps, type DeployOptions, type RunResult, type Runner,
} from '../src/deploy.js';
import { loadAppConfig, saveAppConfig, defaultAppConfig } from '../src/appConfig.js';

const APPLE_ID = 'jane.doe@icloud.com';
const PW = 'abcd-efgh-ijkl-mnop';
const CODE = 'ABCD-2345';

const WRANGLER_OUTPUT = `
 ⛅️ wrangler 4.175.0
───────────────────
Total Upload: 412.37 KiB / gzip: 98.11 KiB
Worker Startup Time: 14 ms
Your Worker has access to the following bindings:
Binding                         Resource
env.OAUTH_KV (abc123)           KV Namespace
Uploaded icloud-mcp (4.21 sec)
\u001b[32mDeployed icloud-mcp triggers\u001b[0m (1.02 sec)
  https://icloud-mcp.jane-doe.workers.dev
Current Version ID: 0f1e2d3c-1111-2222-3333-444455556666
`;

interface Call { command: string; args: string[]; interactive: boolean; secretsFile?: { mode: number; json: Record<string, string> } }

let tmp: string; let root: string; let env: NodeJS.ProcessEnv;
beforeEach(() => { tmp = mkdtempSync(path.join(tmpdir(), 'icmcp-deploy-')); root = path.join(tmp, 'pkg'); env = { ICLOUD_MCP_HOME: path.join(tmp, 'home') }; });
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function harness(opts: { answers?: string[]; password?: string; run?: (c: Call) => Partial<RunResult> | undefined; verify?: DeployDeps['verify'] } = {}) {
  const calls: Call[] = [];
  const lines: string[] = [];
  const prompts: string[] = [];
  const answers = [...(opts.answers ?? [APPLE_ID])];
  const runner: Runner = async (command, args, o) => {
    const call: Call = { command, args, interactive: !!o.interactive };
    const i = args.indexOf('--secrets-file');
    const file = i >= 0 ? args[i + 1]! : args[0] === 'secret' ? undefined : undefined;
    const bulk = args.indexOf('bulk');
    const f = file ?? (bulk >= 0 ? args[bulk + 1] : undefined);
    if (f) call.secretsFile = { mode: statSync(f).mode & 0o777, json: JSON.parse(readFileSync(f, 'utf8')) as Record<string, string> };
    calls.push(call);
    const custom = opts.run?.(call);
    if (custom) return { code: 0, stdout: '', stderr: '', ...custom };
    if (args.includes('--version')) return { code: 0, stdout: '10.9.0', stderr: '' };
    if (args.includes('whoami')) return { code: 0, stdout: 'You are logged in with an OAuth Token', stderr: '' };
    if (args.includes('--help')) return { code: 0, stdout: '  --secrets-file   Path to a file containing secrets', stderr: '' };
    if (args.includes('deploy')) return { code: 0, stdout: WRANGLER_OUTPUT, stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const deps: DeployDeps = {
    io: {
      prompt: async (q) => { prompts.push(q); return answers.shift() ?? ''; },
      promptHidden: async (q) => { prompts.push(q); return opts.password ?? PW; },
      out: (s) => { lines.push(s); },
    },
    run: runner, platform: 'linux', packageRoot: root, nodeVersion: '22.4.0', tmpRoot: tmp, env,
    verify: opts.verify ?? (async () => undefined), makeCode: () => CODE, fileExists: () => true,
    now: () => new Date('2026-12-17T10:00:00Z'),
  };
  return { deps, calls, lines, prompts };
}

const base: DeployOptions = { yes: true };
const leftovers = () => readdirSync(tmp).filter((n) => n.startsWith('icloud-mcp-'));

describe('pure helpers', () => {
  it('parses the workers.dev URL from a realistic wrangler output (ANSI included)', () => {
    expect(parseWorkerUrl(WRANGLER_OUTPUT, 'icloud-mcp')).toBe('https://icloud-mcp.jane-doe.workers.dev');
    expect(parseWorkerUrl('no url here')).toBeUndefined();
    expect(parseWorkerUrl('https://other.x.workers.dev https://mine.x.workers.dev', 'mine')).toBe('https://mine.x.workers.dev');
  });
  it('builds Windows commands and paths with path.win32', () => {
    const pkg = 'C:\\Users\\Jo Doe\\AppData\\Roaming\\npm\\node_modules\\icloud-mcp-server';
    const config = wranglerConfigPath(path.win32, pkg);
    expect(config).toBe(pkg + '\\wrangler.jsonc');
    expect(npxCommand('win32')).toBe('npx.cmd');
    expect(npxCommand('darwin')).toBe('npx');
    expect(deployArgs({ name: 'icloud-mcp', config, secretsFile: 'C:\\Temp\\s.json' })).toEqual(
      ['-y', 'wrangler@4', 'deploy', '--config', config, '--name', 'icloud-mcp', '--secrets-file', 'C:\\Temp\\s.json']);
    expect(bulkArgs({ name: 'n', config, secretsFile: 'f' }).slice(0, 4)).toEqual(['-y', 'wrangler@4', 'secret', 'bulk']);
    expect(quoteWindowsArg(config)).toBe(`"${config}"`);
    expect(quoteWindowsArg('wrangler@4')).toBe('wrangler@4');
  });
  it('normalises the password and redacts secrets', () => {
    expect(normalisePassword('ABCD EFGH IJKL MNOP')).toBe(PW);
    expect(normalisePassword('my-normal-password-1')).toBeNull();
    expect(redact(`x ${PW} y ${CODE}`, [PW, CODE])).toBe('x *** y ***');
  });
});

describe('deployCloudflare', () => {
  it('runs the commands in order and prints the connector URL, code, cost and removal', async () => {
    const h = harness();
    const r = await deployCloudflare(base, h.deps);
    expect(h.calls.map((c) => c.args.filter((a) => a !== '-y' && a !== 'wrangler@4').slice(0, 2).join(' ')).map((l) => l.replace(/ .*wrangler\.jsonc$/, ' --config'))).toEqual([
      '--version', 'whoami', 'deploy --help', 'deploy --config',
    ]);
    expect(h.calls.every((c) => c.command === 'npx')).toBe(true);
    const dep = h.calls.at(-1)!;
    expect(dep.args).toContain('--config');
    expect(dep.args[dep.args.indexOf('--config') + 1]).toBe(path.resolve(root, 'wrangler.jsonc'));
    expect(dep.interactive).toBe(true);
    expect(r.url).toBe('https://icloud-mcp.jane-doe.workers.dev');
    const out = h.lines.join('\n');
    expect(out).toContain('Connector URL: https://icloud-mcp.jane-doe.workers.dev/mcp');
    expect(out).toContain('Settings > Connectors > Add custom connector');
    expect(out).toContain(`Pairing code (shown once, not stored on this computer): ${CODE}`);
    expect(out.split(CODE).length - 1).toBe(1);
    expect(out).toContain('Free plan: $0');
    expect(out).toContain('wrangler delete --name icloud-mcp');
  });

  it('never puts a secret in argv or in what is printed, and the file is 0600 and removed', async () => {
    const h = harness();
    await deployCloudflare(base, h.deps);
    const dep = h.calls.at(-1)!;
    expect(dep.secretsFile?.json).toEqual({ ICLOUD_APPLE_ID: APPLE_ID, ICLOUD_APP_PASSWORD: PW, READ_ONLY: '0', OWNER_CODE: CODE });
    if (process.platform !== 'win32') expect(dep.secretsFile?.mode).toBe(0o600);
    const argv = h.calls.flatMap((c) => c.args).join('\n');
    for (const s of [PW, APPLE_ID, CODE]) { expect(argv).not.toContain(s); }
    const shown = h.lines.join('\n') + h.prompts.join('\n');
    expect(shown).not.toContain(PW);
    expect(shown).not.toContain(APPLE_ID);
    expect(leftovers()).toEqual([]);
    expect(existsSync(h.calls.at(-1)!.args[h.calls.at(-1)!.args.indexOf('--secrets-file') + 1]!)).toBe(false);
  });

  it('sends --extra-redirect-uri values as EXTRA_REDIRECT_URIS and refuses unsafe ones', async () => {
    const h = harness();
    await deployCloudflare({ ...base, extraRedirectUris: ['cursor://a.b/oauth/callback', 'https://c.example/cb'] }, h.deps);
    expect(h.calls.at(-1)!.secretsFile?.json.EXTRA_REDIRECT_URIS).toBe('cursor://a.b/oauth/callback https://c.example/cb');
    const h2 = harness();
    await expect(deployCloudflare({ ...base, extraRedirectUris: ['javascript:alert(1)'] }, h2.deps)).rejects.toThrow(/extra-redirect-uri/);
    expect(h2.calls).toEqual([]);
  });

  it('stores nothing locally except the public deployment record', async () => {
    const h = harness();
    await deployCloudflare(base, h.deps);
    const cfg = loadAppConfig(env);
    expect(cfg.cloudflare).toEqual({ name: 'icloud-mcp', url: 'https://icloud-mcp.jane-doe.workers.dev', deployedAt: '2026-12-17T10:00:00.000Z' });
    const raw = readFileSync(path.join(tmp, 'home', 'config.json'), 'utf8');
    for (const s of [PW, APPLE_ID, CODE]) expect(raw).not.toContain(s);
  });

  it('removes the temporary file even when the deploy fails, and redacts the error', async () => {
    const h = harness({ run: (c) => (c.args.includes('deploy') && c.args.includes('--config') ? { code: 1, stderr: `boom ${PW} ${CODE}` } : undefined) });
    const err = await deployCloudflare(base, h.deps).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('wrangler deploy failed');
    expect((err as Error).message).not.toContain(PW);
    expect((err as Error).message).not.toContain(CODE);
    expect(leftovers()).toEqual([]);
    expect(loadAppConfig(env).cloudflare).toBeUndefined();
  });

  it('falls back to `wrangler secret bulk` after the deploy when --secrets-file is unsupported', async () => {
    const h = harness({ run: (c) => (c.args.includes('--help') ? { stdout: 'no such option here' } : undefined) });
    await deployCloudflare(base, h.deps);
    const kinds = h.calls.map((c) => (c.args.includes('bulk') ? 'bulk' : c.args.includes('--help') ? 'help' : c.args.includes('deploy') ? 'deploy' : c.args.includes('whoami') ? 'whoami' : 'v'));
    expect(kinds).toEqual(['v', 'whoami', 'help', 'deploy', 'bulk']);
    expect(h.calls.at(-1)!.secretsFile?.json.ICLOUD_APP_PASSWORD).toBe(PW);
    expect(h.calls.find((c) => c.args.includes('deploy') && c.args.includes('--config'))!.args).not.toContain('--secrets-file');
    expect(h.calls.flatMap((c) => c.args).join(' ')).not.toContain(PW);
    expect(leftovers()).toEqual([]);
  });

  it('logs in through wrangler (interactive) when not signed in, and tells the user', async () => {
    let signed = false;
    const h = harness({ run: (c) => {
      if (c.args.includes('whoami')) return signed ? { stdout: 'You are logged in' } : { stdout: 'You are not authenticated. Please run `wrangler login`.' };
      if (c.args.includes('login')) { signed = true; return {}; }
      return undefined;
    } });
    await deployCloudflare(base, h.deps);
    const login = h.calls.find((c) => c.args.includes('login'))!;
    expect(login.interactive).toBe(true);
    expect(h.calls.filter((c) => c.args.includes('whoami'))).toHaveLength(2);
    expect(h.lines.join('\n')).toMatch(/browser window will open/);
  });

  it('stops if the login does not complete', async () => {
    const h = harness({ run: (c) => (c.args.includes('whoami') ? { stdout: 'You are not authenticated.' } : undefined) });
    await expect(deployCloudflare(base, h.deps)).rejects.toThrow(/sign-in did not complete/);
    expect(h.calls.some((c) => c.args.includes('--config'))).toBe(false);
  });

  it('refuses a malformed password: nothing verified, nothing deployed', async () => {
    let verified = false;
    const h = harness({ password: 'my-normal-password-1', verify: async () => { verified = true; } });
    await expect(deployCloudflare(base, h.deps)).rejects.toThrow(/xxxx-xxxx-xxxx-xxxx/);
    expect(verified).toBe(false);
    expect(h.calls.some((c) => c.args.includes('--config'))).toBe(false);
    expect(leftovers()).toEqual([]);
  });

  it('refuses credentials that Apple rejects', async () => {
    const h = harness({ verify: async () => { throw new Error('Login refused'); } });
    await expect(deployCloudflare(base, h.deps)).rejects.toThrow(/Apple rejected these credentials.*Nothing was deployed/);
    expect(h.calls.some((c) => c.args.includes('--config'))).toBe(false);
  });

  it('reuses the credentials given by setup without asking again', async () => {
    const h = harness();
    await deployCloudflare({ ...base, creds: { appleId: APPLE_ID, appPassword: PW } }, h.deps);
    expect(h.prompts).toEqual([]);
    expect(h.calls.at(-1)!.secretsFile?.json.ICLOUD_APPLE_ID).toBe(APPLE_ID);
  });

  it('asks for confirmation without --yes', async () => {
    const h = harness({ answers: [APPLE_ID, 'n'] });
    const r = await deployCloudflare({}, h.deps);
    expect(r.url).toBeUndefined();
    expect(h.calls.some((c) => c.args.includes('--config'))).toBe(false);
    expect(h.lines.join('\n')).toContain('Nothing was deployed');
  });

  it('keeps the pairing code on a redeploy unless --rotate-code, and sets READ_ONLY', async () => {
    const cfg = defaultAppConfig();
    cfg.cloudflare = { name: 'icloud-mcp' };
    saveAppConfig(cfg, env);
    const h1 = harness();
    const r1 = await deployCloudflare({ ...base, readOnly: true }, h1.deps);
    expect(r1.pairingCode).toBeUndefined();
    expect(h1.calls.at(-1)!.secretsFile?.json).not.toHaveProperty('OWNER_CODE');
    expect(h1.calls.at(-1)!.secretsFile?.json.READ_ONLY).toBe('1');
    expect(h1.lines.join('\n')).toContain('unchanged');
    const h2 = harness();
    const r2 = await deployCloudflare({ ...base, rotateCode: true }, h2.deps);
    expect(r2.pairingCode).toBe(CODE);
    expect(h2.calls.at(-1)!.secretsFile?.json.OWNER_CODE).toBe(CODE);
  });

  it('uses npx.cmd, a quoted-safe absolute config path and path.win32 on Windows', async () => {
    const pkg = 'C:\\Users\\Jo Doe\\pkg';
    const h = harness();
    h.deps.platform = 'win32';
    h.deps.pathMod = path.win32;
    h.deps.packageRoot = pkg;
    await deployCloudflare(base, h.deps);
    expect(h.calls.every((c) => c.command === 'npx.cmd')).toBe(true);
    const dep = h.calls.at(-1)!;
    expect(dep.args[dep.args.indexOf('--config') + 1]).toBe('C:\\Users\\Jo Doe\\pkg\\wrangler.jsonc');
  });

  it('passes --name and rejects an invalid one', async () => {
    const h = harness();
    await deployCloudflare({ ...base, name: 'my-icloud' }, h.deps);
    const dep = h.calls.at(-1)!;
    expect(dep.args[dep.args.indexOf('--name') + 1]).toBe('my-icloud');
    await expect(deployCloudflare({ ...base, name: 'Bad Name; rm' }, harness().deps)).rejects.toThrow(/--name/);
  });

  it('checks Node, npx and the Worker config first', async () => {
    const a = harness(); a.deps.nodeVersion = '20.11.0';
    await expect(deployCloudflare(base, a.deps)).rejects.toThrow(/Node\.js 22/);
    expect(a.calls).toEqual([]);
    const b = harness({ run: (c) => (c.args.includes('--version') ? { code: 127 } : undefined) });
    await expect(deployCloudflare(base, b.deps)).rejects.toThrow(/Could not run npx/);
    const c = harness(); c.deps.fileExists = () => false;
    await expect(deployCloudflare(base, c.deps)).rejects.toThrow(/configuration was not found/);
  });

  it('--dry-run runs nothing, asks nothing, and prints the plan without secrets', async () => {
    const h = harness();
    const r = await deployCloudflare({ dryRun: true, readOnly: true }, h.deps);
    expect(r.dryRun).toBe(true);
    expect(h.calls).toEqual([]);
    expect(h.prompts).toEqual([]);
    const out = h.lines.join('\n');
    expect(out).toContain('Dry run');
    expect(out).toContain('wrangler@4 whoami');
    expect(out).toContain('wrangler@4 deploy --config');
    expect(out).toContain('--secrets-file');
    expect(out).not.toContain(PW);
    expect(leftovers()).toEqual([]);
    expect(existsSync(path.join(tmp, 'home'))).toBe(false);
  });
});
