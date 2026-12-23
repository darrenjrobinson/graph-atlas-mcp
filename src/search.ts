import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { CHANGE_SUMMARY_COLUMNS } from './change-rows.js';
import { STOPWORDS, ftsSearch } from './fts.js';

/**
 * A search hit: the summary columns of a change (see change-rows.ts). raw_diff is deliberately
 * absent — it is up to 50KB a row, and get_change_detail is where it is served.
 */
export interface ChangeRow {
  id: number;
  detected_at: string;
  endpoint: string;
  object_type: string | null;
  object_name: string | null;
  property_name: string | null;
  change_kind: string;
  change_target: string | null;
  old_value: string | null;
  new_value: string | null;
  old_type: string | null;
  new_type: string | null;
  description: string | null;
  raw_diff_chars: number | null;
  snapshot_date: string;
  source: string;
}

/**
 * How far into a ranking search_changes can page. Every search ranks this many candidates
 * whatever page is asked for, and pages are slices of that one ranking. It has to be a fixed
 * number, not "as many as this page needs": Reciprocal Rank Fusion scores a row by its rank in
 * every list it appears in, so fusing deeper lists for a later page reorders the rows already
 * served, and offset then repeats some and skips others.
 */
export const SEARCH_WINDOW = 500;

// sqlite-vec refuses a KNN query for more neighbours than this.
const VEC_K_MAX = 4096;

function tokenize(query: string): string[] {
  return Array.from(
    new Set(
      query
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length > 1 && !STOPWORDS.has(t)),
    ),
  );
}

type ScoredRow = ChangeRow & { score: number };

/** Summary rows for a ranked list of change ids, in the list's order. */
function rowsInOrder(db: DatabaseSync, ranked: Array<{ id: number; score: number }>): ScoredRow[] {
  if (ranked.length === 0) return [];
  const placeholders = ranked.map(() => '?').join(',');
  const rows = db.prepare(`SELECT ${CHANGE_SUMMARY_COLUMNS} FROM changes WHERE id IN (${placeholders})`).all(...ranked.map((r) => r.id)) as unknown as ChangeRow[];
  const byId = new Map(rows.map((row) => [row.id, row]));
  const out: ScoredRow[] = [];
  for (const { id, score } of ranked) {
    const row = byId.get(id);
    if (row) out.push({ ...row, score });
  }
  return out;
}

/**
 * Keyword search: BM25 over the full-text index (fts.ts), best match first.
 *
 * Falls back to likeSearch when there is no index to ask — a SQLite build without FTS5 — and
 * when the index finds nothing: it matches whole words, word prefixes and the words inside
 * camelCase names, so a fragment from the middle of a word ("ovision") is something only the
 * substring scan can find. The choice depends on the query alone, never on the page asked
 * for, so every page of one search comes from one ranking.
 */
export function keywordSearch(
  db: DatabaseSync,
  query: string,
  opts: { endpoint?: string; limit?: number } = {},
): ScoredRow[] {
  const limit = Math.min(opts.limit ?? 10, SEARCH_WINDOW + 1);
  const hits = ftsSearch(db, query, { endpoint: opts.endpoint, limit });
  if (hits && hits.length > 0) return rowsInOrder(db, hits);
  return likeSearch(db, query, { endpoint: opts.endpoint, limit });
}

/**
 * The keyword search this server had before the full-text index, kept as its fallback:
 * candidate rows are pulled via LIKE across the concatenated searchable text, then ranked in
 * JS by distinct-term coverage and hit count.
 */
export function likeSearch(
  db: DatabaseSync,
  query: string,
  opts: { endpoint?: string; limit?: number } = {},
): ScoredRow[] {
  const terms = tokenize(query);
  if (terms.length === 0) return [];

  const limit = Math.min(opts.limit ?? 10, SEARCH_WINDOW + 1);
  const conditions = terms.map(() => `searchable LIKE ?`).join(' OR ');
  const params: SQLInputValue[] = terms.map((t) => `%${t}%`);

  let sql = `
    SELECT * FROM (
      SELECT ${CHANGE_SUMMARY_COLUMNS}, lower(
        coalesce(object_type,'') || ' ' || coalesce(object_name,'') || ' ' || coalesce(property_name,'') || ' ' ||
        coalesce(change_kind,'') || ' ' || coalesce(description,'') || ' ' ||
        coalesce(old_value,'') || ' ' || coalesce(new_value,'')
      ) AS searchable
      FROM changes
    )
    WHERE (${conditions})
  `;
  if (opts.endpoint) {
    sql += ' AND endpoint = ?';
    params.push(opts.endpoint);
  }

  const rows = db.prepare(sql).all(...params) as unknown as Array<ChangeRow & { searchable: string }>;

  const scored = rows.map((row) => {
    const distinctHits = terms.filter((t) => row.searchable.includes(t)).length;
    const totalHits = terms.reduce((sum, t) => sum + row.searchable.split(t).length - 1, 0);
    const { searchable, ...rest } = row;
    return { ...rest, score: distinctHits * 10 + totalHits };
  });

  // id last: a stable order is what makes paging by offset safe.
  scored.sort((a, b) => b.score - a.score || b.detected_at.localeCompare(a.detected_at) || b.id - a.id);
  return scored.slice(0, limit);
}

