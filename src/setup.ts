/* Interactive first-run setup.
 *  - macOS (default): the native backend reads the Apple apps directly, with no Apple ID and no app password. Setup
 *    explains what that gives, gets the Swift helper, asks for the macOS permissions one app at a time, shows the
 *    passive status of each app, prints the client configuration, and only then offers the Cloudflare Worker (the one
 *    step that needs an Apple ID and an app-specific password, which are kept in memory and not stored).
 *  - macOS with `--backend icloud`, Windows, Linux: validates the app-specific password first. On a Mac it is stored in
 *    the Keychain; elsewhere nothing is stored and the Cloudflare Worker (recommended) or the local stdio mode with
 *    environment variables is offered. */
import { createInterface } from 'node:readline';
import type { Creds } from './types.js';
import { createBackend } from './backend.js';
import { getPairingCode, saveCredentials } from './keychain.js';
import { clientSnippets, detectLaunchCommand } from './clientConfig.js';
import { deployCloudflare, normalisePassword, PASSWORD_HELP, type PromptIO } from './deploy.js';
import { APP_CATALOG, MACOS_WILL_SHOW, OPTIONAL_SWITCHES, PATH_SETTINGS, cloudflareDefault, describeModes, describePathSettings, detectPlatform, formatAppTable, formatNativeStatus, parseSetupToolsetAnswer, pathSettingsFromEnv, setupToolsetChoices, type Platform } from './modes.js';
import { loadAppConfig, saveAppConfig } from './appConfig.js';
import { UserError } from './types.js';
import type { BackendKind } from './backends.js';
import type { GrantOutcome, Grantable } from './native/cli/grant.js';
import type { EnsureHelperResult } from './native/helperInstall.js';
import type { ModuleStatus } from './native/modules/types.js';

export type SetupIO = PromptIO;

function readStdinLine(): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin });
    let done = false;
    rl.once('line', (l) => { done = true; rl.close(); resolve(l); });
    rl.once('close', () => { if (!done) resolve(''); });
  });
}

export function defaultIO(): SetupIO {
  return {
    out: (s) => { process.stdout.write(s + '\n'); },
    prompt(q) {
      return new Promise((resolve) => {
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        let done = false;
        rl.question(q, (a) => { done = true; rl.close(); resolve(a); });
        rl.once('close', () => { if (!done) resolve(''); });
      });
    },
    promptHidden(q) {
      const stdin = process.stdin;
      if (!stdin.isTTY) return readStdinLine();
      return new Promise((resolve) => {
        process.stdout.write(q);
        let buf = '';
        stdin.setRawMode(true);
        stdin.resume();
        stdin.setEncoding('utf8');
        const onData = (chunk: string) => {
          for (const ch of chunk) {
            if (ch === '\r' || ch === '\n' || ch === '\u0004') {
              stdin.setRawMode(false);
              stdin.pause();
              stdin.off('data', onData);
              process.stdout.write('\n');
              return resolve(buf);
            }
            if (ch === '\u0003') {
              stdin.setRawMode(false);
              process.stdout.write('\n');
              process.exit(130);
            }
            if (ch === '\u007f' || ch === '\b') buf = buf.slice(0, -1);
            else buf += ch;
          }
        };
        stdin.on('data', onData);
      });
    },
  };
}

export interface SetupOptions {
  appleId?: string;
  password?: string;
  keychain?: string;
  io?: SetupIO;
  verify?: (c: Creds) => Promise<void>;
  launch?: { command: string; args: string[] };
  platform?: Platform;
  /** Do not offer the Cloudflare deployment. */
  noCloudflare?: boolean;
  /** Deploys the Worker with the credentials already entered. Defaults to the real deployment. */
  deploy?: (creds: Creds) => Promise<unknown>;
  /** Passed to the deployment (--read-only). */
  readOnly?: boolean;
  env?: NodeJS.ProcessEnv;
  /** `apple-native` (default on a Mac) or `icloud` (Apple ID and app-specific password first). */
  backend?: BackendKind;
  /** Non-interactive: take the defaults, trigger no macOS prompt, deploy nothing, print what is left to do. */
  yes?: boolean;
  /** Native flow: gets the Swift helper. Defaults to `ensureHelper`. */
  ensureHelper?: () => Promise<EnsureHelperResult>;
  /** Native flow: asks macOS for one permission (shows a system prompt). Defaults to `grantApp`. */
  grant?: (app: Grantable) => Promise<GrantOutcome>;
  /** Native flow: passive status of every app. Defaults to the real native backend. */
  nativeStatus?: () => Promise<ModuleStatus[]>;
}

