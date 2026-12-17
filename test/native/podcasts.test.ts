// Podcasts: tools against a synthetic MTLibrary.sqlite (real column names, no real data).
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { ConfigSchema } from "../../src/native/config.js";
import { module as podcasts } from "../../src/native/modules/podcasts/index.js";

let dir: string;
let full: string;
let minimal: string;
const T0 = 700000000; // Apple seconds

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "podcasts-test-"));
  full = join(dir, "MTLibrary.sqlite");
  const db = new DatabaseSync(full);
  db.exec(`
    CREATE TABLE ZMTPODCAST (Z_PK INTEGER PRIMARY KEY, ZSUBSCRIBED INTEGER, ZLASTDATEPLAYED TIMESTAMP, ZAUTHOR VARCHAR, ZFEEDURL VARCHAR, ZTITLE VARCHAR, ZUUID VARCHAR);
    CREATE TABLE ZMTEPISODE (Z_PK INTEGER PRIMARY KEY, ZBYTESIZE INTEGER, ZEPISODENUMBER INTEGER, ZFEEDDELETED INTEGER, ZHASBEENPLAYED INTEGER, ZISHIDDEN INTEGER,
      ZLISTENNOWEPISODE INTEGER, ZPLAYSTATE INTEGER, ZSAVED INTEGER, ZSEASONNUMBER INTEGER, ZPODCAST INTEGER, ZDURATION FLOAT, ZLASTDATEPLAYED TIMESTAMP,
      ZPLAYHEAD FLOAT, ZPUBDATE TIMESTAMP, ZUPNEXTADDEDDATE TIMESTAMP, ZUPNEXTSCORE FLOAT, ZASSETURL VARCHAR, ZDOWNLOADPATH VARCHAR, ZITEMDESCRIPTION VARCHAR,
      ZITEMDESCRIPTIONWITHOUTHTML VARCHAR, ZPODCASTUUID VARCHAR, ZTITLE VARCHAR, ZUUID VARCHAR, ZWEBPAGEURL VARCHAR);
    INSERT INTO ZMTPODCAST VALUES (1,1,${T0 + 500},'Author A','https://feed.test/a','Alpha Show','show-a');
    INSERT INTO ZMTPODCAST VALUES (2,1,NULL,'Author B','https://feed.test/b','Beta Show','show-b');
    INSERT INTO ZMTPODCAST VALUES (3,0,NULL,'Author C','https://feed.test/c','Gamma Old','show-c');
    -- pk,bytes,epnum,feeddel,played,hidden,listennow,playstate,saved,season,podcast,dur,lastplayed,playhead,pub,upnextdate,upnextscore,asset,path,descr,descrPlain,poduuid,title,uuid,web
    INSERT INTO ZMTEPISODE VALUES (1,1000,1,0,1,0,0,1,0,1,1,3600,${T0 + 10},3600,${T0 + 100},NULL,NULL,'file:///x/1.mp3',NULL,'<p>Intro html</p>','Intro plain about cooking',NULL,'Ep one cooking','ep-1','https://web.test/1');
    INSERT INTO ZMTEPISODE VALUES (2,2000,2,0,0,0,0,0,1,1,1,1800,NULL,900,${T0 + 200},${T0 + 300},2.0,NULL,NULL,'x','Second about gardening',NULL,'Ep two gardening','ep-2',NULL);
    INSERT INTO ZMTEPISODE VALUES (3,3000,3,0,0,0,0,0,0,1,1,1200,NULL,0,${T0 + 300},${T0 + 250},1.0,NULL,'/dl/3.mp3',NULL,'Third',NULL,'Ep three','ep-3',NULL);
    INSERT INTO ZMTEPISODE VALUES (4,4000,1,0,0,0,0,0,0,1,2,600,NULL,0,${T0 + 400},NULL,NULL,NULL,NULL,NULL,'Beta ep',NULL,'Beta ep one','ep-4',NULL);
    INSERT INTO ZMTEPISODE VALUES (5,5000,1,1,0,0,0,0,0,1,1,600,NULL,0,${T0 + 500},NULL,NULL,NULL,NULL,NULL,'deleted',NULL,'Deleted ep','ep-5',NULL);
    INSERT INTO ZMTEPISODE VALUES (6,6000,1,0,0,0,0,0,0,1,3,600,NULL,0,${T0 + 600},NULL,NULL,NULL,NULL,NULL,'Old show ep cooking',NULL,'Unfollowed ep','ep-6',NULL);
    INSERT INTO ZMTEPISODE VALUES (7,7000,1,0,0,1,0,0,0,1,1,600,NULL,0,${T0 + 700},NULL,NULL,NULL,NULL,NULL,'hidden',NULL,'Hidden ep','ep-7',NULL);
  `);
  db.close();
  // Older/minimal schema: missing most optional columns.
  minimal = join(dir, "Min.sqlite");
  const m = new DatabaseSync(minimal);
  m.exec(`
    CREATE TABLE ZMTPODCAST (Z_PK INTEGER PRIMARY KEY, ZTITLE VARCHAR, ZUUID VARCHAR);
    CREATE TABLE ZMTEPISODE (Z_PK INTEGER PRIMARY KEY, ZPODCAST INTEGER, ZTITLE VARCHAR, ZPLAYSTATE INTEGER, ZLISTENNOWEPISODE INTEGER);
    INSERT INTO ZMTPODCAST VALUES (1,'Min show','m1');
    INSERT INTO ZMTEPISODE VALUES (1,1,'Min ep',0,1);
    INSERT INTO ZMTEPISODE VALUES (2,1,'Min ep 2',1,0);
  `);
  m.close();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function call(name: string, args: Record<string, unknown> = {}, dbPath = full) {
  const tool = podcasts.tools.find((t) => t.name === name);
  if (!tool) throw new Error(`tool ${name} missing`);
  const parsed = z.object(tool.inputSchema).parse(args);
  const res = await tool.handler(parsed, { config: ConfigSchema.parse({}), appConfig: { dbPath }, log: () => {} });
  return { res, data: res.structuredContent as Record<string, any> };
}

