/* Launch command detection and ready-to-paste MCP client configuration snippets. */
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface LaunchCommand { command: string; args: string[] }

/** `npx` when the package runs from the npx cache, otherwise this Node binary plus the absolute path of dist/index.js. */
export function detectLaunchCommand(): LaunchCommand {
  const here = fileURLToPath(import.meta.url);
  const hints = [here, process.argv[1] ?? ''];
  if (hints.some((p) => /[\\/]_npx[\\/]/.test(p) || /[\\/]npx[\\/]cache[\\/]/i.test(p))) {
    return { command: 'npx', args: ['-y', 'github:tao-clstr/icloud-mcp-server', 'stdio'] };
  }
  const entry = resolve(dirname(here), '..', 'dist', 'index.js');
  return { command: process.execPath, args: [entry, 'stdio'] };
}

/** Quotes one word for a POSIX shell. */
function shellQuote(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : "'" + s.replace(/'/g, "'\\''") + "'";
}

export function clientSnippets(l: LaunchCommand): { claudeDesktop: string; claudeCode: string; cursor: string } {
  const json = JSON.stringify({ mcpServers: { icloud: { command: l.command, args: l.args } } }, null, 2);
  const claudeCode = ['claude', 'mcp', 'add', 'icloud', '--', l.command, ...l.args].map(shellQuote).join(' ');
  return { claudeDesktop: json, claudeCode, cursor: json };
}
