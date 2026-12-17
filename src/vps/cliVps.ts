/* `icloud-mcp-server vps <command>`: the commands of the VPS (Docker) mode. cli.ts routes here, also for the aliases
 * `setup --mode vps`, `deploy vps ...` and `serve --mode vps`. Heavy modules are imported when a command needs them. */
import { createInterface } from 'node:readline';
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';
import type { CliEnv } from '../cli.js';
import type { PromptIO } from '../deploy.js';
import { UserError } from '../types.js';
import type { DeployVpsDeps } from './deployVps.js';
import { loadVpsDeps, runVpsServer, type VpsDeps } from './serveVps.js';
import type { VpsSetupContext, VpsSetupOptions } from './setupVps.js';

export const VPS_HELP = `VPS (Docker) mode, for a Linux server with no Mac:
  vps serve [--port N] [--host H]      Run the HTTPS connector (OAuth, /mcp, /auth, /download); alias: serve --mode vps
  vps stdio                            The same tools over stdio
  vps setup [--apple-id X]             One-time Apple sign-in at the console (password, 2FA code); alias: setup --mode vps
  vps status [--refresh]               State of the Apple session, estimated expiry, URLs
  vps pairing-code [--rotate]          Show (or regenerate) the pairing code
  vps logout [--yes]                   Sign out of Apple and delete everything in the data volume
  vps healthcheck                      GET http://127.0.0.1:$ICLOUD_MCP_PORT/healthz, exit 0 or 1 (Docker HEALTHCHECK)
  deploy vps [--out DIR] [--proxy caddy|tailscale|cloudflare|none] [--domain D] [--image NAME] [--force] [--print]
                                       Write a Docker Compose folder with a fresh .env (deploys nothing); alias: vps deploy`;

export interface VpsCliDeps {
  /** The VPS modules. Default: the real ones. */
  deps?: VpsDeps;
  runServer?: typeof runVpsServer;
  /** Console IO for setup. Default: the terminal (hidden input on a TTY, one line per answer otherwise). */
  setupIO?: PromptIO & { close?: () => void };
  verifyAppPassword?: VpsSetupOptions['verifyAppPassword'];
  confirm?: (q: string) => Promise<boolean>;
  fetch?: typeof fetch;
  deploy?: Partial<DeployVpsDeps>;
}

function parse<const O extends ParseArgsOptionsConfig>(args: string[], options: O, positionals = false) {
  try { return parseArgs({ args, options, allowPositionals: positionals, strict: true }); }
  catch (e) { throw new UserError(`${(e as Error).message}. Run: icloud-mcp-server help`); }
}

const intOpt = (v: string | undefined, flag: string): number | undefined => {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new UserError(`${flag} must be a port number (0 to 65535).`);
  return n;
};

async function ask(q: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((res) => rl.question(q, (a) => { rl.close(); res(/^y(es)?$/i.test(a.trim())); }));
}

/** The arguments of `vps <...>` when argv is one of the aliases, else undefined. */
export function vpsAlias(argv: string[]): string[] | undefined {
  const [c, ...rest] = argv;
  if (c === 'deploy' && rest[0] === 'vps') return ['deploy', ...rest.slice(1)];
  if (c !== 'setup' && c !== 'serve') return undefined;
  const out: string[] = [];
  let vps = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === '--mode' && rest[i + 1] === 'vps') { vps = true; i++; }
    else if (a === '--mode=vps') vps = true;
    else out.push(a);
  }
  return vps ? [c, ...out] : undefined;
}

