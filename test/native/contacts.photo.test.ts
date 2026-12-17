// Contact photos against the fake helper (APPLE_MCP_HELPER_FAKE=1): never touches real contacts or any permission.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { ConfigSchema } from "../../src/native/config.js";
import { resolveHelperPath } from "../../src/native/lib/helper.js";
import { InvalidInputError, NotFoundError } from "../../src/native/lib/errors.js";
import { createNativeBackend } from "../../src/native/modules/contacts/native.js";
import { module as contacts } from "../../src/native/modules/contacts/index.js";
import { jpegSize } from "../../src/native/modules/photos/view.js";
import { deflateSync } from "node:zlib";

const have = resolveHelperPath() !== null;
const d = have ? describe : describe.skip;
const KEYS = ["APPLE_MCP_HELPER_FAKE", "APPLE_MCP_HELPER_FAKE_STATE"];
const saved: Record<string, string | undefined> = {};
let dir = "";

beforeAll(() => {
  for (const k of KEYS) saved[k] = process.env[k];
  dir = mkdtempSync(join(tmpdir(), "apple-mcp-contact-photo-"));
  process.env.APPLE_MCP_HELPER_FAKE = "1";
  process.env.APPLE_MCP_HELPER_FAKE_STATE = join(dir, "state.json");
});
afterAll(() => {
  for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  rmSync(dir, { recursive: true, force: true });
});

function crc(buf: Buffer): number {
  let c = ~0;
  for (const b of buf) { c ^= b; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); }
  return ~c >>> 0;
}
/** Minimal valid 8x8 grey PNG. */
function tinyPng(): Buffer {
  const chunk = (t: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(t), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, c]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(8, 0); ihdr.writeUInt32BE(8, 4); ihdr[8] = 8; ihdr[9] = 0;
  const raw = Buffer.concat(Array.from({ length: 8 }, () => Buffer.concat([Buffer.from([0]), Buffer.alloc(8, 128)])));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

d("contacts photos (fake helper)", () => {
  const backend = createNativeBackend({ timeoutMs: 15000 });
  const ctx = { config: ConfigSchema.parse({}), appConfig: ConfigSchema.parse({}).apps.contacts as unknown as Record<string, unknown>, log: () => {} };
  const tool = (n: string) => contacts.tools.find((t) => t.name === n)!;
  const run = (n: string, args: Record<string, unknown>) => tool(n).handler(z.object(tool(n).inputSchema).parse(args), ctx);
  const leftovers = () => readdirSync(tmpdir()).filter((f) => f.startsWith("icloud-mcp-contact-"));

  it("returns a valid resized JPEG and removes its temporary folder", async () => {
    const before = leftovers().length;
    const p = await backend.getPhoto("fake-contact-001", { maxDimension: 64, full: true });
    const buf = Buffer.from(p.data, "base64");
    expect(jpegSize(buf)).toEqual({ width: 64, height: 64 });
    expect(p).toMatchObject({ mimeType: "image/jpeg", width: 64, height: 64, source: "full", bytes: buf.length });
    expect(leftovers().length).toBe(before);
  });

  it("defaults to the thumbnail and never upscales", async () => {
    const p = await backend.getPhoto("fake-contact-001");
    expect(p.source).toBe("thumbnail");
    expect(p.width).toBeLessThanOrEqual(512);
  });

  it("tool returns a text block and an image block, with no bytes in structured content", async () => {
    const r = await run("contacts_get_photo", { id: "fake-contact-001" });
    expect(r.content.map((c) => c.type)).toEqual(["text", "image"]);
    expect(JSON.stringify(r.structuredContent)).not.toContain("data");
    expect(r.structuredContent).toMatchObject({ id: "fake-contact-001", mimeType: "image/jpeg" });
  });

  it("not_found for a contact without photo or unknown id", async () => {
    const all = await backend.search({ name: "a" }, 100);
    const without = all.contacts.find((c) => !c.hasPhoto);
    expect(without).toBeDefined();
    await expect(backend.getPhoto(without!.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(backend.getPhoto("nope")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("exposes hasPhoto in search and get", async () => {
    const c = await backend.get("fake-contact-001");
    expect(c.hasPhoto).toBe(true);
  });

  it("tool annotations", () => {
    expect(tool("contacts_get_photo")).toMatchObject({ write: false, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } });
    expect(tool("contacts_set_photo")).toMatchObject({ write: true, annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } });
  });

  it("sets a photo from a PNG, keeps the source file, then the contact has a photo", async () => {
    const all = await backend.search({ name: "a" }, 100);
    const without = all.contacts.find((c) => !c.hasPhoto)!;
    const src = join(dir, "src.png");
    writeFileSync(src, tinyPng());
    expect(await backend.setPhoto(without.id, src)).toEqual({ id: without.id, ok: true });
    expect(existsSync(src)).toBe(true);
    expect((await backend.get(without.id)).hasPhoto).toBe(true);
    expect((await backend.getPhoto(without.id)).mimeType).toBe("image/jpeg");
  });

  it("refuses non-images, wrong extensions, relative paths, folders and missing files", async () => {
    const txt = join(dir, "fake.png");
    writeFileSync(txt, "not an image at all");
    await expect(backend.setPhoto("fake-contact-001", txt)).rejects.toBeInstanceOf(InvalidInputError);
    const doc = join(dir, "doc.txt");
    writeFileSync(doc, tinyPng());
    await expect(backend.setPhoto("fake-contact-001", doc)).rejects.toBeInstanceOf(InvalidInputError);
    await expect(backend.setPhoto("fake-contact-001", "rel.png")).rejects.toBeInstanceOf(InvalidInputError);
    mkdirSync(join(dir, "folder.png"));
    await expect(backend.setPhoto("fake-contact-001", join(dir, "folder.png"))).rejects.toBeInstanceOf(InvalidInputError);
    await expect(backend.setPhoto("fake-contact-001", join(dir, "missing.png"))).rejects.toBeInstanceOf(InvalidInputError);
    expect(existsSync(txt)).toBe(true);
  });

  it("unknown contact on setPhoto is not_found", async () => {
    const src = join(dir, "ok.png");
    writeFileSync(src, tinyPng());
    await expect(backend.setPhoto("nope", src)).rejects.toBeInstanceOf(NotFoundError);
  });
});
