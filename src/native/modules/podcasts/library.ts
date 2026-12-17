// Read-only access to the Apple Podcasts Core Data store (MTLibrary.sqlite). Column names vary between macOS
// versions, so every query is built from the columns that actually exist (PRAGMA table_info) and falls back to NULL.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { InvalidInputError, NotFoundError } from "../../lib/errors.js";
import { appleSecondsToIso } from "../../lib/dates.js";
import { openReadOnly, query, type DatabaseSync } from "../../lib/sqlite.js";

export const PODCASTS_DB_SUFFIX = "Library/Group Containers/243LU875E5.groups.com.apple.podcasts/Documents/MTLibrary.sqlite";
export const PODCASTS_FDA_FIX = "Grant Full Disk Access to the terminal or app running this server: System Settings > Privacy & Security > Full Disk Access.";

export function defaultDbPath(): string {
  return join(homedir(), PODCASTS_DB_SUFFIX);
}
export function resolveDbPath(appConfig: Record<string, unknown>): string {
  return typeof appConfig.dbPath === "string" && appConfig.dbPath ? appConfig.dbPath : defaultDbPath();
}

export interface Show {
  id: string;
  title: string | null;
  author: string | null;
  feedUrl: string | null;
  subscribed: boolean;
  episodeCount: number;
  unplayedCount: number;
  downloadedCount: number;
  lastPublished: string | null;
  lastPlayed: string | null;
}
export interface Episode {
  id: string;
  title: string | null;
  showId: string | null;
  showTitle: string | null;
  published: string | null;
  durationSeconds: number | null;
  playheadSeconds: number | null;
  progress: number | null;
  played: boolean;
  inProgress: boolean;
  downloaded: boolean;
  saved: boolean;
  byteSize: number | null;
  description?: string | null;
  descriptionTruncated?: boolean;
  episodeNumber?: number | null;
  seasonNumber?: number | null;
  lastPlayed?: string | null;
  webUrl?: string | null;
}

type Row = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
const num = (v: unknown): number | null => {
  const n = typeof v === "bigint" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
};
const like = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export interface EpisodeFilter {
  showId?: string;
  unplayedOnly?: boolean;
  downloadedOnly?: boolean;
  savedOnly?: boolean;
  text?: string;
  limit: number;
  offset: number;
  sort?: "date_desc" | "date_asc";
  includeUnfollowed?: boolean;
}

export class PodcastsLibrary {
  private readonly cols = new Map<string, Set<string>>();
  constructor(private readonly db: DatabaseSync) {}

  static open(path: string): PodcastsLibrary {
    if (!existsSync(path)) {
      throw new NotFoundError(`Apple Podcasts database not found at ${path}. Open Podcasts once on this Mac (or set apps.podcasts.dbPath).`);
    }
    return new PodcastsLibrary(openReadOnly(path, "Podcasts"));
  }
  close(): void {
    try { this.db.close(); } catch { /* already closed */ }
  }

  private columns(table: string): Set<string> {
    let c = this.cols.get(table);
    if (!c) {
      const rows = query<{ name: string }>(this.db, `PRAGMA table_info(${table})`);
      c = new Set(rows.map((r) => r.name));
      this.cols.set(table, c);
    }
    return c;
  }
  private need(table: string): void {
    if (this.columns(table).size === 0) {
      throw new InvalidInputError(`The Podcasts database has no ${table} table. The schema of this macOS version is not supported.`);
    }
  }
  /** `alias.NAME` when the column exists, otherwise the SQL fallback. */
  private c(table: string, alias: string, name: string, fallback = "NULL"): string {
    return this.columns(table).has(name) ? `${alias}.${name}` : fallback;
  }

  private episodeExprs() {
    const E = "ZMTEPISODE";
    const e = (n: string, f = "NULL") => this.c(E, "e", n, f);
    const asset = e("ZASSETURL");
    const path = e("ZDOWNLOADPATH");
    const playedExpr = this.columns(E).has("ZHASBEENPLAYED") ? "COALESCE(e.ZHASBEENPLAYED,0) = 1" : this.columns(E).has("ZPLAYSTATE") ? "COALESCE(e.ZPLAYSTATE,0) = 1" : "0";
    const downloadedExpr = `(${asset} IS NOT NULL OR ${path} IS NOT NULL)`;
    const descr = this.columns(E).has("ZITEMDESCRIPTIONWITHOUTHTML")
      ? `COALESCE(NULLIF(e.ZITEMDESCRIPTIONWITHOUTHTML,''), ${e("ZITEMDESCRIPTION")})`
      : e("ZITEMDESCRIPTION");
    return { e, playedExpr, downloadedExpr, descr, saved: this.columns(E).has("ZSAVED") ? "COALESCE(e.ZSAVED,0) = 1" : "0" };
  }

