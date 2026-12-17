import { test } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

async function connect(env: Record<string, string>): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath, args: ["--import", "tsx", "test/native/helpers/stdio-server.ts"],
    env: { ...(process.env as Record<string, string>), APPLE_MCP_CONFIG: "/nonexistent/config.json", APPLE_MCP_APPS: "music", APPLE_MCP_DRY_RUN: "1", ...env },
    stderr: "ignore",
  });
  const client = new Client({ name: "music-test", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

test("music over stdio in dry-run", async () => {
  const c = await connect({});
  try {
    const names = (await c.listTools()).tools.map((t) => t.name).sort();
    assert.equal(names.length, 9);
    const r = await c.callTool({ name: "music_search_library", arguments: { query: "It\u2019s \u{1F3B5} \"q\" \\", field: "artist" } });
    assert.equal(r.isError ?? false, false);
    const d = r.structuredContent as { dryRun: boolean; args: string[] };
    assert.equal(d.dryRun, true);
    assert.equal(JSON.parse(d.args[0]!).query, "It\u2019s \u{1F3B5} \"q\" \\");
    const bad = await c.callTool({ name: "music_play", arguments: { kind: "track", id: "not hex" } });
    assert.equal(bad.isError, true);
  } finally { await c.close(); }
});

test("read-only hides write tools", async () => {
  const c = await connect({ APPLE_MCP_READONLY: "1" });
  try {
    const names = (await c.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(names, ["music_list_playlists", "music_now_playing", "music_playlist_tracks", "music_search_library", "music_status"]);
  } finally { await c.close(); }
});
