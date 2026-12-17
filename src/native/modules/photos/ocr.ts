// OCR flows on top of the helper's `photos.ocr` (Vision) and the on-disk cache: read the text of given images, and search
// text INSIDE images in resumable batches (scanned / fromCache / remaining).
import { InvalidInputError } from "../../lib/errors.js";
import type { HelperCall } from "./helper-call.js";
import type {
  ImageErrorCode, PhotoAsset, ReadTextRequest, ReadTextResult, SearchQuery, SearchResult, SearchTextRequest, SearchTextResult, TextItem, TextMatch,
} from "./backend.js";
import { matchesWords, normalizeForSearch, queryWords, type OcrCache, type OcrCacheEntry } from "./ocr-cache.js";
import { uniqueIds } from "./view.js";

const OCR_BATCH = 20;
const FAILURE_TTL_MS = 24 * 3600 * 1000;
const SEARCH_BUDGET_MS = 240_000;
/** Most index hits sent back to PhotoKit as `ids` (the helper accepts 20000). */
const MAX_INDEX_IDS = 20_000;

interface HelperOcrResult {
  id: string;
  ok: boolean;
  text?: string;
  lines?: { text: string; confidence: number }[];
  language?: string;
  modificationDate?: string;
  error?: string;
  errorCode?: ImageErrorCode;
}

export interface OcrDeps {
  call: HelperCall;
  /** undefined = cache disabled (apps.photos.ocrCache=false) or unavailable. */
  cache: OcrCache | undefined;
  search(q: SearchQuery): Promise<SearchResult>;
  /**
   * Text index of Photos itself (OCR category). undefined = no library database, so searchText behaves as if useLibraryIndex=false.
   * May throw when the index cannot be read; the caller then continues with Vision only.
   */
  libraryIndex?(q: { query: string; from?: string; to?: string }): Promise<string[] | undefined>;
  now?(): number;
}

const isFailure = (e: OcrCacheEntry): boolean => (e.language ?? "").startsWith("!");

async function runOcr(
  deps: OcrDeps,
  ids: string[],
  opts: { level: "accurate" | "fast"; languages?: string[]; maxDimension: number; allowNetwork: boolean; timeoutSeconds: number },
): Promise<HelperOcrResult[]> {
  const res = await deps.call<{ results?: HelperOcrResult[] }>(
    "photos.ocr",
    { ids, level: opts.level, ...(opts.languages ? { languages: opts.languages } : {}), maxDimension: opts.maxDimension, timeoutSeconds: opts.timeoutSeconds, allowNetwork: opts.allowNetwork },
    Math.min(600, opts.timeoutSeconds * ids.length + 30) * 1000,
  );
  const byId = new Map((res.results ?? []).map((r) => [r.id, r] as const));
  return ids.map((id) => byId.get(id) ?? { id, ok: false, errorCode: "internal" as const, error: "The helper returned no result for this image." });
}

/** Only the default (automatic languages, accurate) result is cached: it is the one a later search would produce. */
function toEntry(r: HelperOcrResult, now: number): Omit<OcrCacheEntry, "scannedAt"> & { scannedAt: string } {
  return {
    id: r.id, modificationDate: r.modificationDate ?? null, language: r.language ?? "und", text: r.text ?? "",
    linesCount: r.lines?.length ?? 0, scannedAt: new Date(now).toISOString(),
  };
}

export async function readText(deps: OcrDeps, req: ReadTextRequest): Promise<ReadTextResult> {
  const ids = uniqueIds(req.ids, 10);
  const level = req.level ?? "accurate";
  const maxChars = Math.min(50_000, Math.max(100, Math.trunc(req.maxChars ?? 6000)));
  const now = deps.now ?? Date.now;
  const cache = deps.cache;
  // Cache only serves/stores the default scan; custom languages, fast level or lines bypass it.
  const useCache = level === "accurate" && !req.languages && !req.includeLines ? cache : undefined;
  const cached = useCache && !req.refresh ? useCache.get(ids) : new Map<string, OcrCacheEntry>();

  const items = new Map<string, TextItem>();
  const misses: string[] = [];
  for (const id of ids) {
    const e = cached.get(id);
    if (e && !isFailure(e)) {
      const truncated = e.text.length > maxChars;
      items.set(id, { id, ok: true, text: truncated ? e.text.slice(0, maxChars) : e.text, ...(truncated ? { truncated } : {}), language: e.language ?? undefined, linesCount: e.linesCount, cached: true });
    } else misses.push(id);
  }
  if (misses.length) {
    const fresh = await runOcr(deps, misses, {
      level, languages: req.languages, maxDimension: Math.min(4096, Math.max(256, Math.trunc(req.maxDimension ?? 2560))),
      allowNetwork: req.allowNetwork ?? false, timeoutSeconds: Math.min(180, Math.max(5, req.timeoutSeconds ?? 60)),
    });
    const toStore: ReturnType<typeof toEntry>[] = [];
    for (const r of fresh) {
      if (!r.ok) { items.set(r.id, { id: r.id, ok: false, error: r.error ?? "OCR failed.", errorCode: r.errorCode ?? "internal" }); continue; }
      const text = r.text ?? "";
      const truncated = text.length > maxChars;
      items.set(r.id, {
        id: r.id, ok: true, text: truncated ? text.slice(0, maxChars) : text, ...(truncated ? { truncated } : {}), language: r.language,
        linesCount: r.lines?.length ?? 0, ...(req.includeLines && r.lines ? { lines: r.lines } : {}), cached: false,
      });
      if (useCache) toStore.push(toEntry(r, now()));
    }
    if (useCache && toStore.length) useCache.put(toStore);
  }
  return { results: ids.map((id) => items.get(id)!), cacheEnabled: cache !== undefined };
}

