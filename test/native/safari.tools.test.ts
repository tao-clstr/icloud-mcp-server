// Safari tools against synthetic Bookmarks.plist / History.db / CloudTabs.db / SafariTabs.db. Read-only module.
import { test, before, after } from "./helpers/nodeTest.js";
import assert from "node:assert/strict";
import { z } from "zod";
import { copyFileSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { ConfigSchema } from "../../src/native/config.js";
import { module as safari } from "../../src/native/modules/safari/index.js";
import { resolvePaths } from "../../src/native/modules/safari/store.js";
import { createSafariFixture, type SafariFixture } from "./fixtures/safari-fixtures.js";

let fx: SafariFixture;
before(() => { fx = createSafariFixture(); });
after(() => fx.cleanup());

const appCfg = () => ({ dbPath: fx.history, bookmarksPath: fx.bookmarks, cloudTabsPath: fx.cloudTabs, tabsPath: fx.tabs });
async function raw(name: string, args: Record<string, unknown> = {}, appConfig: Record<string, unknown> = appCfg()) {
  const tool = safari.tools.find((t) => t.name === name);
  assert.ok(tool, `tool ${name} missing`);
  const parsed = z.object(tool.inputSchema).parse(args);
  return tool.handler(parsed, { config: ConfigSchema.parse({}), appConfig, log: () => {} });
}
const call = async (name: string, args: Record<string, unknown> = {}) => (await raw(name, args)).structuredContent as Record<string, any>;

test("tool set: all read-only, four annotations, no write tool", () => {
  const names = safari.tools.map((t) => t.name).sort();
  assert.deepEqual(names, ["safari_list_bookmarks", "safari_list_icloud_tabs", "safari_list_reading_list", "safari_list_tab_groups", "safari_search_bookmarks", "safari_search_history", "safari_status", "safari_top_sites"]);
  for (const t of safari.tools) {
    assert.equal(t.write, false, t.name);
    assert.deepEqual([t.annotations.readOnlyHint, t.annotations.destructiveHint, t.annotations.idempotentHint, t.annotations.openWorldHint], [true, false, true, false], t.name);
    assert.ok(t.annotations.title, t.name);
  }
});

test("list_bookmarks: top level, folder by path/name/raw id, recursive, pagination", async () => {
  const top = await call("safari_list_bookmarks");
  assert.deepEqual(top.items.map((i: any) => `${i.title}:${i.childCount}`), ["Favorites:3", "Bookmarks Menu:1"]);
  assert.equal(top.total, 2);

  const fav = await call("safari_list_bookmarks", { folder: "Favorites" });
  assert.deepEqual(fav.items.map((i: any) => i.title), ["Alpha Site", "News", "News"]);
  assert.equal(fav.folder, "Favorites");
  assert.equal(fav.items[0].url, "https://alpha.example/");
  assert.equal(fav.items[0].folder, "Favorites");

  assert.equal((await call("safari_list_bookmarks", { folder: "bookmarksbar" })).folder, "Favorites");
  assert.equal((await call("safari_list_bookmarks", { folder: "L-BookmarksMenu" })).items[0].title, "Menu Item");

  const deep = await call("safari_list_bookmarks", { folder: "Favorites / News / Deep" });
  assert.equal(deep.items[0].title, "Deep Leaf");

  const rec = await call("safari_list_bookmarks", { folder: "Favorites", recursive: true });
  assert.deepEqual(rec.items.map((i: any) => i.title), ["Alpha Site", "News", "Daily Paper", "Deep", "Deep Leaf", "News"]);
  assert.equal(rec.items.find((i: any) => i.title === "Deep Leaf").folder, "Favorites / News / Deep");

  const p1 = await call("safari_list_bookmarks", { folder: "Favorites", recursive: true, limit: 4 });
  assert.equal(p1.items.length, 4);
  assert.equal(p1.hasMore, true);
  const p2 = await call("safari_list_bookmarks", { folder: "Favorites", recursive: true, limit: 4, offset: 4 });
  assert.deepEqual(p2.items.map((i: any) => i.title), ["Deep Leaf", "News"]);
  assert.equal(p2.hasMore, false);

  const all = await call("safari_list_bookmarks", { recursive: true });
  assert.equal(all.total, 9); // 2 top folders + 6 under Favorites + 1 menu item
});

test("list_bookmarks: ambiguous and unknown folders give clear errors", async () => {
  const amb = await raw("safari_list_bookmarks", { folder: "News" }).then(() => null, (e) => e as Error);
  assert.match(amb!.message, /ambiguous/);
  const nf = await raw("safari_list_bookmarks", { folder: "Nope" }).then(() => null, (e) => e as Error);
  assert.match(nf!.message, /No bookmarks folder matches/);
});

test("search_bookmarks: all words, folder path, reading list opt-in", async () => {
  const r = await call("safari_search_bookmarks", { query: "paper news" });
  assert.deepEqual(r.items.map((i: any) => i.title), ["Daily Paper"]);
  assert.equal((await call("safari_search_bookmarks", { query: "UNREAD" })).total, 0);
  const rl = await call("safari_search_bookmarks", { query: "unread", includeReadingList: true });
  assert.deepEqual(rl.items.map((i: any) => [i.title, i.source]), [["Fresh Unread", "readingList"]]);
  assert.equal((await call("safari_search_bookmarks", { query: "nothing-here" })).total, 0);
});

test("reading list: newest first, read flag, unreadOnly, preview truncation", async () => {
  const r = await call("safari_list_reading_list");
  assert.deepEqual(r.items.map((i: any) => [i.title, i.read]), [["Fresh Unread", false], ["Old Read", true]]);
  assert.equal(r.items[0].dateAdded, "2026-03-01T10:00:00.000Z");
  assert.equal(r.items[1].dateLastViewed, "2026-01-02T10:00:00.000Z");
  assert.equal(r.items[1].preview.length, 300);
  assert.equal(r.items[1].previewTruncated, true);
  assert.equal(r.items[0].previewTruncated, undefined);
  const un = await call("safari_list_reading_list", { unreadOnly: true });
  assert.deepEqual(un.items.map((i: any) => i.title), ["Fresh Unread"]);
  assert.equal((await call("safari_list_reading_list", { query: "short" })).total, 1);
  assert.equal((await call("safari_list_reading_list", { maxPreviewChars: 10 })).items[1].preview.length, 10);
  assert.equal((await call("safari_list_reading_list", { limit: 1 })).hasMore, true);
});

test("search_history: recents, text, dates, domain, unique, pagination, bounds", async () => {
  const recent = await call("safari_search_history");
  assert.equal(recent.total, 8);
  assert.equal(recent.items[0].title, "Gamma");
  assert.equal(recent.items[0].domain, "gamma.example");
  const times = recent.items.map((i: any) => i.visitedAt);
  assert.deepEqual(times, [...times].sort().reverse());
  assert.equal(recent.items.find((i: any) => i.title === "Alpha One v3").loadSuccessful, false);
  assert.equal(recent.items.find((i: any) => i.url.includes("page1")).totalVisitCount, 3);

  assert.equal((await call("safari_search_history", { query: "alpha one" })).total, 3);
  assert.equal((await call("safari_search_history", { query: "guide" })).total, 1); // URL match
  assert.equal((await call("safari_search_history", { query: "100%" })).total, 0); // LIKE wildcards escaped
  assert.equal((await call("safari_search_history", { query: "a_b" })).total, 2);
  assert.equal((await call("safari_search_history", { query: "%" })).total, 2); // literal % in one URL (2 visits) only

  const ranged = await call("safari_search_history", { since: "2026-12-12", until: "2026-12-15" });
  assert.deepEqual(ranged.items.map((i: any) => i.title).sort(), ["Alpha Guide", "Alpha One v2", "Alpha One v3"]);

  const dom = await call("safari_search_history", { domain: "alpha.example" });
  assert.equal(dom.total, 4); // www.alpha.example (3) + docs.alpha.example (1); notalpha.example excluded
  assert.ok(dom.items.every((i: any) => /alpha\.example$/.test(i.domain) && !i.domain.startsWith("not")));
  assert.equal((await call("safari_search_history", { domain: "https://WWW.Alpha.example/x" })).total, 4);
  assert.equal((await call("safari_search_history", { domain: "beta.example" })).total, 2); // port ignored
  assert.equal((await call("safari_search_history", { domain: "lpha.example" })).total, 0); // partial label does not match
  assert.equal((await call("safari_search_history", { domain: "example" })).total, 8); // a suffix on a label boundary does

  const uniq = await call("safari_search_history", { uniqueUrls: true });
  assert.equal(uniq.total, 5);
  const a = uniq.items.find((i: any) => i.url.includes("page1"));
  assert.equal(a.matchingVisits, 3);
  assert.equal(a.title, "Alpha One v3"); // title of the latest visit
  assert.equal(a.visitedAt, "2026-12-14T10:00:00.000Z");

  const p1 = await call("safari_search_history", { limit: 3 });
  const p2 = await call("safari_search_history", { limit: 3, offset: 3 });
  assert.equal(p1.hasMore, true);
  assert.equal(new Set([...p1.items, ...p2.items].map((i: any) => i.visitedAt)).size, 6);

  const tool = safari.tools.find((t) => t.name === "safari_search_history")!;
  assert.throws(() => z.object(tool.inputSchema).parse({ limit: 201 }));
  assert.throws(() => z.object(tool.inputSchema).parse({ limit: 0 }));
});

test("search_history: bad date is a clear error", async () => {
  const err = await raw("safari_search_history", { since: "not-a-date" }).then(() => null, (e) => e as Error);
  assert.match(err!.message, /Invalid ISO 8601/);
});

test("top_sites: www folded, ordered by visits", async () => {
  const r = await call("safari_top_sites", { since: "2026-01-01" });
  assert.deepEqual(r.items.slice(0, 2).map((i: any) => [i.domain, i.visits]), [["alpha.example", 3], ["beta.example", 2]]);
  assert.deepEqual(r.items.map((i: any) => i.domain).sort(), ["alpha.example", "beta.example", "docs.alpha.example", "gamma.example", "notalpha.example"]);
});

test("top_sites: since/until narrow the period; days default", async () => {
  const r = await call("safari_top_sites", { since: "2026-12-11", until: "2026-12-13", limit: 5 });
  assert.deepEqual(r.items.map((i: any) => i.domain).sort(), ["alpha.example", "beta.example"]);
  assert.equal(r.items.find((i: any) => i.domain === "alpha.example").distinctPages, 1);
  const none = await call("safari_top_sites", { since: "2030-01-01" });
  assert.equal(none.items.length, 0);
});

test("icloud tabs: devices by recency, tabs by last viewed, device filter, pagination", async () => {
  const r = await call("safari_list_icloud_tabs");
  assert.deepEqual(r.devices.map((d: any) => [d.name, d.type, d.tabCount]), [["Test Phone", "iPhone", 2], ["Test Pad", "iPad", 1]]);
  assert.equal(r.totalTabs, 3);
  assert.deepEqual(r.tabs.map((t: any) => t.title), ["Phone New", "Phone Old", "Pad Tab"]);
  assert.equal(r.tabs[0].pinned, true);
  assert.equal(r.tabs[2].lastViewedAt, null);
  const f = await call("safari_list_icloud_tabs", { device: "PAD" });
  assert.deepEqual(f.tabs.map((t: any) => t.title), ["Pad Tab"]);
  const only = await call("safari_list_icloud_tabs", { includeTabs: false });
  assert.equal(only.tabs.length, 0);
  assert.equal(only.devices.length, 2);
  const pg = await call("safari_list_icloud_tabs", { limit: 2 });
  assert.equal(pg.hasMore, true);
});

test("tab groups: only folders directly holding tabs with URL; deleted/hidden/empty excluded", async () => {
  const r = await call("safari_list_tab_groups");
  assert.equal(r.total, 1);
  assert.equal(r.items[0].title, "Work Group");
  assert.equal(r.items[0].tabCount, 2);
  assert.deepEqual(r.items[0].tabs.map((t: any) => t.title), ["Tab A", "Tab B"]);
  const noTabs = await call("safari_list_tab_groups", { includeTabs: false });
  assert.deepEqual(noTabs.items[0].tabs, []);
  assert.equal((await call("safari_list_tab_groups", { maxTabsPerGroup: 1 })).items[0].tabs.length, 1);
});

test("the module never modifies its source files", async () => {
  const files = [fx.bookmarks, fx.history, fx.cloudTabs, fx.tabs];
  const before = files.map((f) => [statSync(f).mtimeMs, readFileSync(f).toString("base64")]);
  for (const n of ["safari_list_bookmarks", "safari_list_reading_list", "safari_search_history", "safari_top_sites", "safari_list_icloud_tabs", "safari_list_tab_groups"]) await raw(n, n === "safari_top_sites" ? { days: 3650 } : {});
  const after = files.map((f) => [statSync(f).mtimeMs, readFileSync(f).toString("base64")]);
  assert.deepEqual(after, before);
});

test("missing files and permission-style failures give actionable errors", async () => {
  const missing = { dbPath: join(fx.dir, "nope.db"), bookmarksPath: join(fx.dir, "nope.plist"), cloudTabsPath: join(fx.dir, "nope2.db"), tabsPath: join(fx.dir, "nope3.db") };
  for (const n of ["safari_list_bookmarks", "safari_search_history", "safari_list_icloud_tabs", "safari_list_tab_groups"]) {
    const err = await raw(n, {}, missing).then(() => null, (e) => e as Error);
    assert.ok(err, n);
    assert.match(err.message, /not found/i);
  }
  // A non-plist file at the plist path is rejected, not misparsed.
  const bogus = join(fx.dir, "bogus.plist");
  copyFileSync(fx.history, bogus);
  const err = await raw("safari_list_bookmarks", {}, { ...appCfg(), bookmarksPath: bogus }).then(() => null, (e) => e as Error);
  assert.match(err!.message, /not a binary property list/);
  // A SafariTabs.db with another schema is refused with a message, not guessed at.
  const wrong = await raw("safari_list_tab_groups", {}, { ...appCfg(), tabsPath: fx.history }).then(() => null, (e) => e as Error);
  assert.ok(wrong);
});

test("status is passive and reports each source", async () => {
  // config.ts does not (yet) declare the Safari path fields, so inject them after parsing.
  const withSafari = (o: Record<string, unknown>) => { const c = ConfigSchema.parse({}); return { ...c, apps: { ...c.apps, safari: { ...c.apps.safari, ...o } } } as typeof c; };
  const s = await safari.status(withSafari(appCfg()));
  assert.equal(s.available, true);
  assert.match(s.detail, /bookmarks\/Reading List: ok, history: ok, iCloud tabs: ok, tab groups: ok/);
  const none = await safari.status(withSafari({ dbPath: "/nonexistent/h.db", bookmarksPath: "/nonexistent/b", cloudTabsPath: "/nonexistent/c", tabsPath: "/nonexistent/t" }));
  assert.equal(none.available, false);
});

test("resolvePaths: config beats env beats defaults", () => {
  const p = resolvePaths({ dbPath: "/x/h.db" }, "/nonexistent-home");
  assert.equal(p.history, "/x/h.db");
  assert.match(p.cloudTabs, /Containers\/com\.apple\.Safari\/Data\/Library\/Safari\/CloudTabs\.db$/);
  assert.match(p.bookmarks, /Library\/Safari\/Bookmarks\.plist$/);
});
