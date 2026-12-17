import { test } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { createNativeBackend, mapError } from "../../src/native/modules/music/native.js";
import { buildModule } from "../../src/native/modules/music/index.js";
import { buildTools } from "../../src/native/modules/music/tools.js";
import * as S from "../../src/native/modules/music/scripts.js";
import { PermissionNeededError, NotFoundError } from "../../src/native/lib/errors.js";
import { isToolExposed } from "../../src/native/server.js";
import { ConfigSchema } from "../../src/native/config.js";

const NASTY = ["It's", "It\u2019s", 'say "hi"', "back\\slash", "emoji \u{1F3B5}", "'; Application('Finder').quit(); //"];
const ctx = (config = ConfigSchema.parse({})) => ({ config, appConfig: {} as Record<string, unknown>, log() {} });
const toolsFor = (backend: ReturnType<typeof createNativeBackend>) => new Map(buildTools(() => backend).map((t) => [t.name, t]));

async function withDryRun<T>(fn: () => Promise<T>): Promise<T> {
  const old = process.env.APPLE_MCP_DRY_RUN;
  process.env.APPLE_MCP_DRY_RUN = "1";
  try { return await fn(); } finally { if (old === undefined) delete process.env.APPLE_MCP_DRY_RUN; else process.env.APPLE_MCP_DRY_RUN = old; }
}

test("scripts are valid JavaScript and contain no user text", () => {
  for (const [k, v] of Object.entries(S)) {
    assert.doesNotThrow(() => new Function(v as string), k);
    assert.match(v as string, /function run\(argv\)/, k);
    for (const n of NASTY) assert.ok(!(v as string).includes(n), k);
  }
});

test("dry run of every tool: script constant, user text only in argv", async () => {
  const tools = toolsFor(createNativeBackend());
  const id = "ABCDEF0123456789";
  const calls: Record<string, Record<string, unknown>> = {
    music_now_playing: {},
    music_playback: { action: "set_volume", volume: 30 },
    music_search_library: { query: NASTY[1], field: "title" },
    music_list_playlists: {},
    music_playlist_tracks: { playlist_id: id },
    music_play: { kind: "track", id },
    music_create_playlist: { name: NASTY[2], folder: `${NASTY[3]}/${NASTY[4]}`, description: NASTY[0] },
    music_add_to_playlist: { playlist_id: id, track_ids: [id, id, "0123456789ABCDEF"] },
  };
  for (const [name, args] of Object.entries(calls)) {
    const t = tools.get(name)!;
    const parsed = (await import("zod")).z.object(t.inputSchema).parse(args);
    const res = await withDryRun(() => t.handler(parsed as never, ctx()));
    const d = res.structuredContent as { dryRun: boolean; language: string; script: string; args: string[] };
    assert.equal(d.dryRun, true, name);
    assert.equal(d.language, "JavaScript", name);
    for (const n of NASTY) assert.ok(!d.script.includes(n), `${name}: user text in script`);
    if (name !== "music_now_playing") {
      assert.equal(d.args.length, 1, name);
      JSON.parse(d.args[0]!);
    }
  }
  const res = await withDryRun(() => tools.get("music_create_playlist")!.handler({ name: NASTY[1]!, folder: "A/B" } as never, ctx()));
  const arg = JSON.parse((res.structuredContent as { args: string[] }).args[0]!);
  assert.equal(arg.name, "It\u2019s");
  assert.equal(arg.folder, "A/B");
  const dup = await withDryRun(() => tools.get("music_add_to_playlist")!.handler({ playlist_id: "ABCDEF0123456789", track_ids: ["ABCDEF0123456789", "ABCDEF0123456789"] } as never, ctx()));
  assert.deepEqual(JSON.parse((dup.structuredContent as { args: string[] }).args[0]!).trackIds, ["ABCDEF0123456789"]);
});