function snippetOf(text: string, words: readonly string[]): string {
  const lines = text.split(/\r?\n/);
  const hit = lines.find((l) => words.some((w) => normalizeForSearch(l).includes(w))) ?? lines[0] ?? "";
  const t = hit.trim().replace(/\s+/g, " ");
  return t.length > 200 ? `${t.slice(0, 200)}…` : t;
}

export async function searchText(deps: OcrDeps, req: SearchTextRequest): Promise<SearchTextResult> {
  const words = queryWords(req.query);
  if (words.length === 0) throw new InvalidInputError("query must contain at least one word");
  const hasScope = !!(req.from || req.to || req.albumId || (req.ids && req.ids.length > 0) || (req.text && req.text.trim() !== ""));
  if (!hasScope) {
    throw new InvalidInputError("A scope is required: give a date range (from/to), an albumId, explicit ids, or `text` to pre-filter. Scanning a whole library by OCR is not allowed.");
  }
  const now = deps.now ?? Date.now;
  const started = now();
  const maxNewScans = Math.min(200, Math.max(0, Math.trunc(req.maxNewScans ?? 40)));
  const maxCandidates = Math.min(10_000, Math.max(1, Math.trunc(req.maxCandidates ?? 2000)));
  const limit = Math.min(100, Math.max(1, Math.trunc(req.limit ?? 25)));
  const cache = deps.cache;
  const notes: string[] = [];

  // 0. Text index of Photos: answers at once, no download, no scan. Its hits are not scanned again below.
  const indexed = new Set<string>();
  const indexMatches: TextMatch[] = [];
  let indexUsed = false;
  let hasMoreMatches = false;
  let access: SearchTextResult["access"] = "authorized";
  if (req.useLibraryIndex !== false && deps.libraryIndex) {
    try {
      const hits = await deps.libraryIndex({ query: req.query, from: req.from, to: req.to });
      if (hits) {
        indexUsed = true;
        for (const id of hits) indexed.add(id);
        // Scope (albumId, ids, text) and asset details come from PhotoKit, restricted to the indexed ids.
        const wanted = req.ids ? new Set(req.ids) : undefined;
        const inScope = (wanted ? hits.filter((id) => wanted.has(id)) : hits).slice(0, MAX_INDEX_IDS);
        let offset = 0;
        while (inScope.length > 0 && indexMatches.length <= limit) {
          const page = await deps.search({
            from: req.from, to: req.to, albumId: req.albumId, text: req.text, ids: inScope, sort: "date_desc", limit: 200, offset,
          });
          access = page.access;
          for (const a of page.assets) {
            if (a.mediaType !== "photo") continue;
            if (indexMatches.length > limit) break;
            indexMatches.push({ id: a.id, snippet: "", ...(a.creationDate ? { creationDate: a.creationDate } : {}), ...(a.filename ? { filename: a.filename } : {}), cached: false, source: "photos_index" });
          }
          offset += page.assets.length;
          if (!page.hasMore || page.assets.length === 0) break;
        }
        if (indexMatches.length > limit) { indexMatches.length = limit; hasMoreMatches = true; }
        notes.push("Matches with source \"photos_index\" come from the text index Photos keeps (indexed words, approximate: some words are missing from it). Vision matches below are exact text. Use photos_read_text for the exact text of an image.");
      }
    } catch (e) {
      notes.push(`The Photos text index could not be used (${e instanceof Error ? e.message.split("\n")[0] : String(e)}); continuing with Vision only.`);
    }
  }

  // 1. Candidates: images only (videos have no readable text), newest first, paged.
  const candidates: PhotoAsset[] = [];
  let candidatesCapped = false;
  let offset = 0;
  while (candidates.length < maxCandidates) {
    const page = await deps.search({
      from: req.from, to: req.to, albumId: req.albumId, ids: req.ids, text: req.text, sort: "date_desc",
      limit: Math.min(200, maxCandidates - candidates.length), offset,
    });
    access = page.access;
    for (const a of page.assets) if (a.mediaType === "photo" && !indexed.has(a.id)) candidates.push(a);
    offset += page.assets.length;
    if (!page.hasMore || page.assets.length === 0) break;
    if (candidates.length >= maxCandidates) candidatesCapped = true;
  }
  if (candidatesCapped) notes.push(`Only the ${maxCandidates} newest candidate images were considered; narrow the scope or raise maxCandidates.`);

  // 2. What the cache already knows. A hit needs the same modificationDate when the search result carries it.
  const known = cache ? cache.get(candidates.map((c) => c.id)) : new Map<string, OcrCacheEntry>();
  const texts = new Map<string, { text: string; norm: string; cached: boolean }>();
  const misses: PhotoAsset[] = [];
  let unreadable = 0;
  for (const c of candidates) {
    const e = known.get(c.id);
    const fresh = e !== undefined && (c.modificationDate === undefined || e.modificationDate === null || e.modificationDate === c.modificationDate);
    if (e && fresh && isFailure(e)) {
      if (now() - Date.parse(e.scannedAt) < FAILURE_TTL_MS) { unreadable++; continue; }
      misses.push(c);
    } else if (e && fresh) texts.set(c.id, { text: e.text, norm: normalizeForSearch(e.text), cached: true });
    else misses.push(c);
  }
  const fromCache = texts.size;

  // 3. Scan a bounded number of new images, in batches, within a time budget.
  let scanned = 0;
  let remaining = misses.length;
  const failures: ReturnType<typeof toEntry>[] = [];
  const stored: ReturnType<typeof toEntry>[] = [];
  const todo = misses.slice(0, maxNewScans);
  for (let i = 0; i < todo.length; i += OCR_BATCH) {
    if (now() - started > SEARCH_BUDGET_MS) { notes.push("Time budget reached; call again to continue."); break; }
    const batch = todo.slice(i, i + OCR_BATCH);
    const results = await runOcr(deps, batch.map((b) => b.id), { level: "accurate", maxDimension: 2560, allowNetwork: false, timeoutSeconds: 30 });
    for (const r of results) {
      remaining--;
      if (r.ok) {
        scanned++;
        const text = r.text ?? "";
        texts.set(r.id, { text, norm: normalizeForSearch(text), cached: false });
        stored.push(toEntry(r, now()));
      } else if (r.errorCode === "icloud_only" || r.errorCode === "unsupported" || r.errorCode === "too_large") {
        unreadable++;
        failures.push({ id: r.id, modificationDate: batch.find((b) => b.id === r.id)?.modificationDate ?? null, language: `!${r.errorCode}`, text: "", linesCount: 0, scannedAt: new Date(now()).toISOString() });
      } else {
        // timeout / internal / not_found: transient, stays in `remaining` so a later call retries it.
        remaining++;
      }
    }
  }
  if (cache) {
    try { cache.put([...stored, ...failures]); } catch (e) { notes.push(`OCR cache write failed: ${(e as Error).message.split("\n")[0]}`); }
  } else if (misses.length > 0) {
    notes.push("The OCR cache is disabled (apps.photos.ocrCache=false): nothing is remembered, so continuing rescans the same images. Enable the cache to work through large scopes.");
  }
  if (unreadable > 0) notes.push(`${unreadable} image(s) could not be read (iCloud only, unsupported or too large); they are skipped for 24 hours.`);

  // 4. Matches, in candidate order (newest first).
  const matches: TextMatch[] = [...indexMatches];
  for (const c of candidates) {
    const t = texts.get(c.id);
    if (!t || !matchesWords(t.norm, words)) continue;
    if (matches.length >= limit) { hasMoreMatches = true; break; }
    matches.push({ id: c.id, source: "vision", snippet: snippetOf(t.text, words), ...(c.creationDate ? { creationDate: c.creationDate } : {}), ...(c.filename ? { filename: c.filename } : {}), cached: t.cached });
  }
  return {
    query: req.query, access, candidates: candidates.length, candidatesCapped, scanned, fromCache, ...(indexUsed ? { fromLibraryIndex: indexMatches.length } : {}), remaining: Math.max(0, remaining), unreadable,
    matches, hasMoreMatches, cacheEnabled: cache !== undefined, complete: remaining <= 0 && !candidatesCapped, ...(notes.length ? { notes } : {}),
  };
}
