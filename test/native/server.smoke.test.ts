// Smoke test: spawn the built server over stdio, run initialize + tools/list, check the 8 *_status tools.
import { test } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const APPS = ["messages", "notes", "reminders", "calendar", "contacts", "photos", "music", "mail"];

async function connect(env: Record<string, string> = {}): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", "test/native/helpers/stdio-server.ts"],
    env: { ...(process.env as Record<string, string>), APPLE_MCP_CONFIG: "/nonexistent/config.json", ...env },
    stderr: "ignore",
  });
  const client = new Client({ name: "smoke", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

test("tools/list returns the 8 status tools with all four annotations", async () => {
  const client = await connect();
  try {
    const { tools } = await client.listTools();
    for (const app of APPS) {
      const t = tools.find((x) => x.name === `${app}_status`);
      assert.ok(t, `missing ${app}_status`);
      for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) {
        assert.equal(typeof t.annotations?.[k], "boolean", `${app}_status annotation ${k}`);
      }
    }
  } finally { await client.close(); }
});

test("APPLE_MCP_APPS whitelist limits registered modules", async () => {
  const client = await connect({ APPLE_MCP_APPS: "notes,music" });
  try {
    const names = (await client.listTools()).tools.map((t) => t.name);
    assert.deepEqual(names.filter((n) => n.endsWith("_status")).sort(), ["music_status", "notes_status"]);
    assert.ok(names.every((n) => n.startsWith("music_") || n.startsWith("notes_")), "only music and notes tools are registered");
    assert.ok(names.length > 2);
  } finally { await client.close(); }
});

test("calling a status tool returns structured content", async () => {
  const client = await connect();
  try {
    const res = await client.callTool({ name: "notes_status", arguments: {} });
    assert.equal(res.isError ?? false, false);
    assert.equal((res.structuredContent as { app: string }).app, "notes");
  } finally { await client.close(); }
});