describe("podcasts", () => {
  test("tool set is read-only with all four annotations", () => {
    expect(podcasts.tools.map((t) => t.name).sort()).toEqual(["podcasts_get_episode", "podcasts_get_queue", "podcasts_list_episodes", "podcasts_list_shows", "podcasts_search", "podcasts_status"]);
    for (const t of podcasts.tools) {
      expect(t.write).toBe(false);
      expect(t.annotations.readOnlyHint).toBe(true);
      expect(t.annotations.destructiveHint).toBe(false);
      expect(t.annotations.idempotentHint).toBe(true);
      expect(typeof t.annotations.openWorldHint).toBe("boolean");
    }
  });

  test("list_shows: followed only by default, counts exclude deleted/hidden", async () => {
    const { data } = await call("podcasts_list_shows");
    expect(data.shows.map((s: any) => s.id)).toEqual(["show-a", "show-b"]);
    const a = data.shows[0];
    expect(a).toMatchObject({ title: "Alpha Show", author: "Author A", feedUrl: "https://feed.test/a", subscribed: true, episodeCount: 3, unplayedCount: 2, downloadedCount: 2 });
    expect(a.lastPublished).toBe(new Date((T0 + 978307200 + 300) * 1000).toISOString());
    const all = await call("podcasts_list_shows", { includeUnfollowed: true });
    expect(all.data.shows).toHaveLength(3);
    const page = await call("podcasts_list_shows", { limit: 1 });
    expect(page.data.hasMore).toBe(true);
  });

  test("list_episodes: order, flags, progress", async () => {
    const { data } = await call("podcasts_list_episodes", { showId: "show-a" });
    expect(data.episodes.map((e: any) => e.id)).toEqual(["ep-3", "ep-2", "ep-1"]);
    const [e3, e2, e1] = data.episodes;
    expect(e1).toMatchObject({ played: true, downloaded: true, progress: 1, inProgress: false, durationSeconds: 3600 });
    expect(e2).toMatchObject({ played: false, downloaded: false, saved: true, progress: 0.5, inProgress: true, playheadSeconds: 900 });
    expect(e3).toMatchObject({ downloaded: true, inProgress: false, showTitle: "Alpha Show" });
    expect(e1.description).toBeUndefined();
  });

  test("list_episodes: filters, paging, default scope", async () => {
    expect((await call("podcasts_list_episodes", { showId: "show-a", unplayedOnly: true })).data.episodes.map((e: any) => e.id)).toEqual(["ep-3", "ep-2"]);
    expect((await call("podcasts_list_episodes", { downloadedOnly: true })).data.episodes.map((e: any) => e.id)).toEqual(["ep-3", "ep-1"]);
    expect((await call("podcasts_list_episodes", { savedOnly: true })).data.episodes.map((e: any) => e.id)).toEqual(["ep-2"]);
    const p = await call("podcasts_list_episodes", { limit: 2, offset: 1 });
    expect(p.data.episodes.map((e: any) => e.id)).toEqual(["ep-3", "ep-2"]);
    expect(p.data.hasMore).toBe(true);
    // followed shows only, minus feed-deleted and hidden episodes
    expect((await call("podcasts_list_episodes", { limit: 50 })).data.episodes.map((e: any) => e.id).sort()).toEqual(["ep-1", "ep-2", "ep-3", "ep-4"]);
    expect((await call("podcasts_list_episodes", { showId: "show-a", sort: "date_asc" })).data.episodes[0].id).toBe("ep-1");
  });

  test("list_episodes: description truncation", async () => {
    const { data } = await call("podcasts_list_episodes", { showId: "show-a", includeDescription: true, maxChars: 100 });
    expect(data.episodes.find((e: any) => e.id === "ep-1").description).toBe("Intro plain about cooking");
    const e = (await call("podcasts_get_episode", { id: "ep-1", maxChars: 100 })).data.episode;
    expect(e).toMatchObject({ webUrl: "https://web.test/1", episodeNumber: 1, seasonNumber: 1, descriptionTruncated: false });
  });

  test("search: shows and episodes, LIKE wildcards escaped", async () => {
    const r = (await call("podcasts_search", { text: "cooking" })).data;
    expect(r.episodes.map((e: any) => e.id)).toEqual(["ep-1"]); // ep-6 is in an unfollowed show
    const u = (await call("podcasts_search", { text: "cooking", includeUnfollowed: true })).data;
    expect(u.episodes.map((e: any) => e.id)).toEqual(["ep-6", "ep-1"]);
    expect((await call("podcasts_search", { text: "alpha", scope: "shows" })).data.shows.map((s: any) => s.id)).toEqual(["show-a"]);
    expect((await call("podcasts_search", { text: "author b" })).data.shows).toHaveLength(1);
    const wild = (await call("podcasts_search", { text: "%" })).data;
    expect(wild.shows).toHaveLength(0);
    expect(wild.episodes).toHaveLength(0);
  });

  test("get_queue: Up Next order by score", async () => {
    const { data } = await call("podcasts_get_queue");
    expect(data.source).toBe("ZUPNEXTADDEDDATE");
    expect(data.episodes.map((e: any) => e.id)).toEqual(["ep-3", "ep-2"]);
  });

  test("get_episode: not found is an error path", async () => {
    await expect(call("podcasts_get_episode", { id: "nope" })).rejects.toThrow(/No episode/);
  });

  test("tolerates a database with missing columns", async () => {
    const shows = (await call("podcasts_list_shows", {}, minimal)).data;
    expect(shows.shows[0]).toMatchObject({ id: "m1", title: "Min show", episodeCount: 2, unplayedCount: 1, subscribed: false });
    const eps = (await call("podcasts_list_episodes", { limit: 10 }, minimal)).data;
    expect(eps.episodes).toHaveLength(2);
    expect(eps.episodes.every((e: any) => e.downloaded === false && e.published === null)).toBe(true);
    const q = (await call("podcasts_get_queue", {}, minimal)).data;
    expect(q.source).toBe("ZLISTENNOWEPISODE");
    expect(q.episodes.map((e: any) => e.title)).toEqual(["Min ep"]);
  });

  test("status: available on the fixture, unavailable on a missing path; never writes", async () => {
    const cfg = ConfigSchema.parse({ apps: { podcasts: { dbPath: full } } });
    expect(await podcasts.status(cfg)).toMatchObject({ available: true, permission: "granted" });
    const bad = ConfigSchema.parse({ apps: { podcasts: { dbPath: join(dir, "absent.sqlite") } } });
    expect(await podcasts.status(bad)).toMatchObject({ available: false });
  });

  test("missing database file gives a clear not-found error", async () => {
    const tool = podcasts.tools.find((t) => t.name === "podcasts_list_shows")!;
    await expect(tool.handler({ includeUnfollowed: false, limit: 5, offset: 0 }, { config: ConfigSchema.parse({}), appConfig: { dbPath: join(dir, "absent.sqlite") }, log: () => {} })).rejects.toThrow(/not found/);
  });
});
