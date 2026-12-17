# iWork module design

- `find.ts`: Spotlight (`mdfind`, override with APPLE_MCP_MDFIND in tests) by content type; drops non-zip single files (Spotlight types every `*.key` as Keynote, SSH keys included).
- `package.ts`: read-only access to a document, package folder or zip (own minimal zip reader; nested `Index.zip` supported; no zip64).
- `snappy.ts`: .iwa decoder. Chunk = `00` + 3-byte LE length + standard Snappy block WITH its length varint, no CRC (checked on real Pages/Keynote files).
- `protobuf.ts`, `text.ts`: ArchiveInfo framing; text from type 2001 (TSWP.StorageArchive.text, field 3) and Numbers string table from type 6005 (TST.TableDataList, listType 1). Numbers cell grid, numbers and formulas are NOT decoded (version-dependent binary tiles).
- `export.ts`: AppleScript export (launches the app). Fixed enumerators per format, paths through argv, output only in `exportDir` (default `$TMPDIR/apple-mcp-iwork-export`), never overwrites, document closed `saving no`. Gate: `apps.iwork.allowExport === true` (needs `allowExport: z.boolean().default(false)` in config.ts, otherwise zod strips it and the tool stays hidden).
- `fixture-builders.ts`: test-only encoders (snappy, protobuf, .iwa, zip).
Unverified: the AppleScript against the real apps (not run: it would open a window).
