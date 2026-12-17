/* macOS LaunchAgent management. All commands run through an injectable executor (execFile, never a shell). */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { UserError } from './types.js';

export const SERVICE_LABEL = 'com.icloud-mcp-server';

export type Exec = (file: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;

export const defaultExec: Exec = (file, args) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stdout, stderr }));
      else resolve({ stdout, stderr });
    });
  });

export function xmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

export function defaultServicePath(home: string = homedir()): string {
  return `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${home}/.local/bin`;
}

export interface PlistOpts { label: string; nodePath: string; scriptPath: string; args: string[]; logDir: string; path: string; home?: string }

export function servicePlist(o: PlistOpts): string {
  const s = (v: string) => `<string>${xmlEscape(v)}</string>`;
  const argv = [o.nodePath, o.scriptPath, ...o.args].map((a) => `    ${s(a)}`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${s(o.label)}
  <key>ProgramArguments</key>
  <array>
${argv}
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>WorkingDirectory</key>
  ${s(o.home ?? homedir())}
  <key>StandardOutPath</key>
  ${s(join(o.logDir, 'serve.log'))}
  <key>StandardErrorPath</key>
  ${s(join(o.logDir, 'serve.err.log'))}
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    ${s(o.path)}
  </dict>
</dict>
</plist>
`;
}

export interface ServiceOpts {
  dryRun?: boolean;
  exec?: Exec;
  out?: (s: string) => void;
  home?: string;
  uid?: number;
  nodePath?: string;
  /** Defaults to the realpath of process.argv[1]. */
  scriptPath?: string;
  platform?: NodeJS.Platform;
  /** Keeps --read-only in the service arguments. */
  readOnly?: boolean;
}

function ctx(o: ServiceOpts) {
  const home = o.home ?? homedir();
  const uid = o.uid ?? process.getuid?.() ?? 0;
  return {
    home, uid,
    domain: `gui/${uid}`,
    target: `gui/${uid}/${SERVICE_LABEL}`,
    plistPath: join(home, 'Library', 'LaunchAgents', `${SERVICE_LABEL}.plist`),
    logDir: join(home, 'Library', 'Logs', 'icloud-mcp-server'),
    exec: o.exec ?? defaultExec,
    out: o.out ?? ((s: string) => { process.stdout.write(s + '\n'); }),
  };
}

function assertMac(o: ServiceOpts): void {
  if ((o.platform ?? process.platform) !== 'darwin') throw new UserError('The background service is only supported on macOS.');
}

/** Resolves the installed script path and refuses temporary npx installs. */
export function resolveScriptPath(o: ServiceOpts = {}): string {
  let p = o.scriptPath ?? process.argv[1];
  if (!p) throw new UserError('Cannot determine the script path.');
  if (!o.scriptPath) { try { p = realpathSync(p); } catch { /* keep as is */ } }
  if (!isAbsolute(p)) throw new UserError('Cannot determine an absolute script path.');
  if (/[\\/]_npx[\\/]/.test(p)) throw new UserError('Install globally first: npm i -g github:tao-clstr/icloud-mcp-server');
  return p;
}

export async function installService(o: ServiceOpts = {}): Promise<{ plistPath: string; plist: string; commands: string[][] }> {
  assertMac(o);
  const c = ctx(o);
  const scriptPath = resolveScriptPath(o);
  const plist = servicePlist({
    label: SERVICE_LABEL, nodePath: o.nodePath ?? process.execPath, scriptPath, args: o.readOnly ? ['serve', '--read-only'] : ['serve'],
    logDir: c.logDir, path: defaultServicePath(c.home), home: c.home,
  });
  const commands = [
    ['launchctl', 'bootout', c.target],
    ['launchctl', 'bootstrap', c.domain, c.plistPath],
    ['launchctl', 'enable', c.target],
  ];
  if (o.dryRun) {
    c.out(`# dry run: nothing is written or executed\n# ${c.plistPath}\n${plist}`);
    for (const cmd of commands) c.out(cmd.join(' '));
    return { plistPath: c.plistPath, plist, commands };
  }
  mkdirSync(dirname(c.plistPath), { recursive: true });
  mkdirSync(c.logDir, { recursive: true });
  writeFileSync(c.plistPath, plist, { mode: 0o644 });
  try { await c.exec('launchctl', commands[0]!.slice(1)); } catch { /* not loaded yet: fine */ }
  try {
    await c.exec('launchctl', commands[1]!.slice(1));
    await c.exec('launchctl', commands[2]!.slice(1));
  } catch (e) {
    throw new UserError(`launchctl failed: ${(e as { stderr?: string }).stderr?.trim() || (e as Error).message}`);
  }
  c.out(`Service installed and started (${c.plistPath}). Logs: ${c.logDir}`);
  return { plistPath: c.plistPath, plist, commands };
}

export async function uninstallService(o: ServiceOpts = {}): Promise<{ plistPath: string; commands: string[][] }> {
  assertMac(o);
  const c = ctx(o);
  const commands = [['launchctl', 'bootout', c.target]];
  if (o.dryRun) {
    c.out(`# dry run: nothing is executed or removed\n${commands[0]!.join(' ')}\nrm ${c.plistPath}`);
    return { plistPath: c.plistPath, commands };
  }
  try { await c.exec('launchctl', commands[0]!.slice(1)); } catch { /* not loaded: fine */ }
  if (existsSync(c.plistPath)) rmSync(c.plistPath);
  c.out(`Service removed. Logs were kept in ${c.logDir}`);
  return { plistPath: c.plistPath, commands };
}

export interface ServiceState { installed: boolean; loaded: boolean; running: boolean; pid?: number; lastExitCode?: number }

export async function serviceState(o: ServiceOpts = {}): Promise<ServiceState> {
  const c = ctx(o);
  const installed = existsSync(c.plistPath);
  if ((o.platform ?? process.platform) !== 'darwin') return { installed, loaded: false, running: false };
  try {
    const { stdout } = await c.exec('launchctl', ['print', c.target]);
    const pid = /^\s*pid = (\d+)/m.exec(stdout)?.[1];
    const last = /^\s*last exit code = (-?\d+)/m.exec(stdout)?.[1];
    return {
      installed, loaded: true, running: pid !== undefined,
      ...(pid !== undefined ? { pid: Number(pid) } : {}),
      ...(last !== undefined ? { lastExitCode: Number(last) } : {}),
    };
  } catch {
    return { installed, loaded: false, running: false };
  }
}