/** The apps whose permission is asked through a macOS prompt, with what the user will see. */
export const GRANT_STEPS: { app: Grantable; label: string; shows: string }[] = [
  { app: 'calendar', label: 'Calendar', shows: 'macOS will ask whether to allow access to your Calendars. Choose Allow (full access).' },
  { app: 'reminders', label: 'Reminders', shows: 'macOS will ask whether to allow access to your Reminders. Choose Allow (full access).' },
  { app: 'contacts', label: 'Contacts', shows: 'macOS will ask whether to allow access to your Contacts. Choose Allow.' },
  { app: 'photos', label: 'Photos', shows: 'macOS will ask whether to allow access to your Photos. Choose Allow Access to All Photos (Limited shows only the photos you pick).' },
];


/** Lists the toolsets, asks which to load at start, and saves the key `toolsets` in the config file only when something was chosen.
 *  Returns the chosen ids (empty = the core only). In non-interactive mode it asks nothing and saves nothing. */
async function chooseToolsets(io: SetupIO, yes: boolean, env: NodeJS.ProcessEnv | undefined): Promise<string[]> {
  io.out('');
  io.out(`Toolsets: Claude sees a core of about 40 tools (mail, calendar, contacts, reminders, notes, messages, photos). Everything else is grouped in toolsets that load on demand: Claude can load one itself with the toolsets_enable tool, or you can load it at start.`);
  const choices = setupToolsetChoices();
  for (const c of choices) io.out(`  ${String(c.n).padStart(2)}. ${c.id} (${c.tools} tools): ${c.description}`);
  if (yes) {
    io.out('Non-interactive mode: core only, no toolset saved. Load more with --toolsets a,b, ICLOUD_MCP_TOOLSETS or the "toolsets" key of the config file.');
    return [];
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const answer = await io.prompt('Toolsets to load at start (numbers or names separated by commas, "all", Enter = keep the core only): ');
    const trimmed = answer.trim().toLowerCase();
    if (trimmed === '' || trimmed === 'n' || trimmed === 'no') { io.out('Core only. Claude can still load a toolset during a session with toolsets_enable.'); return []; }
    try {
      const chosen = parseSetupToolsetAnswer(answer);
      if (chosen.length === 0) { io.out('Core only.'); return []; }
      try {
        const cfg = loadAppConfig(env);
        cfg.toolsets = chosen;
        saveAppConfig(cfg, env);
        io.out(`Saved: toolsets = ${chosen.join(', ')} (key "toolsets" of the config file; the core is always loaded too).`);
      } catch (e) {
        io.out(`The choice could not be saved (${e instanceof Error ? e.message : 'unknown error'}); the client snippets below carry it as --toolsets instead.`);
      }
      return chosen;
    } catch (e) {
      io.out(e instanceof Error ? e.message : 'Invalid answer.');
    }
  }
  io.out('Keeping the core only.');
  return [];
}

async function askYesNo(io: SetupIO, question: string, def: boolean): Promise<boolean> {
  const a = (await io.prompt(question)).trim();
  return a === '' ? def : /^y(es)?$/i.test(a);
}

/** Config snippets for the local stdio mode on a computer without a Keychain: the credentials come from the environment. */
function envSnippets(io: SetupIO, platform: Platform, launch: { command: string; args: string[] }): void {
  const snippets = clientSnippets(launch);
  const cfg = JSON.parse(snippets.claudeDesktop) as { mcpServers: { icloud: Record<string, unknown> } };
  cfg.mcpServers.icloud.env = { ICLOUD_APPLE_ID: '<your Apple ID>', ICLOUD_APP_PASSWORD: '<your app-specific password>' };
  const json = JSON.stringify(cfg, null, 2);
  io.out('Local stdio mode: the credentials come from two environment variables, nothing is stored by this tool.');
  io.out('  ICLOUD_APPLE_ID, ICLOUD_APP_PASSWORD');
  io.out('');
  io.out(platform === 'windows'
    ? 'Claude Desktop: add to %APPDATA%\\Claude\\claude_desktop_config.json'
    : 'Claude Desktop: add to your claude_desktop_config.json');
  io.out(json);
  io.out('');
  io.out('Claude Code: run');
  io.out(snippets.claudeCode.replace(' icloud -- ', ' icloud --env ICLOUD_APPLE_ID=<your Apple ID> --env ICLOUD_APP_PASSWORD=<your app-specific password> -- '));
  io.out('');
  io.out('Cursor: add to ~/.cursor/mcp.json (same JSON as Claude Desktop)');
}

