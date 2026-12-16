import { z } from 'zod';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { CHANGE_SUMMARY_COLUMNS, changeOverview, toSummary } from '../change-rows.js';
import { fitRows, jsonResult, lazy, page } from './respond.js';

export const name = 'get_recent_changes';
export const description =
  'Structured, filterable query over the change history — filter by date, endpoint, object type/name, change kind, and source. ' +
  'Returns compact rows, newest first, with total_count and next_offset: pass next_offset back as offset for the next page. ' +
  'When only part of the result is returned, an overview (counts by change kind, busiest objects, date range) describes all of it. ' +
  'Rows never carry the CSDL diff — raw_diff_chars says one exists; get_change_detail returns it.';

export const inputSchema = z.object({
  since: z.string().optional().describe('ISO date (YYYY-MM-DD); defaults to 7 days ago'),
  endpoint: z.enum(['v1.0', 'beta']).optional(),
  object_type: z.string().optional().describe('e.g. EntityType, EnumType, ComplexType, ObjectInstance'),
  object_name: z.string().optional().describe('e.g. group, user, conditionalAccessPolicy'),
  change_kind: z.enum(['added', 'removed', 'modified', 'renamed', 'deprecated']).optional(),
  source: z.enum(['seed-entra-ms', 'backfill-graph-changelog', 'self']).optional(),
  limit: z.number().int().min(1).max(200).default(50),
  offset: z.number().int().min(0).default(0).describe('Rows to skip — the next_offset of the previous page'),
});

type Args = {
  since?: string;
  endpoint?: 'v1.0' | 'beta';
  object_type?: string;
  object_name?: string;
  change_kind?: string;
  source?: string;
  limit?: number;
  offset?: number;
};

export function handler(db: DatabaseSync, args: Args) {
  const since = args.since ?? new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const conditions = ['snapshot_date >= ?'];
  const params: SQLInputValue[] = [since];

  if (args.endpoint) {
    conditions.push('endpoint = ?');
    params.push(args.endpoint);
  }
  if (args.object_type) {
    conditions.push('object_type = ?');
    params.push(args.object_type);
  }
  if (args.object_name) {
    conditions.push('lower(object_name) = lower(?)');
    params.push(args.object_name);
  }
  if (args.change_kind) {
    conditions.push('change_kind = ?');
    params.push(args.change_kind);
  }
  if (args.source) {
    conditions.push('source = ?');
    params.push(args.source);
  }

  const where = conditions.join(' AND ');
  const limit = Math.min(args.limit ?? 50, 200);
  const offset = args.offset ?? 0;

  const total = (db.prepare(`SELECT COUNT(*) AS c FROM changes WHERE ${where}`).get(...params) as { c: number }).c;
  // id breaks ties so pages never overlap: a whole day's rows share one detected_at.
  const rows = db
    .prepare(`SELECT ${CHANGE_SUMMARY_COLUMNS} FROM changes WHERE ${where} ORDER BY detected_at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(...params, limit, offset) as Array<Record<string, unknown>>;

  const overview = lazy(() => changeOverview(db, where, params, { topObjects: !args.object_name }));
  const { payload } = fitRows(rows.map((row) => toSummary(row)), (kept) => ({
    since,
    ...page(total, offset, kept.length),
    ...(kept.length < total ? { overview: overview() } : {}),
    results: kept,
  }));

  return jsonResult(payload);
}
