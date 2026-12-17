/* `deploy vps`: writes a ready-to-run Docker Compose folder for the VPS mode. It deploys NOTHING and calls no network:
 * it copies docker/ files, fills a fresh .env (new ICLOUD_MCP_DATA_KEY, mode 0600), and prints the commands to run. */
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { UserError } from '../types.js';
import { SETUP_COMMAND } from './authPage.js';

export type VpsProxy = 'caddy' | 'tailscale' | 'cloudflare' | 'none';
export const VPS_PROXIES: readonly VpsProxy[] = ['caddy', 'tailscale', 'cloudflare', 'none'];

export interface DeployVpsOptions {
  /** Output folder, default ./icloud-mcp-vps */
  out?: string;
  proxy?: VpsProxy;
  domain?: string;
  /** Use a published image instead of building from the package. */
  image?: string;
  force?: boolean;
  /** Print everything, write nothing (the key is masked). */
  print?: boolean;
}
export interface DeployVpsDeps {
  out: (s: string) => void;
  /** Folder that holds docker/ (the package root). */
  packageRoot?: string;
  cwd?: string;
  randomBytes?: (n: number) => Buffer;
}
export interface DeployVpsResult { dir: string; files: { name: string; mode: number; path: string }[]; publicUrl?: string; proxy: VpsProxy }

const OVERLAY: Record<Exclude<VpsProxy, 'none'>, { file: string; extra?: string }> = {
  caddy: { file: 'compose.caddy.yml', extra: 'Caddyfile' },
  tailscale: { file: 'compose.tailscale.yml', extra: 'tailscale-serve.json' },
  cloudflare: { file: 'compose.cloudflared.yml' },
};

const defaultRoot = () => fileURLToPath(new URL('../../', import.meta.url));

function readDocker(root: string, name: string): string {
  const p = path.join(root, 'docker', name);
  if (!existsSync(p)) throw new UserError(`${p} was not found. Run this command from a full checkout or package that contains the docker/ folder.`);
  return readFileSync(p, 'utf8');
}

export function normalizeDomain(raw: string): string {
  const d = raw.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  if (!/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(d)) throw new UserError('--domain must be a host name such as mcp.example.com (no path, no port).');
  return d;
}

/** Sets KEY=value on the first line that defines KEY (a commented `# KEY=` line included), or appends it. */
export function setEnvVar(text: string, key: string, value: string): string {
  const re = new RegExp(`^#?[ \\t]*${key}=.*$`, 'm');
  if (re.test(text)) return text.replace(re, () => `${key}=${value}`);
  return text.replace(/\n*$/, '\n') + `${key}=${value}\n`;
}

function composeFile(text: string, root: string, image?: string): string {
  if (image) {
    if (!/^[A-Za-z0-9][\w./:@-]{0,200}$/.test(image)) throw new UserError('--image must be an image name such as ghcr.io/you/icloud-mcp-server:latest.');
    let t = text.replace(/^([ \t]*)build:[ \t]*\n(?:\1[ \t]+.*\n)+/m, '').replace(/^[ \t]*build:[ \t]*\{[^\n]*\}[ \t]*\n/m, '');
    if (!/^[ \t]*image:/m.test(t)) throw new UserError('docker/docker-compose.yml has no image: line to replace.');
    t = t.replace(/^([ \t]*image:[ \t]*).*$/m, (_m, p1: string) => `${p1}${image}`);
    return t;
  }
  const re = /(context:[ \t]*)\.\.(?=[\s,}]|$)/;
  if (!re.test(text)) throw new UserError('docker/docker-compose.yml has an unexpected build section (no "context: ..").');
  return text.replace(re, (_m, p1: string) => `${p1}${JSON.stringify(root.replace(/[\\/]+$/, ''))}`);
}

function existingDataKey(file: string): string | undefined {
  try {
    const m = /^ICLOUD_MCP_DATA_KEY=(\S+)\s*$/m.exec(readFileSync(file, 'utf8'));
    return m?.[1];
  } catch { return undefined; }
}

