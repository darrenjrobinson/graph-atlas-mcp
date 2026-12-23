import { z } from 'zod';
import type { DatabaseSync } from 'node:sqlite';
import { SEARCH_WINDOW, hybridSearch } from '../search.js';
import { toSummary } from '../change-rows.js';
import { fitRows, jsonResult } from './respond.js';

export const name = 'search_changes';
export const description =
  'Search Microsoft Graph API change history using natural-language or keyword queries across all sources ' +
  '(seed-entra-ms, backfill-graph-changelog, self). Hybrid BM25 keyword + semantic search, fused via ' +
  'Reciprocal Rank Fusion; degrades to keyword-only without OPENAI_API_KEY configured. Keyword matching reads ' +
  'camelCase names as their words and stems them, so "access packages" finds accessPackage. Returns compact rows, best ' +
  'match first; next_offset is set when more matches exist — pass it back as offset. A search ranks its best ' +
  `${SEARCH_WINDOW} matches; capped_at on the last page means there were more — refine the query to reach them. ` +
  'Rows never carry the CSDL diff — raw_diff_chars says one exists; get_change_detail returns it.';

export const inputSchema = z.object({
  query: z.string().describe('Natural-language or keyword query, e.g. "groups API nesting", "ID Governance separation of duties"'),
  limit: z.number().int().min(1).max(50).default(10).describe('Max results (default 10, max 50)'),
  // Every next_offset this tool can return is below SEARCH_WINDOW, so every one is accepted here.
  offset: z.number().int().min(0).max(SEARCH_WINDOW - 1).default(0).describe('Results to skip — the next_offset of the previous page'),
  endpoint: z.enum(['v1.0', 'beta']).optional().describe('Filter to a specific Graph endpoint'),
  mode: z.enum(['hybrid', 'semantic', 'keyword']).default('hybrid').describe('Search mode — hybrid degrades to keyword automatically without an OpenAI key'),
});

export async function handler(
  db: DatabaseSync,
  args: { query: string; limit?: number; offset?: number; endpoint?: 'v1.0' | 'beta'; mode?: 'hybrid' | 'semantic' | 'keyword' },
) {
  const offset = args.offset ?? 0;
  const { mode, results, has_more, capped } = await hybridSearch(db, args.query, {
    endpoint: args.endpoint,
    limit: args.limit,
    offset,
    mode: args.mode,
  });

  // A ranked search has no meaningful total, so the envelope is returned/offset/next_offset.
  const rows = results.map((row) => toSummary(row as unknown as Record<string, unknown>));
  const { payload } = fitRows(rows, (kept) => {
    const more = has_more || kept.length < rows.length;
    return {
      query: args.query,
      mode,
      returned: kept.length,
      offset,
      next_offset: more ? offset + kept.length : null,
      ...(capped && !more ? { capped_at: SEARCH_WINDOW, note: `Only the best ${SEARCH_WINDOW} matches are ranked; more exist. Refine the query or add an endpoint filter to reach them.` } : {}),
      results: kept,
    };
  });

  return jsonResult(payload);
}