  private episodeBase() {
    this.need("ZMTEPISODE");
    const x = this.episodeExprs();
    const P = "ZMTPODCAST";
    const hasPod = this.columns(P).size > 0;
    const join = hasPod
      ? this.columns("ZMTEPISODE").has("ZPODCAST")
        ? "LEFT JOIN ZMTPODCAST p ON p.Z_PK = e.ZPODCAST"
        : this.columns("ZMTEPISODE").has("ZPODCASTUUID") && this.columns(P).has("ZUUID")
          ? "LEFT JOIN ZMTPODCAST p ON p.ZUUID = e.ZPODCASTUUID"
          : ""
      : "";
    const pc = (n: string) => (join && this.columns(P).has(n) ? `p.${n}` : "NULL");
    const showId = join && this.columns(P).has("ZUUID") ? `COALESCE(p.ZUUID, CAST(p.Z_PK AS TEXT))` : join ? "CAST(p.Z_PK AS TEXT)" : "NULL";
    const select = `e.Z_PK AS pk, ${this.columns("ZMTEPISODE").has("ZUUID") ? "e.ZUUID" : "NULL"} AS uuid, ${x.e("ZTITLE")} AS title,
      ${showId} AS showId, ${pc("ZTITLE")} AS showTitle, ${x.e("ZPUBDATE")} AS pub, ${x.e("ZDURATION")} AS duration,
      ${x.e("ZPLAYHEAD")} AS playhead, (${x.playedExpr}) AS played, (${x.downloadedExpr}) AS downloaded, (${x.saved}) AS saved,
      ${x.e("ZBYTESIZE")} AS bytes, ${x.e("ZEPISODENUMBER")} AS epNum, ${x.e("ZSEASONNUMBER")} AS seasonNum,
      ${x.e("ZLASTDATEPLAYED")} AS lastPlayed, ${x.e("ZWEBPAGEURL")} AS webUrl, ${x.descr} AS descr`;
    const hidden = [
      this.columns("ZMTEPISODE").has("ZFEEDDELETED") ? "COALESCE(e.ZFEEDDELETED,0) = 0" : "",
      this.columns("ZMTEPISODE").has("ZISHIDDEN") ? "COALESCE(e.ZISHIDDEN,0) = 0" : "",
    ].filter(Boolean);
    return { x, join, select, hidden, pc, showId };
  }

  private toEpisode(r: Row, withDescription: boolean, maxChars: number): Episode {
    const duration = num(r.duration);
    const playhead = num(r.playhead);
    const played = num(r.played) === 1;
    const progress = duration && duration > 0 && playhead !== null ? Math.min(1, Math.max(0, Number((playhead / duration).toFixed(3)))) : null;
    const ep: Episode = {
      id: str(r.uuid) ?? `pk:${String(r.pk)}`,
      title: str(r.title),
      showId: str(r.showId),
      showTitle: str(r.showTitle),
      published: appleSecondsToIso(num(r.pub)),
      durationSeconds: duration !== null ? Math.round(duration) : null,
      playheadSeconds: playhead !== null ? Math.round(playhead) : null,
      progress,
      played,
      inProgress: !played && playhead !== null && playhead > 1,
      downloaded: num(r.downloaded) === 1,
      saved: num(r.saved) === 1,
      byteSize: num(r.bytes),
    };
    if (withDescription) {
      const d = str(r.descr);
      ep.description = d === null ? null : d.length > maxChars ? d.slice(0, maxChars) : d;
      ep.descriptionTruncated = d !== null && d.length > maxChars;
      ep.episodeNumber = num(r.epNum);
      ep.seasonNumber = num(r.seasonNum);
      ep.lastPlayed = appleSecondsToIso(num(r.lastPlayed)) ;
      ep.webUrl = str(r.webUrl);
    }
    return ep;
  }

  /** Resolve a show id (UUID or "pk:N") to an SQL predicate on the joined podcast alias p. */
  private showPredicate(id: string): { sql: string; params: string[] } {
    const m = /^pk:(\d+)$/.exec(id);
    if (m) return { sql: "p.Z_PK = ?", params: [m[1]!] };
    return { sql: this.columns("ZMTPODCAST").has("ZUUID") ? "p.ZUUID = ?" : "CAST(p.Z_PK AS TEXT) = ?", params: [id] };
  }

