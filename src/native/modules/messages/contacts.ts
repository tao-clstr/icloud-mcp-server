// Read-only name resolution from the macOS AddressBook databases (root + every Sources/*/ account).
// Never launches Contacts and never writes. When access is denied the resolver is simply empty.
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface ContactEntry { name: string; addresses: string[] }

/** Normalise a phone number (last 10 digits, "p:" prefix) or an email ("e:" prefix) to a lookup key. */
export function addressKey(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  if (s.includes("@")) return `e:${s.toLowerCase()}`;
  const digits = s.replace(/\D+/g, "");
  if (!digits) return null;
  return `p:${digits.length >= 10 ? digits.slice(-10) : digits}`;
}

export function defaultAddressBookDir(): string {
  return join(homedir(), "Library", "Application Support", "AddressBook");
}

/** Database files in deterministic priority order: the root database first, then Sources/* sorted by directory name. */
export function addressBookFiles(dir: string): string[] {
  const files: string[] = [];
  const root = join(dir, "AddressBook-v22.abcddb");
  if (existsSync(root)) files.push(root);
  try {
    for (const d of readdirSync(join(dir, "Sources")).sort()) {
      const f = join(dir, "Sources", d, "AddressBook-v22.abcddb");
      if (existsSync(f)) files.push(f);
    }
  } catch { /* no Sources directory or access denied */ }
  return files;
}

export class ContactResolver {
  private byKey = new Map<string, string>();
  private entries: ContactEntry[] = [];
  private loadedAt = 0;
  /** True when at least one AddressBook database could be read. */
  available = false;

  constructor(private readonly dir: string = defaultAddressBookDir(), private readonly ttlMs = 60_000) {}

  load(): void {
    if (this.loadedAt && Date.now() - this.loadedAt < this.ttlMs) return;
    this.byKey = new Map();
    this.entries = [];
    this.available = false;
    for (const file of addressBookFiles(this.dir)) {
      try { this.loadFile(file); this.available = true; } catch { /* denied or unexpected schema: skip this source */ }
    }
    this.loadedAt = Date.now();
  }

  private loadFile(file: string): void {
    const db = new DatabaseSync(file, { readOnly: true, timeout: 3000 });
    try {
      db.exec("PRAGMA query_only = 1;");
      const cols = (t: string) => new Set((db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name));
      const owner = (t: string) => { const c = cols(t); return c.has("ZOWNER") ? (c.has("Z22_OWNER") ? "COALESCE(ZOWNER, Z22_OWNER)" : "ZOWNER") : "Z22_OWNER"; };
      const rec = db.prepare("SELECT Z_PK AS pk, ZFIRSTNAME AS f, ZLASTNAME AS l, ZNICKNAME AS n, ZORGANIZATION AS o FROM ZABCDRECORD ORDER BY Z_PK").all() as { pk: number; f: string | null; l: string | null; n: string | null; o: string | null }[];
      const phones = db.prepare(`SELECT ${owner("ZABCDPHONENUMBER")} AS owner, ZFULLNUMBER AS v FROM ZABCDPHONENUMBER ORDER BY ZORDERINGINDEX, Z_PK`).all() as { owner: number; v: string | null }[];
      const emails = db.prepare(`SELECT ${owner("ZABCDEMAILADDRESS")} AS owner, ZADDRESS AS v FROM ZABCDEMAILADDRESS ORDER BY ZORDERINGINDEX, Z_PK`).all() as { owner: number; v: string | null }[];
      const addrs = new Map<number, string[]>();
      for (const r of [...phones, ...emails]) {
        if (!r.v) continue;
        const list = addrs.get(r.owner) ?? [];
        list.push(r.v);
        addrs.set(r.owner, list);
      }
      for (const r of rec) {
        const name = [r.f, r.l].filter(Boolean).join(" ").trim() || (r.n ?? "").trim() || (r.o ?? "").trim();
        const list = addrs.get(r.pk);
        if (!name || !list || list.length === 0) continue;
        this.entries.push({ name, addresses: list });
        for (const a of list) {
          const k = addressKey(a);
          if (k && !this.byKey.has(k)) this.byKey.set(k, name); // first source / lowest pk wins
        }
      }
    } finally { db.close(); }
  }

  /** Contact name for a raw phone number or email, or null. */
  lookup(address: string | null | undefined): string | null {
    if (!address) return null;
    this.load();
    const k = addressKey(address);
    return k ? this.byKey.get(k) ?? null : null;
  }

  /** Contacts whose name contains the query (case and accent insensitive), sorted by name. */
  findByName(query: string): ContactEntry[] {
    this.load();
    const q = fold(query);
    if (!q) return [];
    const seen = new Set<string>();
    const out: ContactEntry[] = [];
    for (const e of this.entries) {
      if (!fold(e.name).includes(q)) continue;
      const id = `${e.name}|${e.addresses.join(",")}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(e);
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }
}

/** Lowercase and strip accents for matching. */
export function fold(s: string): string {
  return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
}
