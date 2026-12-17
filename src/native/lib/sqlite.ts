// Read-only access to macOS SQLite databases using the built-in node:sqlite (no native dependency).
import { DatabaseSync } from "node:sqlite";
import { PermissionNeededError } from "./errors.js";

export type { DatabaseSync };
type SqlValue = string | number | bigint | null | Uint8Array;

const FDA_FIX = "Grant Full Disk Access to the terminal or app running this server: System Settings > Privacy & Security > Full Disk Access.";

/** Open a database read-only. WAL files are read transparently. Maps EACCES/EPERM to PermissionNeededError. */
export function openReadOnly(path: string, app = "database"): DatabaseSync {
  try {
    const db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA query_only = 1;");
    // Force an actual read so a TCC denial surfaces now rather than at the first query.
    db.prepare("SELECT 1 FROM sqlite_master LIMIT 1").get();
    return db;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const code = (err as { code?: string }).code;
    if (code === "EACCES" || code === "EPERM" || /not permitted|permission denied|authorization denied/i.test(msg)) {
      throw new PermissionNeededError("Full Disk Access", FDA_FIX, `Cannot read the ${app} database: ${msg}. ${FDA_FIX}`);
    }
    throw err;
  }
}

export interface QueryOptions {
  /** Return every INTEGER column as bigint. */
  readBigInts?: boolean;
  /**
   * Return INTEGER columns as number when they fit in 53 bits and as bigint otherwise (for example Apple
   * nanosecond timestamps around 8e17). Without either option, an integer above 2^53 makes node:sqlite throw ERR_OUT_OF_RANGE.
   */
  safeIntegers?: boolean;
}

/** Run a parameterised SELECT and return typed rows. Never interpolate user input into `sql`. */
export function query<T = Record<string, unknown>>(db: DatabaseSync, sql: string, params: SqlValue[] = [], opts: QueryOptions = {}): T[] {
  const stmt = db.prepare(sql);
  const wide = opts.readBigInts === true || opts.safeIntegers === true;
  if (wide) stmt.setReadBigInts(true);
  // node:sqlite returns null-prototype rows; copy them into plain objects.
  return stmt.all(...params).map((r) => {
    const row: Record<string, unknown> = { ...r };
    if (opts.safeIntegers && !opts.readBigInts) {
      for (const k of Object.keys(row)) {
        const v = row[k];
        if (typeof v === "bigint" && v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER)) row[k] = Number(v);
      }
    }
    return row;
  }) as T[];
}