export async function runVps(args: string[], e: CliEnv, d: VpsCliDeps = {}): Promise<number> {
  const [sub, ...rest] = args;
  const deps = async () => (d.deps ??= await loadVpsDeps());
  const ctx = async () => {
    const x = await deps();
    const env = x.readVpsEnv(e.env);
    const store = x.createVpsStore(env.dataDir, env.dataKey);
    const account = x.createVpsAccount({ store, env, log: (l) => e.err(l) });
    return { x, env, store, account };
  };

  switch (sub) {
    case undefined: case 'help': case '--help': e.out(VPS_HELP); return 0;

    case 'serve': {
      const { values } = parse(rest, { port: { type: 'string' }, host: { type: 'string' } });
      const port = intOpt(values.port, '--port'), host = values.host;
      const run = d.runServer ?? runVpsServer;
      await run({ env: e.env, ...(port !== undefined ? { port } : {}), ...(host ? { host } : {}), ...(d.deps ? { deps: d.deps } : {}), log: (l) => e.err(l), out: e.out, stdinIsTTY: e.stdinIsTTY });
      return 0;
    }

    case 'stdio': {
      parse(rest, {});
      const { x, env, store, account } = await ctx();
      const secrets = await store.loadServerSecrets();
      const links = x.createLinkSigner(secrets.secret, env.publicUrl);
      const backend = await x.createVpsBackend(account);
      const build = await x.createVpsServerBuilder({ account, env, links });
      const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
      // Nothing but the MCP protocol may be written to stdout.
      const server = build(backend, { readOnly: env.readOnly });
      await server.connect(new StdioServerTransport());
      return 0;
    }

    case 'setup': {
      const { values } = parse(rest, { 'apple-id': { type: 'string' }, yes: { type: 'boolean' } });
      const { runVpsSetup, consoleIO } = await import('./setupVps.js');
      const io = d.setupIO ?? consoleIO(e.stdinIsTTY, e.out, e.stdinIsTTY ? (await import('../setup.js')).defaultIO : undefined);
      try {
        await runVpsSetup({
          io, ...(values['apple-id'] ? { appleId: values['apple-id'] } : {}),
          ...(d.verifyAppPassword ? { verifyAppPassword: d.verifyAppPassword } : {}),
          context: async (): Promise<VpsSetupContext> => {
            const c = await ctx();
            return { account: c.account, store: c.store, env: c.env, close: () => c.account.close() };
          },
        });
      } finally { io.close?.(); }
      return 0;
    }

    case 'deploy': {
      const { values } = parse(rest, { out: { type: 'string' }, proxy: { type: 'string' }, domain: { type: 'string' }, image: { type: 'string' }, force: { type: 'boolean' }, print: { type: 'boolean' } });
      const { deployVps, VPS_PROXIES } = await import('./deployVps.js');
      if (values.proxy !== undefined && !(VPS_PROXIES as readonly string[]).includes(values.proxy)) throw new UserError(`--proxy must be one of ${VPS_PROXIES.join(', ')}.`);
      deployVps({
        ...(values.out !== undefined ? { out: values.out } : {}),
        ...(values.proxy !== undefined ? { proxy: values.proxy as (typeof VPS_PROXIES)[number] } : {}),
        ...(values.domain !== undefined ? { domain: values.domain } : {}),
        ...(values.image !== undefined ? { image: values.image } : {}),
        ...(values.force ? { force: true } : {}), ...(values.print ? { print: true } : {}),
      }, { out: e.out, ...d.deploy });
      return 0;
    }

    case 'status': {
      const { values } = parse(rest, { refresh: { type: 'boolean' } });
      const { account } = await ctx();
      try {
        const s = await account.status(values.refresh ? { refresh: true } : undefined);
        e.out(`State: ${s.state}`);
        if (s.appleId) e.out(`Apple ID: ${s.appleId}`);
        if (s.trustedAt) e.out(`Trusted since: ${s.trustedAt.slice(0, 10)}`);
        if (s.estimatedExpiry) e.out(`Estimated expiry: ${s.estimatedExpiry.slice(0, 10)}${s.daysLeft !== undefined ? ` (${s.daysLeft} days left, an estimate)` : ''}`);
        if (s.lastOkAt) e.out(`Last successful check: ${s.lastOkAt}`);
        e.out(`Mail, Calendar, Contacts: ${s.mailCalendarContacts ? 'on' : 'off (no app-specific password)'}`);
        e.out(`Message: ${s.message}`);
        if (s.authUrl) e.out(`Sign-in page: ${s.authUrl}`);
        return 0;
      } finally { await account.close().catch(() => undefined); }
    }

    case 'pairing-code': {
      const { values } = parse(rest, { rotate: { type: 'boolean' } });
      const { store } = await ctx();
      if (values.rotate) {
        e.out(await store.rotatePairingCode());
        e.err('Restart the server (docker compose restart icloud-mcp) so that it accepts the new code. Clients already connected keep working.');
      } else e.out((await store.loadServerSecrets()).pairingCode);
      return 0;
    }

    case 'logout': {
      const { values } = parse(rest, { yes: { type: 'boolean' } });
      if (!values.yes) {
        if (!e.stdinIsTTY) throw new UserError('Refusing to delete without confirmation. Re-run with --yes.');
        if (!(await (d.confirm ?? ask)('Sign out of Apple and delete the stored credentials, session and secrets? [y/N] '))) { e.out('Cancelled.'); return 0; }
      }
      const { account, store } = await ctx();
      try { await account.logout(); } catch { /* the files are deleted anyway */ }
      await account.close().catch(() => undefined);
      await store.wipe();
      e.out('Signed out and deleted everything in the data volume. Restart the server (docker compose restart icloud-mcp); clients must connect again.');
      return 0;
    }

    case 'healthcheck': {
      const port = e.env.ICLOUD_MCP_PORT?.trim() || e.env.PORT?.trim() || '3000';
      try {
        const r = await (d.fetch ?? fetch)(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(3000) });
        if (r.ok) { e.out('ok'); return 0; }
        e.err(`healthz answered ${r.status}`);
      } catch { e.err(`nothing answers on 127.0.0.1:${port}`); }
      return 1;
    }

    default:
      throw new UserError(`Unknown command: vps ${sub}. Run: icloud-mcp-server help`);
  }
}
