// Synthetic Safari data for the tests: a binary Bookmarks.plist (built with plutil from an XML plist), and SQLite files
// with the real table layouts of History.db, CloudTabs.db and SafariTabs.db. Everything is made up at run time.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type P = null | boolean | number | string | Date | Uint8Array | P[] | { [k: string]: P };
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
export function toXml(v: P): string {
  if (typeof v === "boolean") return v ? "<true/>" : "<false/>";
  if (typeof v === "number") return Number.isInteger(v) ? `<integer>${v}</integer>` : `<real>${v}</real>`;
  if (typeof v === "string") return `<string>${esc(v)}</string>`;
  if (v instanceof Date) return `<date>${v.toISOString().replace(/\.\d+Z$/, "Z")}</date>`;
  if (v instanceof Uint8Array) return `<data>${Buffer.from(v).toString("base64")}</data>`;
  if (Array.isArray(v)) return `<array>${v.map(toXml).join("")}</array>`;
  if (v && typeof v === "object") return `<dict>${Object.entries(v).map(([k, x]) => `<key>${esc(k)}</key>${toXml(x)}`).join("")}</dict>`;
  throw new Error("unsupported");
}
export function writeBinaryPlist(path: string, v: P): void {
  const xml = `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0">${toXml(v)}</plist>`;
  writeFileSync(path, xml);
  execFileSync("/usr/bin/plutil", ["-convert", "binary1", path]);
}

const leaf = (title: string, url: string): P => ({ WebBookmarkType: "WebBookmarkTypeLeaf", WebBookmarkUUID: `U-${title}`, URLString: url, URIDictionary: { title } });
const list = (title: string, children: P[]): P => ({ WebBookmarkType: "WebBookmarkTypeList", WebBookmarkUUID: `L-${title}`, Title: title, Children: children });

export const BOOKMARKS: P = {
  WebBookmarkType: "WebBookmarkTypeList",
  WebBookmarkFileVersion: 1,
  Title: "",
  Children: [
    { WebBookmarkType: "WebBookmarkTypeProxy", Title: "History", WebBookmarkIdentifier: "History", WebBookmarkUUID: "PROXY" },
    list("BookmarksBar", [leaf("Alpha Site", "https://alpha.example/"), list("News", [leaf("Daily Paper", "https://paper.example/today"), list("Deep", [leaf("Deep Leaf", "https://deep.example/")])]), list("News", [])]),
    list("BookmarksMenu", [leaf("Menu Item", "https://menu.example/")]),
    {
      ...(list("com.apple.ReadingList", [
        { ...(leaf("Old Read", "https://old.example/a") as object), ReadingList: { DateAdded: new Date("2026-01-01T10:00:00Z"), DateLastViewed: new Date("2026-01-02T10:00:00Z"), PreviewText: "x".repeat(500) } },
        { ...(leaf("Fresh Unread", "https://fresh.example/b") as object), ReadingList: { DateAdded: new Date("2026-03-01T10:00:00Z"), PreviewText: "short preview" } },
      ]) as object),
      ShouldOmitFromUI: true,
    } as P,
  ],
};

export interface SafariFixture {
  dir: string;
  bookmarks: string;
  history: string;
  cloudTabs: string;
  tabs: string;
  cleanup(): void;
}

const APPLE_EPOCH = 978307200;
export const appleSecs = (iso: string) => new Date(iso).getTime() / 1000 - APPLE_EPOCH;