test("parses synthetic JSON from the runner, string or object", async () => {
  const page = { total: 300, truncated: true, tracks: [{ id: "AB12CD34", title: "It\u2019s", artist: "A", album: "B", genre: "", year: null, durationSeconds: 61.5 }] };
  const b = createNativeBackend({ run: async () => JSON.stringify(page) });
  const r = (await b.searchLibrary({ query: "x", field: "any", limit: 1, offset: 0 })) as typeof page;
  assert.equal(r.truncated, true);
  assert.equal(r.total, 300);
  const t = toolsFor(createNativeBackend({ run: async () => page }));
  const res = await t.get("music_search_library")!.handler({ query: "x", field: "any", limit: 1, offset: 0 } as never, ctx());
  assert.equal((res.structuredContent as { truncated: boolean }).truncated, true);
  assert.match((res.content[0] as { text: string }).text, /It\u2019s/);
});

test("errors: -1743, not running, timeout, not found", async () => {
  const mk = (e: Error) => createNativeBackend({ run: async () => { throw e; } });
  await assert.rejects(mk(new PermissionNeededError("Automation", "x")).nowPlaying(), (e: Error) => e instanceof PermissionNeededError && /Automation > Music/.test((e as PermissionNeededError).instruction));
  await assert.rejects(mk(new Error("execution error: Not authorized to send Apple events to Music. (-1743)")).nowPlaying(), PermissionNeededError);
  await assert.rejects(mk(new Error("osascript timed out after 60000 ms")).searchLibrary({ query: "a", field: "any", limit: 1, offset: 0 }), /did not answer in time/);
  await assert.rejects(mk(new Error("Application isn\u2019t running. (-600)")).nowPlaying(), /not running/);
  await assert.rejects(mk(new Error("execution error: Error: NOT_FOUND: playlist X (-2700)")).play({ kind: "playlist", id: "X" }), NotFoundError);
  assert.ok(mapError(new Error("boom")).message.startsWith("Music script failed"));
  await assert.rejects(createNativeBackend({ run: async () => "garbage" }).nowPlaying(), /unreadable/);
});

test("playback validation and status", async () => {
  const tools = toolsFor(createNativeBackend({ run: async () => ({}) }));
  await assert.rejects(tools.get("music_playback")!.handler({ action: "set_volume" } as never, ctx()), /volume is required/);
  const mod = buildModule({
    isRunning: async () => false, isInstalled: () => true,
    makeBackend: (_n, base) => createNativeBackend({ ...base, run: async () => ({ state: "paused", running: true, track: null, volume: 5, positionSeconds: null, shuffle: false, repeat: "off" }) }),
  });
  assert.equal((await mod.status(ConfigSchema.parse({}))).permission, "unknown");
  await mod.tools.find((t) => t.name === "music_now_playing")!.handler({} as never, ctx());
  const s = await mod.status(ConfigSchema.parse({}));
  assert.equal(s.permission, "granted");
  assert.equal(s.available, true);
  const bad = buildModule({ isRunning: async () => false, isInstalled: () => false, makeBackend: () => { throw new Error("x"); } });
  assert.equal((await bad.status(ConfigSchema.parse({}))).available, false);
  const other = buildModule();
  await assert.rejects(other.tools.find((t) => t.name === "music_now_playing")!.handler({} as never, { ...ctx(), appConfig: { backend: "other" } }), /only "native"/);
});

test("annotations and readOnly gate", () => {
  const tools = buildModule().tools;
  const cfg = ConfigSchema.parse({ readOnly: true });
  const exposed = tools.filter((t) => isToolExposed(t, cfg)).map((t) => t.name).sort();
  assert.deepEqual(exposed, ["music_list_playlists", "music_now_playing", "music_playlist_tracks", "music_search_library", "music_status"]);
  for (const t of tools) {
    for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) assert.equal(typeof t.annotations[k], "boolean", `${t.name}.${k}`);
    assert.equal(t.write, !t.annotations.readOnlyHint, t.name);
    assert.equal(t.annotations.destructiveHint, false, t.name);
    if (t.write) assert.ok(/launch the Music app in the background/.test(t.description) || t.name === "music_status");
  }
  assert.equal(tools.find((t) => t.name === "music_add_to_playlist")!.annotations.idempotentHint, true);
  assert.ok(!tools.some((t) => /delete|remove/.test(t.name)));
});