export interface SetupResult { appleId?: string; pairingCode?: string; native?: boolean }

export async function runSetup(opts: SetupOptions): Promise<SetupResult> {
  const platform = opts.platform ?? detectPlatform();
  if (opts.backend === 'apple-native' && platform !== 'macos') throw new UserError('The native backend needs macOS. Use --backend icloud.');
  if (platform === 'macos' && opts.backend !== 'icloud') return runNativeSetup(opts);
  return runProtocolSetup(opts, platform);
}

async function runNativeSetup(opts: SetupOptions): Promise<SetupResult> {
  const io = opts.io ?? defaultIO();
  const yes = opts.yes === true;
  io.out(describeModes('macos', { ask: false }));
  io.out('');
  io.out('Setting up the default: on your Mac, no Apple ID and no app-specific password needed.');

  // (b) the Swift helper
  io.out('');
  let helper: EnsureHelperResult;
  try {
    helper = await (opts.ensureHelper ?? (async () => (await import('./native/helperInstall.js')).ensureHelper({ io })))();
  } catch (e) {
    helper = { status: 'unavailable', reason: e instanceof Error ? e.message : 'unknown error' };
    io.out(`The helper could not be set up: ${helper.reason}`);
  }
  const helperOk = helper.status !== 'unavailable';

  // (c) macOS permissions, one app at a time
  io.out('');
  const pending: string[] = [];
  if (yes || !helperOk) {
    if (!helperOk) io.out('Skipping the Calendar, Reminders, Contacts and Photos permissions: they need the helper.');
    else io.out('Non-interactive mode: no permission is requested.');
    for (const g of GRANT_STEPS) pending.push(g.app);
  } else {
    io.out('Four permissions are asked by macOS with a prompt. Each one appears on your screen when you accept below.');
    const grant = opts.grant ?? (async (app: Grantable) => (await import('./native/index.js')).grantApp(app));
    for (const g of GRANT_STEPS) {
      io.out(`${g.label}: ${g.shows}`);
      if (!(await askYesNo(io, `Grant ${g.label} now? (y/n) `, false))) { pending.push(g.app); continue; }
      try {
        const r = await grant(g.app);
        if (r.granted) io.out(`  ${g.label}: granted${r.note ? ` (${r.note})` : ''}`);
        else { io.out(`  ${g.label}: not granted (${r.status}). Enable it in ${r.fix ?? 'System Settings > Privacy & Security'}.`); pending.push(g.app); }
      } catch (e) {
        io.out(`  ${g.label}: could not be requested (${e instanceof Error ? e.message : 'unknown error'}).`);
        pending.push(g.app);
      }
    }
  }
  io.out('');
  io.out('To accept by hand in System Settings:');
  io.out('  - Full Disk Access (Mail, Notes, Messages, Safari, Voice Memos, Books, Podcasts, Maps, Files/iCloud Drive, Photos and Reminders databases): System Settings > Privacy & Security > Full Disk Access.');
  io.out('    Turn it on for the application that launches Claude (or your terminal), then quit and reopen that application.');
  io.out('  - Automation (Notes, Mail, Music writes; Messages send; iWork export): the prompt appears the first time a write, send or export is made; accept it then.');
  if (pending.length) {
    io.out('');
    io.out('Still to do, one at a time (each shows a macOS prompt):');
    for (const app of pending) io.out(`  icloud-mcp-server grant ${app}`);
    io.out('  or all at once: icloud-mcp-server grant all');
  }

  // status per app (passive)
  io.out('');
  io.out('Status of each app (passive check, nothing is opened):');
  let statusList: ModuleStatus[] | undefined;
  try {
    statusList = await (opts.nativeStatus ?? (async () => (await import('./native/helperInstall.js')).loadNativeStatus()))();
    for (const l of formatNativeStatus(statusList)) io.out(l);
  } catch (e) {
    io.out(`  status unavailable: ${e instanceof Error ? e.message : 'unknown error'}`);
  }

  // everything that is available, app by app, with the authorisation each one needs
  io.out('');
  io.out(`What Claude can reach on this Mac (${APP_CATALOG.length} apps), and the authorisation each needs:`);
  for (const l of formatAppTable(statusList)) io.out(l);
  io.out('');
  io.out('Optional switches, all off by default. A launch flag applies to that launch only; the config key keeps it on:');
  for (const sw of OPTIONAL_SWITCHES) io.out(`  ${sw.flag}  [config: ${sw.key}]  ${sw.effect}`);
  io.out('  --read-only hides every write. --apps a,b,c keeps only those apps; --disable-apps a,b switches some off (env ICLOUD_MCP_APPS=a,b).');
  io.out('  --toolsets a,b loads toolsets besides the core, --toolsets all loads everything (env ICLOUD_MCP_TOOLSETS=a,b, config key "toolsets"). A tool behind an opt-in switch needs its toolset loaded AND its switch on.');
  io.out('');
  io.out('Paths and cache (order: launch flag, then environment variable, then config key; a flag is never saved, paths are absolute or ~/...):');
  for (const ps of PATH_SETTINGS) io.out(`  ${ps.flag}  [env: ${ps.env}]  [config: ${ps.key}]  ${ps.effect}. Default: ${ps.default}`);
  io.out('Active now (config file and environment):');
  try {
    const env = opts.env ?? process.env;
    const saved = loadAppConfig(opts.env);
    const fromEnv = pathSettingsFromEnv(env);
    const active = { ...(saved.exportDir ? { exportDir: saved.exportDir } : {}), ...(saved.filesRoot ? { filesRoot: saved.filesRoot } : {}), ...(saved.ocrCache !== undefined ? { ocrCache: saved.ocrCache } : {}), dbPaths: { ...(saved.dbPaths ?? {}), ...(fromEnv.dbPaths ?? {}) } };
    for (const l of describePathSettings({ ...active, ...(fromEnv.exportDir ? { exportDir: fromEnv.exportDir } : {}), ...(fromEnv.filesRoot ? { filesRoot: fromEnv.filesRoot } : {}), ...(fromEnv.ocrCache !== undefined ? { ocrCache: fromEnv.ocrCache } : {}) })) io.out(`  ${l}`);
  } catch (e) {
    io.out(`  unavailable: ${e instanceof Error ? e.message : 'unknown error'}`);
  }
  io.out('');
  io.out('What macOS will show:');
  for (const l of MACOS_WILL_SHOW) io.out(`  - ${l}`);
  io.out('  Only calendar, reminders, contacts and photos have a prompt (icloud-mcp-server grant <app>); for the others, change the setting by hand as above.');

  // toolsets: which groups of tools to load at start
  const toolsets = await chooseToolsets(io, yes, opts.env);

  // (d) client configuration, stdio without environment variables
  const base = opts.launch ?? detectLaunchCommand();
  const launch = { command: base.command, args: [...base.args, '--backend', 'apple-native', ...(toolsets.length ? ['--toolsets', toolsets.join(',')] : [])] };
  const snippets = clientSnippets(launch);
  io.out('');
  io.out('Claude Desktop: add to ~/Library/Application Support/Claude/claude_desktop_config.json');
  io.out(snippets.claudeDesktop);
  io.out('');
  io.out('Claude Code: run');
  io.out(snippets.claudeCode);
  io.out('');
  io.out('Cursor: add to ~/.cursor/mcp.json');
  io.out(snippets.cursor);
  io.out('');
  io.out('Next steps:');
  io.out('  - Restart your MCP client so it picks up the new server.');
  io.out('  - Sending mail or messages, running shortcuts, deleting photos, writing files and exporting iWork documents stay refused unless you add the matching flag (see above).');
  io.out('  - For claude.ai, run: icloud-mcp-server serve');

  // (e) Cloudflare, optional
  let appleId: string | undefined;
  if (!opts.noCloudflare && !yes) {
    io.out('');
    io.out('Optional: deploy to your own free Cloudflare account, so it works with no computer left on (iCloud only: Mail, Calendar, Contacts, Reminders).');
    io.out('This is the only step that needs your Apple ID and an app-specific password; they are not stored.');
    if (await askYesNo(io, 'Deploy to Cloudflare now? [y/N] ', false)) {
      try {
        const id = (opts.appleId ?? (await io.prompt('Apple ID (email): '))).trim();
        if (!id || /[\r\n]/.test(id) || !id.includes('@')) throw new Error('Enter a valid Apple ID (email address).');
        const pw = normalisePassword(opts.password ?? (await io.promptHidden('App-specific password (xxxx-xxxx-xxxx-xxxx, input hidden): ')));
        if (!pw) throw new Error(`The app-specific password must look like xxxx-xxxx-xxxx-xxxx (16 lowercase letters). Your normal Apple ID password does not work. ${PASSWORD_HELP}`);
        const creds: Creds = { appleId: id, appPassword: pw };
        const verify = opts.verify ?? (async (c: Creds) => { await createBackend(c).verify(); });
        try { await verify(creds); } catch (e) {
          throw new Error(`Apple rejected these credentials (${e instanceof Error ? e.message : 'unknown error'}). Nothing was stored. ${PASSWORD_HELP}`);
        }
        const deploy = opts.deploy ?? ((c: Creds) => deployCloudflare(
          { creds: c, yes: true, readOnly: !!opts.readOnly },
          { io, ...(opts.env ? { env: opts.env } : {}) },
        ));
        await deploy(creds);
        appleId = id;
      } catch (e) {
        io.out(`Cloudflare deployment not done: ${e instanceof Error ? e.message : 'unknown error'}`);
        io.out('You can retry later with: icloud-mcp-server deploy cloudflare');
      }
    }
  } else if (yes && !opts.noCloudflare) {
    io.out('');
    io.out('Cloudflare (optional, always on, iCloud only): icloud-mcp-server deploy cloudflare');
  }
  return { native: true, ...(appleId ? { appleId } : {}) };
}