export function createSafariFixture(): SafariFixture {
  const dir = mkdtempSync(join(tmpdir(), "safari-fixture-"));
  const bookmarks = join(dir, "Bookmarks.plist");
  writeBinaryPlist(bookmarks, BOOKMARKS);

  const history = join(dir, "History.db");
  const h = new DatabaseSync(history);
  h.exec(`
    CREATE TABLE history_items (id INTEGER PRIMARY KEY AUTOINCREMENT,url TEXT NOT NULL UNIQUE,domain_expansion TEXT NULL,visit_count INTEGER NOT NULL,daily_visit_counts BLOB NOT NULL,weekly_visit_counts BLOB NULL,autocomplete_triggers BLOB NULL,should_recompute_derived_visit_counts INTEGER NOT NULL,visit_count_score INTEGER NOT NULL,status_code INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE history_visits (id INTEGER PRIMARY KEY AUTOINCREMENT,history_item INTEGER NOT NULL REFERENCES history_items(id) ON DELETE CASCADE,visit_time REAL NOT NULL,title TEXT NULL,load_successful BOOLEAN NOT NULL DEFAULT 1,http_non_get BOOLEAN NOT NULL DEFAULT 0,synthesized BOOLEAN NOT NULL DEFAULT 0,redirect_source INTEGER NULL UNIQUE REFERENCES history_visits(id) ON DELETE CASCADE,redirect_destination INTEGER NULL UNIQUE REFERENCES history_visits(id) ON DELETE CASCADE,origin INTEGER NOT NULL DEFAULT 0,generation INTEGER NOT NULL DEFAULT 0,attributes INTEGER NOT NULL DEFAULT 0,score INTEGER NOT NULL DEFAULT 0);
  `);
  const item = h.prepare("INSERT INTO history_items (url, visit_count, daily_visit_counts, should_recompute_derived_visit_counts, visit_count_score) VALUES (?, ?, x'00', 0, 0)");
  const visit = h.prepare("INSERT INTO history_visits (history_item, visit_time, title, load_successful) VALUES (?, ?, ?, ?)");
  const items: [string, number][] = [
    ["https://www.alpha.example/page1", 3],
    ["https://docs.alpha.example/guide?x=1", 1],
    ["https://beta.example:8443/a_b%c", 2],
    ["https://notalpha.example/", 1],
    ["https://gamma.example/#frag", 1],
  ];
  items.forEach(([u, c]) => item.run(u, c));
  visit.run(1, appleSecs("2026-12-10T10:00:00Z"), "Alpha One", 1);
  visit.run(1, appleSecs("2026-12-12T10:00:00Z"), "Alpha One v2", 1);
  visit.run(1, appleSecs("2026-12-14T10:00:00Z"), "Alpha One v3", 0);
  visit.run(2, appleSecs("2026-12-13T09:00:00Z"), "Alpha Guide", 1);
  visit.run(3, appleSecs("2026-12-11T09:00:00Z"), "Beta Underscore", 1);
  visit.run(3, appleSecs("2026-11-01T09:00:00Z"), null, 1);
  visit.run(4, appleSecs("2026-12-15T09:00:00Z"), "Not Alpha", 1);
  visit.run(5, appleSecs("2026-12-16T09:00:00Z"), "Gamma", 1);
  h.close();

  const cloudTabs = join(dir, "CloudTabs.db");
  const c = new DatabaseSync(cloudTabs);
  c.exec(`
    CREATE TABLE cloud_tab_devices (device_uuid TEXT PRIMARY KEY NOT NULL,system_fields BLOB NOT NULL,device_name TEXT,device_type_identifier TEXT,has_duplicate_device_name BOOLEAN DEFAULT 0,is_ephemeral_device BOOLEAN DEFAULT 0,last_modified REAL NOT NULL);
    CREATE TABLE cloud_tabs (tab_uuid TEXT PRIMARY KEY NOT NULL,system_fields BLOB NOT NULL,device_uuid TEXT NOT NULL,position BLOB NOT NULL,title TEXT,url TEXT NOT NULL,is_showing_reader BOOLEAN DEFAULT 0,is_pinned BOOLEAN DEFAULT 0,reader_scroll_position_page_index INTEGER,scene_id TEXT,last_viewed_time REAL DEFAULT 0,FOREIGN KEY(device_uuid) REFERENCES cloud_tab_devices(device_uuid) ON DELETE CASCADE);
  `);
  const dev = c.prepare("INSERT INTO cloud_tab_devices (device_uuid, system_fields, device_name, device_type_identifier, last_modified) VALUES (?, x'00', ?, ?, ?)");
  dev.run("D1", "Test Phone", "iPhone", appleSecs("2026-12-16T00:00:00Z"));
  dev.run("D2", "Test Pad", "iPad", appleSecs("2026-12-01T00:00:00Z"));
  const tab = c.prepare("INSERT INTO cloud_tabs (tab_uuid, system_fields, device_uuid, position, title, url, is_pinned, last_viewed_time) VALUES (?, x'00', ?, x'01', ?, ?, ?, ?)");
  tab.run("T1", "D1", "Phone Old", "https://p.example/1", 0, appleSecs("2026-12-10T00:00:00Z"));
  tab.run("T2", "D1", "Phone New", "https://p.example/2", 1, appleSecs("2026-12-15T00:00:00Z"));
  tab.run("T3", "D2", "Pad Tab", "https://q.example/", 0, 0);
  c.close();

  const tabs = join(dir, "SafariTabs.db");
  const t = new DatabaseSync(tabs);
  t.exec(`CREATE TABLE bookmarks (id INTEGER PRIMARY KEY AUTOINCREMENT,special_id INTEGER DEFAULT 0,parent INTEGER, type INTEGER,title TEXT,url TEXT COLLATE NOCASE,num_children INTEGER DEFAULT 0,editable INTEGER DEFAULT 1,deletable INTEGER DEFAULT 1,hidden INTEGER DEFAULT 0,hidden_ancestor_count INTEGER DEFAULT 0,order_index INTEGER NOT NULL,deleted INTEGER DEFAULT 0,subtype INTEGER);`);
  const row = t.prepare("INSERT INTO bookmarks (id, parent, type, title, url, hidden, order_index, deleted, subtype) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  row.run(0, null, 1, "", null, 0, 0, 0, 0); // root
  row.run(1, 0, 1, "Work Group", "", 0, 1, 0, 1); // group with 2 tabs + 1 deleted + 1 empty
  row.run(2, 1, 0, "Tab A", "https://a.example/", 0, 1, 0, 0);
  row.run(3, 1, 0, "Tab B", "https://b.example/", 0, 2, 0, 0);
  row.run(4, 1, 0, "Gone", "https://gone.example/", 0, 3, 1, 0);
  row.run(5, 1, 0, null, "", 0, 4, 0, 0);
  row.run(6, 0, 1, "Empty Group", "", 0, 2, 0, 1); // no tabs: not reported
  row.run(7, 0, 1, "Hidden Group", "", 1, 3, 0, 1);
  row.run(8, 7, 0, "Hidden Tab", "https://hidden.example/", 0, 1, 0, 0);
  t.close();

  return { dir, bookmarks, history, cloudTabs, tabs, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
