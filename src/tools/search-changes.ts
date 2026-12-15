import { z } from 'zod';
import type { DatabaseSync } from 'node:sqlite';
import { hybridSearch } from '../search.js';
import { toSummary } from '../change-rows.js';
import { fitRows, jsonResult } from './respond.js';

export const name = 'search_changes';
export const description =
  'Search Microsoft Graph API change history using natural-language or keyword queries across all sources ' +
  '(seed-entra-ms, backfill-graph-changelog, self). Hybrid BM25-style keyword + semantic search, fused via ' +
  'Reciprocal Rank Fusion; degrades to keyword-only without OPENAI_API_KEY configured. Returns compact rows, best ' +
  'match first; next_offset is set when more matches exist — pass it back as offset. Rows never carry the CSDL ' +
  'diff — raw_diff_chars says one exists; get_change_detail returns it.';

export const inputSchema = z.object({
  query: z.string().describe('Natural-language or keyword query, e.g. "groups API nesting", "ID Governance separation of duties"'),
  limit: z.number().int().min(1).max(50).default(10).describe('Max results (default 10, max 50)'),
  offset: z.number().int().min(0).max(200).default(0).describe('Results to skip — the next_offset of the previous page'),
  endpoint: z.enum(['v1.0', 'beta']).optional().describe('Filter to a specific Graph endpoint'),
  mode: z.enum(['hybrid', 'semantic', 'keyword']).default('hybrid').describe('Search mode — hybrid degrades to keyword automatically without an OpenAI key'),
});

export async function handler(
  db: DatabaseSync,
  args: { query: string; limit?: number; offset?: number; endpoint?: 'v1.0' | 'beta'; mode?: 'hybrid' | 'semantic' | 'keyword' },
) {
  const offset = args.offset ?? 0;
  const { mode, results, has_more } = await hybridSearch(db, args.query, {
    endpoint: args.endpoint,
    limit: args.limit,
    offset,
    mode: args.mode,
  });

  // A ranked search has no meaningful total, so the envelope is returned/offset/next_offset.
  const rows = results.map((row) => toSummary(row as unknown as Record<string, unknown>));
  const { payload } = fitRows(rows, (kept) => ({
    query: args.query,
    mode,
    returned: kept.length,
    offset,
    next_offset: has_more || kept.length < rows.length ? offset + kept.length : null,
    results: kept,
  }));

  return jsonResult(payload);
}