  listShows(opts: { includeUnfollowed: boolean; text?: string; limit: number; offset: number }): { shows: Show[]; hasMore: boolean } {
    this.need("ZMTPODCAST");
    const P = "ZMTPODCAST";
    const p = (n: string) => this.c(P, "p", n);
    const ex = this.columns("ZMTEPISODE").size > 0 && this.columns("ZMTEPISODE").has("ZPODCAST");
    const x = this.episodeExprs();
    const vis = [
      this.columns("ZMTEPISODE").has("ZFEEDDELETED") ? "COALESCE(e.ZFEEDDELETED,0) = 0" : "1",
      this.columns("ZMTEPISODE").has("ZISHIDDEN") ? "COALESCE(e.ZISHIDDEN,0) = 0" : "1",
    ].join(" AND ");
    const sub = (agg: string) => (ex ? `(SELECT ${agg} FROM ZMTEPISODE e WHERE e.ZPODCAST = p.Z_PK AND ${vis})` : "NULL");
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (!opts.includeUnfollowed && this.columns(P).has("ZSUBSCRIBED")) where.push("COALESCE(p.ZSUBSCRIBED,0) = 1");
    if (opts.text) {
      where.push(`(${p("ZTITLE")} LIKE ? ESCAPE '\\' OR ${p("ZAUTHOR")} LIKE ? ESCAPE '\\')`);
      params.push(like(opts.text), like(opts.text));
    }
    const sql = `SELECT p.Z_PK AS pk, ${p("ZUUID")} AS uuid, ${p("ZTITLE")} AS title, ${p("ZAUTHOR")} AS author, ${p("ZFEEDURL")} AS feedUrl,
      ${this.columns(P).has("ZSUBSCRIBED") ? "COALESCE(p.ZSUBSCRIBED,0)" : "0"} AS subscribed,
      ${sub("COUNT(*)")} AS episodes, ${sub(`SUM(CASE WHEN ${x.playedExpr} THEN 0 ELSE 1 END)`)} AS unplayed,
      ${sub(`SUM(CASE WHEN ${x.downloadedExpr} THEN 1 ELSE 0 END)`)} AS downloaded, ${sub(this.columns("ZMTEPISODE").has("ZPUBDATE") ? "MAX(e.ZPUBDATE)" : "NULL")} AS lastPub,
      ${p("ZLASTDATEPLAYED")} AS lastPlayed
      FROM ZMTPODCAST p ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY ${this.columns(P).has("ZTITLE") ? "p.ZTITLE COLLATE NOCASE" : "p.Z_PK"} LIMIT ? OFFSET ?`;
    const rows = query(this.db, sql, [...params, opts.limit + 1, opts.offset], { safeIntegers: true });
    const shows = rows.slice(0, opts.limit).map<Show>((r) => ({
      id: str(r.uuid) ?? `pk:${String(r.pk)}`,
      title: str(r.title),
      author: str(r.author),
      feedUrl: str(r.feedUrl),
      subscribed: num(r.subscribed) === 1,
      episodeCount: num(r.episodes) ?? 0,
      unplayedCount: num(r.unplayed) ?? 0,
      downloadedCount: num(r.downloaded) ?? 0,
      lastPublished: appleSecondsToIso(num(r.lastPub)),
      lastPlayed: appleSecondsToIso(num(r.lastPlayed)),
    }));
    return { shows, hasMore: rows.length > opts.limit };
  }

  listEpisodes(f: EpisodeFilter, withDescription: boolean, maxChars: number): { episodes: Episode[]; hasMore: boolean } {
    const b = this.episodeBase();
    const where = [...b.hidden];
    const params: (string | number)[] = [];
    if (f.showId) {
      if (!b.join) throw new InvalidInputError("This Podcasts database cannot link episodes to shows.");
      const sp = this.showPredicate(f.showId);
      where.push(sp.sql);
      params.push(...sp.params);
    } else if (!f.includeUnfollowed && b.join && this.columns("ZMTPODCAST").has("ZSUBSCRIBED")) {
      where.push("COALESCE(p.ZSUBSCRIBED,0) = 1");
    }
    if (f.unplayedOnly) where.push(`NOT (${b.x.playedExpr})`);
    if (f.downloadedOnly) where.push(b.x.downloadedExpr);
    if (f.savedOnly) where.push(b.x.saved);
    if (f.text) {
      const parts = [`${b.x.e("ZTITLE")} LIKE ? ESCAPE '\\'`, `${b.x.descr} LIKE ? ESCAPE '\\'`];
      params.push(like(f.text), like(f.text));
      where.push(`(${parts.join(" OR ")})`);
    }
    const order = this.columns("ZMTEPISODE").has("ZPUBDATE") ? `e.ZPUBDATE ${f.sort === "date_asc" ? "ASC" : "DESC"}, e.Z_PK DESC` : "e.Z_PK DESC";
    const sql = `SELECT ${b.select} FROM ZMTEPISODE e ${b.join} ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY ${order} LIMIT ? OFFSET ?`;
    const rows = query(this.db, sql, [...params, f.limit + 1, f.offset], { safeIntegers: true });
    return { episodes: rows.slice(0, f.limit).map((r) => this.toEpisode(r, withDescription, maxChars)), hasMore: rows.length > f.limit };
  }

