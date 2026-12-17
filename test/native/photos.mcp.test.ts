// MCP stdio client test for the Photos module against the synthetic helper backend. Skipped without a helper binary.
import { test } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { resolveHelperPath } from "../../src/native/lib/helper.js";

function supported(): boolean {
  const p = resolveHelperPath();
  if (!p) return false;
  const r = spawnSync(p, ["photos.authStatus"], { input: "{}", env: { ...process.env, APPLE_MCP_HELPER_FAKE: "1" }, encoding: "utf8", timeout: 20000 });
  try { return JSON.parse(r.stdout).data?.backend === "fake"; } catch { return false; }
}
const SKIP = supported() ? false : "no Swift helper binary with the synthetic backend";

async function connect(env: Record<string, string>, exportDir: string): Promise<{ client: Client; cleanup(): void }> {
  const cfgDir = mkdtempSync(join(tmpdir(), "photos-cfg-"));
  const cfg = join(cfgDir, "config.json");
  writeFileSync(cfg, JSON.stringify({ apps: { photos: { enabled: true, exportDir } } }));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", "test/native/helpers/stdio-server.ts"],
    env: { ...(process.env as Record<string, string>), APPLE_MCP_CONFIG: cfg, APPLE_MCP_APPS: "photos", APPLE_MCP_HELPER_FAKE: "1", ...env },
    stderr: "ignore",
  });
  const client = new Client({ name: "photos-test", version: "0.0.0" });
  await client.connect(transport);
  return { client, cleanup: () => { rmSync(cfgDir, { recursive: true, force: true }); } };
}

test("mcp: photos tools are listed with annotations and work end to end", { skip: SKIP }, async () => {
  const root = mkdtempSync(join(tmpdir(), "photos-mcp-"));
  const exportDir = join(root, "out");
  const { client, cleanup } = await connect({}, exportDir);
  try {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    for (const n of ["photos_export", "photos_get_asset", "photos_list_albums", "photos_search", "photos_status", "photos_view", "photos_search_text"]) assert.ok(names.includes(n), n);
    assert.ok(!names.includes("photos_trash"), "trash needs allowDelete");
    for (const t of tools) for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) assert.equal(typeof t.annotations?.[k], "boolean", `${t.name}.${k}`);

    const st = await client.callTool({ name: "photos_status", arguments: {} });
    assert.equal((st.structuredContent as { permission: string }).permission, "granted");

    const s = await client.callTool({ name: "photos_search", arguments: { from: "2024-03-01", to: "2024-03-31", limit: 10 } });
    assert.equal(s.isError ?? false, false);
    assert.equal((s.structuredContent as { assets: unknown[] }).assets.length, 2);

    const e = await client.callTool({ name: "photos_export", arguments: { id: "fake-asset-001" } });
    assert.equal(e.isError ?? false, false);
    const out = e.structuredContent as { path: string; mimeType: string };
    assert.equal(dirname(out.path), exportDir);
    assert.ok(existsSync(out.path));
    assert.equal(out.mimeType, "image/png");

    const bad = await client.callTool({ name: "photos_export", arguments: { id: "fake-asset-001", fileName: "../../escape" } });
    assert.equal(bad.isError, true);
    assert.equal((bad.structuredContent as { error: string }).error, "invalid");

    const missing = await client.callTool({ name: "photos_get_asset", arguments: { id: "nope" } });
    assert.equal((missing.structuredContent as { error: string }).error, "not_found");
  } finally {
    await client.close(); cleanup(); rmSync(root, { recursive: true, force: true });
  }
});

test("mcp: read-only server still exposes the (non-modifying) photos tools; denied access maps to permission_denied", { skip: SKIP }, async () => {
  const root = mkdtempSync(join(tmpdir(), "photos-mcp-"));
  const { client, cleanup } = await connect({ APPLE_MCP_READONLY: "1", APPLE_MCP_HELPER_FAKE_ACCESS: "denied" }, join(root, "out"));
  try {
    const readOnly = (await client.listTools()).tools.map((t) => t.name);
    // Read-only mode hides every write tool of the deep Photos tools.
    for (const n of ["photos_create_album", "photos_add_to_album", "photos_remove_from_album", "photos_set_favorite", "photos_import", "photos_trash"]) assert.ok(!readOnly.includes(n), n);
    for (const n of ["photos_search", "photos_view", "photos_list_albums", "photos_status"]) assert.ok(readOnly.includes(n), n);
    const r = await client.callTool({ name: "photos_search", arguments: {} });
    assert.equal(r.isError, true);
    const sc = r.structuredContent as { error: string; instruction: string };
    assert.equal(sc.error, "permission_denied");
    assert.match(sc.instruction, /Privacy & Security > Photos/);
    const st = await client.callTool({ name: "photos_status", arguments: {} });
    assert.equal((st.structuredContent as { permission: string }).permission, "denied");
  } finally {
    await client.close(); cleanup(); rmSync(root, { recursive: true, force: true });
  }
});