async function runProtocolSetup(opts: SetupOptions, platform: Platform): Promise<SetupResult> {
  const io = opts.io ?? defaultIO();
  const appleId = (opts.appleId ?? (await io.prompt('Apple ID (email): '))).trim();
  if (!appleId || /[\r\n]/.test(appleId) || !appleId.includes('@')) {
    throw new Error('Enter a valid Apple ID (email address).');
  }

  const rawPassword = opts.password ?? (await io.promptHidden('App-specific password (xxxx-xxxx-xxxx-xxxx, input hidden): '));
  const appPassword = normalisePassword(rawPassword);
  if (!appPassword) {
    throw new Error(`The app-specific password must look like xxxx-xxxx-xxxx-xxxx (16 lowercase letters). Your normal Apple ID password does not work. ${PASSWORD_HELP}`);
  }

  const creds: Creds = { appleId, appPassword };
  const verify = opts.verify ?? (async (c: Creds) => { await createBackend(c).verify(); });
  try {
    await verify(creds);
  } catch (e) {
    const reason = e instanceof Error ? e.message : 'unknown error';
    throw new Error(`Apple rejected these credentials (${reason}). Nothing was stored. ${PASSWORD_HELP}`);
  }

  const launch = opts.launch ?? detectLaunchCommand();
  let pairingCode: string | undefined;
  if (platform === 'macos') {
    await saveCredentials(creds, { keychain: opts.keychain });
    pairingCode = await getPairingCode({ keychain: opts.keychain });
    const snippets = clientSnippets(launch);
    io.out('Credentials saved in the macOS Keychain. They never leave this Mac.');
    io.out('');
    io.out(`Pairing code: ${pairingCode}`);
    io.out('');
    io.out('Claude Desktop: add to ~/Library/Application Support/Claude/claude_desktop_config.json');
    io.out(snippets.claudeDesktop);
    io.out('');
    io.out('Claude Code: run');
    io.out(snippets.claudeCode);
    io.out('');
    io.out('Cursor: add to ~/.cursor/mcp.json');
    io.out(snippets.cursor);
    io.out('');
    io.out('Next steps:');
    io.out('  - Restart your MCP client so it picks up the new server.');
    io.out('  - For claude.ai, run: icloud-mcp-server serve');
  } else {
    io.out('Credentials accepted. Nothing is stored on this computer.');
  }

  let deployed = false;
  if (!opts.noCloudflare) {
    io.out('');
    io.out(describeModes(platform));
    const def = cloudflareDefault(platform);
    if (await askYesNo(io, def ? '[Y/n] ' : '[y/N] ', def)) {
      const deploy = opts.deploy ?? ((c: Creds) => deployCloudflare(
        { creds: c, yes: true, readOnly: !!opts.readOnly },
        { io, ...(opts.env ? { env: opts.env } : {}) },
      ));
      try {
        await deploy(creds);
        deployed = true;
      } catch (e) {
        io.out(`Cloudflare deployment failed: ${e instanceof Error ? e.message : 'unknown error'}`);
        io.out('You can retry later with: icloud-mcp-server deploy cloudflare');
      }
    }
  }

  if (platform !== 'macos') {
    io.out('');
    if (await askYesNo(io, `Also use the local stdio mode with environment variables? [${deployed ? 'y/N' : 'Y/n'}] `, !deployed)) {
      envSnippets(io, platform, launch);
    }
  }
  return { appleId, ...(pairingCode ? { pairingCode } : {}) };
}