const EMBEDDING_MODEL = 'text-embedding-3-small';

export function hasOpenAIKey(): boolean {
  return Boolean(process.env.OPENAI_API_KEY);
}

export async function embedQuery(query: string): Promise<Float32Array | null> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return null;

  const res = await fetch('https://api.openai.com/v1/embeddings', {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: EMBEDDING_MODEL, input: query }),
  });
  if (!res.ok) {
    console.error(`[graph-atlas-mcp] OpenAI embeddings API -> HTTP ${res.status}, falling back to keyword search`);
    return null;
  }
  const json = (await res.json()) as { data: Array<{ embedding: number[] }> };
  return new Float32Array(json.data[0].embedding);
}

/**
 * Vector KNN search via sqlite-vec (bundled loadable extension, PRD §7.5). Requires the DB
 * connection to have loaded the vec0 extension (see src/db.ts) and the change_embeddings table
 * to be populated (scripts/generate-embeddings.js) — returns [] if either isn't available.
 */
export function semanticSearch(
  db: DatabaseSync,
  queryEmbedding: Float32Array,
  opts: { endpoint?: string; limit?: number } = {},
): ScoredRow[] {
  const limit = Math.min(opts.limit ?? 10, SEARCH_WINDOW + 1);
  // Over-fetch before the endpoint filter so filtering doesn't starve the KNN result set.
  const k = Math.min(opts.endpoint ? limit * 4 : limit, VEC_K_MAX);
  const vecBuffer = Buffer.from(queryEmbedding.buffer, queryEmbedding.byteOffset, queryEmbedding.byteLength);

  try {
    const neighbors = db
      .prepare(`SELECT rowid, distance FROM change_embeddings WHERE embedding MATCH ? AND k = ? ORDER BY distance`)
      .all(vecBuffer, k) as Array<{ rowid: number; distance: number }>;

    if (neighbors.length === 0) return [];

    const scored = rowsInOrder(db, neighbors.map((n) => ({ id: n.rowid, score: 1 / (1 + n.distance) })));
    const results = opts.endpoint ? scored.filter((row) => row.endpoint === opts.endpoint) : scored;

    return results.slice(0, limit);
  } catch (err) {
    console.error(`[graph-atlas-mcp] semantic search unavailable (${(err as Error).message}), falling back to keyword search`);
    return [];
  }
}

/** Reciprocal Rank Fusion — standard k=60 constant (PRD §7.5). */
function reciprocalRankFusion(
  lists: Array<ScoredRow[]>,
  limit: number,
): ScoredRow[] {
  const RRF_K = 60;
  const fused = new Map<number, { row: ChangeRow; score: number }>();

  for (const list of lists) {
    list.forEach((row, rank) => {
      const existing = fused.get(row.id);
      const contribution = 1 / (RRF_K + rank + 1);
      if (existing) {
        existing.score += contribution;
      } else {
        fused.set(row.id, { row, score: contribution });
      }
    });
  }

  // id breaks ties (a row first in one list scores the same as a row first in the other),
  // so the order never depends on which list happened to be read first.
  return Array.from(fused.values())
    .sort((a, b) => b.score - a.score || b.row.id - a.row.id)
    .slice(0, limit)
    .map(({ row, score }) => ({ ...row, score }));
}

/**
 * One page of search results: a slice of the query's ranking, which is built the same way —
 * from SEARCH_WINDOW candidates a list — for every page (see SEARCH_WINDOW). `capped` says
 * the ranking went on past the window, so the last page is not the last match.
 */
export async function hybridSearch(
  db: DatabaseSync,
  query: string,
  opts: { endpoint?: string; limit?: number; offset?: number; mode?: 'hybrid' | 'semantic' | 'keyword' } = {},
): Promise<{ mode: 'hybrid' | 'semantic' | 'keyword'; results: ScoredRow[]; has_more: boolean; capped: boolean }> {
  const limit = opts.limit ?? 10;
  const offset = opts.offset ?? 0;
  // One past the window, so a ranking that continues beyond it can be told from one that ends there.
  const pool = { endpoint: opts.endpoint, limit: SEARCH_WINDOW + 1 };
  const requestedMode = opts.mode ?? 'hybrid';

  const pageOf = (mode: 'hybrid' | 'semantic' | 'keyword', ranked: ScoredRow[]) => {
    const window = ranked.slice(0, SEARCH_WINDOW);
    return {
      mode,
      results: window.slice(offset, offset + limit),
      has_more: window.length > offset + limit,
      capped: ranked.length > SEARCH_WINDOW,
    };
  };

  if (requestedMode === 'keyword') return pageOf('keyword', keywordSearch(db, query, pool));

  const queryEmbedding = await embedQuery(query);
  if (!queryEmbedding) {
    // No OpenAI key (or the call failed) — degrade to keyword-only, same as PRD §7.5 requires.
    return pageOf('keyword', keywordSearch(db, query, pool));
  }

  const semanticResults = semanticSearch(db, queryEmbedding, pool);
  if (requestedMode === 'semantic') return pageOf('semantic', semanticResults);

  const keywordResults = keywordSearch(db, query, pool);
  return pageOf('hybrid', reciprocalRankFusion([keywordResults, semanticResults], SEARCH_WINDOW + 1));
}
