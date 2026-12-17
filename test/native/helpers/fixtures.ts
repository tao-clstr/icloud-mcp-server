// Test helpers: build a throwaway synthetic SQLite database at runtime. No real or personal data, ever.
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface TempDb { path: string; db: DatabaseSync; cleanup(): void }

/** Create a temp SQLite file, run `schemaSql` (CREATE/INSERT statements), and return it. */
export function createTempDb(schemaSql: string): TempDb {
  const dir = mkdtempSync(join(tmpdir(), "apple-mcp-test-"));
  const path = join(dir, "fixture.sqlite");
  const db = new DatabaseSync(path);
  db.exec(schemaSql);
  return { path, db, cleanup: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}
