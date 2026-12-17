import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildMcpServer } from '../../src/mcp.js';
import { TOOLSET_IDS } from '../../src/native/toolsets.js';
import { stubBackendFactory } from '../stubBackend.js';
import { VPS_TOOL_NAMES } from '../../src/vps/tools.js';
import {
  COMMON_TOOLS, COMMON_WRITE_TOOLS, describeVpsToolset, resolveVpsToolsets, unknownVpsToolsets, VPS_TOOLSETS, VPS_TOOLSET_IDS, VPS_TOOLSET_TOOLS, VPS_TOOL_SWITCH, vpsToolsetOf,
} from '../../src/vps/toolsets.js';

describe('VPS toolsets', () => {
  it('uses ids of the Mac mode, with a one-line description each', () => {
    expect(VPS_TOOLSET_IDS).toEqual(['default', 'notes-extras', 'reminders-extras', 'photos-advanced', 'files']);
    for (const id of VPS_TOOLSET_IDS) expect(TOOLSET_IDS).toContain(id);
    for (const t of VPS_TOOLSETS) { expect(t.description).not.toMatch(/\n/); expect(t.description.length).toBeGreaterThan(20); expect(describeVpsToolset(t.id)).toBe(t.description); }
  });

  it('every VPS tool belongs to exactly one toolset, and every listed tool exists', () => {
    const owners = new Map<string, string[]>();
    for (const [id, tools] of Object.entries(VPS_TOOLSET_TOOLS)) for (const t of tools) owners.set(t, [...(owners.get(t) ?? []), id]);
    for (const [name, ids] of owners) expect(ids, `${name} is in ${ids.join(', ')}`).toHaveLength(1);
    for (const name of VPS_TOOL_NAMES) expect(vpsToolsetOf(name), `${name} has no toolset`).toBeDefined();
    const defined = new Set([...VPS_TOOL_NAMES, ...COMMON_TOOLS]);
    for (const name of owners.keys()) expect(defined.has(name), `${name} is listed but not defined`).toBe(true);
    expect(new Set(VPS_TOOL_NAMES).size).toBe(VPS_TOOL_NAMES.length);
    expect(owners.size).toBe(defined.size);
  });

  it('COMMON_TOOLS is exactly the 18 tools of buildMcpServer, and COMMON_WRITE_TOOLS are the non read-only ones', async () => {
    const server = buildMcpServer(stubBackendFactory({ appleId: 'a', appPassword: 'b' }));
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 't', version: '0' });
    await server.connect(b); await client.connect(a);
    const tools = (await client.listTools()).tools;
    expect(tools.map((t) => t.name).sort()).toEqual([...COMMON_TOOLS].sort());
    expect(tools.filter((t) => !t.annotations?.readOnlyHint).map((t) => t.name).sort()).toEqual([...COMMON_WRITE_TOOLS].sort());
    await client.close();
  });

  it('keeps the common tools and the core VPS tools in default', () => {
    expect(VPS_TOOLSET_TOOLS.default).toHaveLength(18 + 15);
    for (const t of ['toolsets_list', 'toolsets_enable', 'account_status', 'photos_view', 'reminders_get']) expect(vpsToolsetOf(t)).toBe('default');
    expect(vpsToolsetOf('files_download')).toBe('files');
    expect(vpsToolsetOf('nope')).toBeUndefined();
  });

  it('gated tools have a switch text', () => {
    for (const t of ['mail_send', 'files_write_text', 'files_make_folder']) expect(VPS_TOOL_SWITCH[t]).toBeTruthy();
  });

  it('resolves a selection: the core is always in, all adds everything, unknown names are ignored', () => {
    expect([...resolveVpsToolsets(undefined)]).toEqual(['default']);
    expect([...resolveVpsToolsets(['Files', 'bogus'])].sort()).toEqual(['default', 'files']);
    expect(resolveVpsToolsets(['all'])).toEqual(new Set(VPS_TOOLSET_IDS));
    expect(unknownVpsToolsets(['files', 'all', 'x'])).toEqual(['x']);
  });
});