export function deployVps(o: DeployVpsOptions, d: DeployVpsDeps): DeployVpsResult {
  const root = d.packageRoot ?? defaultRoot();
  const proxy = o.proxy ?? (o.domain ? 'caddy' : 'none');
  if (!VPS_PROXIES.includes(proxy)) throw new UserError(`--proxy must be one of ${VPS_PROXIES.join(', ')}.`);
  const domain = o.domain !== undefined ? normalizeDomain(o.domain) : undefined;
  if (proxy === 'caddy' && !domain) throw new UserError('The Caddy proxy needs --domain (a host name whose DNS points at this server).');
  const dir = path.resolve(d.cwd ?? process.cwd(), o.out ?? 'icloud-mcp-vps');
  const publicUrl = domain ? `https://${domain}` : undefined;

  const files: { name: string; content: string; mode: number }[] = [];
  files.push({ name: 'docker-compose.yml', content: composeFile(readDocker(root, 'docker-compose.yml'), root, o.image), mode: 0o644 });
  if (proxy !== 'none') {
    const ov = OVERLAY[proxy];
    files.push({ name: ov.file, content: readDocker(root, ov.file), mode: 0o644 });
    if (ov.extra) files.push({ name: ov.extra, content: readDocker(root, ov.extra), mode: 0o644 });
  }

  const envPath = path.join(dir, '.env');
  const kept = o.force && !o.print ? existingDataKey(envPath) : undefined;
  const key = kept ?? (d.randomBytes ?? randomBytes)(32).toString('hex');
  let env = readDocker(root, '.env.example');
  env = setEnvVar(env, 'ICLOUD_MCP_DATA_KEY', key);
  if (publicUrl) env = setEnvVar(env, 'ICLOUD_MCP_PUBLIC_URL', publicUrl);
  if (domain) env = setEnvVar(env, 'ICLOUD_MCP_DOMAIN', domain);
  if (proxy !== 'none') env = setEnvVar(env, 'COMPOSE_FILE', `docker-compose.yml:${OVERLAY[proxy].file}`);
  files.push({ name: '.env', content: env, mode: 0o600 });

  const result: DeployVpsResult = { dir, proxy, files: files.map((f) => ({ name: f.name, mode: f.mode, path: path.join(dir, f.name) })), ...(publicUrl ? { publicUrl } : {}) };

  if (o.print) {
    d.out(`Nothing is written (--print). Folder that would be created: ${dir}`);
    for (const f of files) {
      d.out('');
      d.out(`--- ${f.name} (mode ${f.mode.toString(8)}) ---`);
      d.out(f.name === '.env' ? f.content.replace(/^(ICLOUD_MCP_DATA_KEY=).+$/m, '$1<64 hex characters, hidden>') : f.content.replace(/\n$/, ''));
    }
  } else {
    const clash = files.filter((f) => existsSync(path.join(dir, f.name))).map((f) => f.name);
    if (clash.length && !o.force) {
      throw new UserError(`${clash.join(', ')} already exist${clash.length === 1 ? 's' : ''} in ${dir}. Nothing was written. Use --force to overwrite (an existing .env keeps its ICLOUD_MCP_DATA_KEY), or choose another folder with --out.`);
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const f of files) {
      const p = path.join(dir, f.name);
      if (f.mode === 0o600) { writeFileSync(p, '', { mode: 0o600 }); chmodSync(p, 0o600); }
      writeFileSync(p, f.content, { mode: f.mode });
      chmodSync(p, f.mode);
    }
    d.out(`Wrote ${files.map((f) => f.name).join(', ')} in ${dir}.`);
    d.out(kept ? 'The existing ICLOUD_MCP_DATA_KEY of .env was kept (a new one would make the data volume unreadable).' : 'A new ICLOUD_MCP_DATA_KEY was generated in .env (mode 0600). Back it up: without it the stored Apple session cannot be read.');
  }

  d.out('');
  if (!o.image) d.out(`The image is built from ${root} (the build context). Keep that folder, or use --image NAME with a published image.`);
  if (!publicUrl) d.out('Edit .env first: set ICLOUD_MCP_PUBLIC_URL (the https address clients reach)' + (proxy === 'caddy' ? ' and ICLOUD_MCP_DOMAIN.' : '.'));
  if (proxy === 'tailscale') d.out('Edit .env: set TS_AUTHKEY (Tailscale auth key) and ICLOUD_MCP_PUBLIC_URL (https://icloud-mcp.<your-tailnet>.ts.net).');
  if (proxy === 'cloudflare') d.out('Edit .env: set TUNNEL_TOKEN, and add a public hostname to the tunnel pointing at http://icloud-mcp:3000.');
  if (proxy === 'caddy') d.out(`DNS: point ${domain} at this server and open ports 80 and 443.`);
  d.out('Then run:');
  d.out(`  cd ${dir}`);
  d.out(o.image ? '  docker compose pull && docker compose up -d' : '  docker compose up -d --build');
  d.out(`  ${SETUP_COMMAND}`);
  d.out(`Then add ${publicUrl ?? '<your public URL>'}/mcp as a custom connector in claude.ai (pairing code: docker compose exec icloud-mcp node dist/index.js vps pairing-code).`);
  if (proxy !== 'none') d.out(`(.env sets COMPOSE_FILE, so plain "docker compose" uses docker-compose.yml and ${OVERLAY[proxy].file}.)`);
  return result;
}
