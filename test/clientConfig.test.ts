import { describe, expect, it } from 'vitest';
import { isAbsolute } from 'node:path';
import { clientSnippets, detectLaunchCommand } from '../src/clientConfig.js';

describe('clientConfig', () => {
  it('produces valid JSON without credentials', () => {
    const s = clientSnippets({ command: 'npx', args: ['-y', 'icloud-mcp-server', 'stdio'] });
    for (const j of [s.claudeDesktop, s.cursor]) {
      expect(JSON.parse(j)).toEqual({ mcpServers: { icloud: { command: 'npx', args: ['-y', 'icloud-mcp-server', 'stdio'] } } });
      expect(j).not.toMatch(/env|password/i);
    }
    expect(s.claudeCode).toBe('claude mcp add icloud -- npx -y icloud-mcp-server stdio');
  });

  it('quotes paths with spaces and quotes in the shell line, keeps JSON exact', () => {
    const l = { command: '/usr/local/bin/node', args: ["/Users/me/My Apps/it's/dist/index.js", 'stdio'] };
    const s = clientSnippets(l);
    expect(s.claudeCode).toBe("claude mcp add icloud -- /usr/local/bin/node '/Users/me/My Apps/it'\\''s/dist/index.js' stdio");
    expect(JSON.parse(s.claudeDesktop).mcpServers.icloud.args).toEqual(l.args);
  });

  it('detects a local launch command with an absolute dist path', () => {
    const l = detectLaunchCommand();
    expect(l.command === 'npx' || l.command === process.execPath).toBe(true);
    if (l.command !== 'npx') {
      expect(isAbsolute(l.args[0]!)).toBe(true);
      expect(l.args[0]).toMatch(/dist[\\/]index\.js$/);
      expect(l.args[1]).toBe('stdio');
    }
  });
});