  searchShows(text: string, limit: number): Show[] {
    return this.listShows({ includeUnfollowed: true, text, limit, offset: 0 }).shows;
  }

  getEpisode(id: string, maxChars: number): Episode {
    const b = this.episodeBase();
    const m = /^pk:(\d+)$/.exec(id);
    const pred = m ? "e.Z_PK = ?" : this.columns("ZMTEPISODE").has("ZUUID") ? "e.ZUUID = ?" : "CAST(e.Z_PK AS TEXT) = ?";
    const rows = query(this.db, `SELECT ${b.select} FROM ZMTEPISODE e ${b.join} WHERE ${pred} LIMIT 1`, [m ? m[1]! : id], { safeIntegers: true });
    if (!rows[0]) throw new NotFoundError(`No episode with id ${id}.`);
    return this.toEpisode(rows[0], true, maxChars);
  }

  /**
   * Up Next. Podcasts keeps it as episodes with ZUPNEXTADDEDDATE set (ordered by ZUPNEXTSCORE then date); older
   * versions only flag ZLISTENNOWEPISODE. The exact manual order of the queue is not guaranteed by the schema.
   */
  getQueue(limit: number, offset: number): { episodes: Episode[]; hasMore: boolean; source: string } {
    const b = this.episodeBase();
    const E = this.columns("ZMTEPISODE");
    let cond: string;
    let source: string;
    let order: string;
    if (E.has("ZUPNEXTADDEDDATE")) {
      cond = "e.ZUPNEXTADDEDDATE IS NOT NULL";
      source = "ZUPNEXTADDEDDATE";
      order = `${E.has("ZUPNEXTSCORE") ? "e.ZUPNEXTSCORE ASC, " : ""}e.ZUPNEXTADDEDDATE ASC`;
    } else if (E.has("ZLISTENNOWEPISODE")) {
      cond = "COALESCE(e.ZLISTENNOWEPISODE,0) = 1";
      source = "ZLISTENNOWEPISODE";
      order = E.has("ZPUBDATE") ? "e.ZPUBDATE DESC" : "e.Z_PK DESC";
    } else {
      throw new InvalidInputError("This Podcasts database has no Up Next columns (ZUPNEXTADDEDDATE or ZLISTENNOWEPISODE).");
    }
    const where = [...b.hidden, cond];
    const rows = query(this.db, `SELECT ${b.select} FROM ZMTEPISODE e ${b.join} WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT ? OFFSET ?`, [limit + 1, offset], { safeIntegers: true });
    return { episodes: rows.slice(0, limit).map((r) => this.toEpisode(r, false, 0)), hasMore: rows.length > limit, source };
  }

  counts(): { shows: number; followedShows: number; episodes: number; unplayed: number; downloaded: number; queue: number; saved: number } {
    const b = this.episodeBase();
    const where = b.hidden.length ? `WHERE ${b.hidden.join(" AND ")}` : "";
    const q = (cond: string) => {
      const w = [...b.hidden, cond].filter(Boolean).join(" AND ");
      return num(query(this.db, `SELECT COUNT(*) AS n FROM ZMTEPISODE e ${w ? `WHERE ${w}` : ""}`, [], { safeIntegers: true })[0]?.n) ?? 0;
    };
    void where;
    const E = this.columns("ZMTEPISODE");
    const sub = this.columns("ZMTPODCAST").has("ZSUBSCRIBED");
    const showCount = (cond: string) => num(query(this.db, `SELECT COUNT(*) AS n FROM ZMTPODCAST p ${cond ? `WHERE ${cond}` : ""}`, [], { safeIntegers: true })[0]?.n) ?? 0;
    return {
      shows: this.columns("ZMTPODCAST").size ? showCount("") : 0,
      followedShows: sub ? showCount("COALESCE(p.ZSUBSCRIBED,0) = 1") : 0,
      episodes: q(""),
      unplayed: q(`NOT (${b.x.playedExpr})`),
      downloaded: q(b.x.downloadedExpr),
      queue: E.has("ZUPNEXTADDEDDATE") ? q("e.ZUPNEXTADDEDDATE IS NOT NULL") : E.has("ZLISTENNOWEPISODE") ? q("COALESCE(e.ZLISTENNOWEPISODE,0) = 1") : 0,
      saved: q(b.x.saved),
    };
  }
}
