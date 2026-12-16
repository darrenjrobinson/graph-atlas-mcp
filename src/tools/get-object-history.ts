import { z } from 'zod';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { CHANGE_SUMMARY_COLUMNS, changeOverview, toSummary } from '../change-rows.js';
import { fitRows, jsonResult, lazy, page } from './respond.js';

export const name = 'get_object_history';
export const description =
  'Change history for a specific Graph object type, oldest to newest — "what has happened to X over time?" ' +
  'Returns compact rows with total_count and next_offset: pass next_offset back as offset for the next page, or set ' +
  'order="desc" to start from the newest. When only part of the history is returned, an overview (counts by change kind, ' +
  'first and last date) describes all of it. Rows never carry the CSDL diff — raw_diff_chars says one exists; ' +
  'get_change_detail returns it.';

export const inputSchema = z.object({
  object_name: z.string().describe('e.g. group, application, accessPackage, conditionalAccessPolicy'),
  endpoint: z.enum(['v1.0', 'beta']).optional(),
  since: z.string().optional().describe('ISO date (YYYY-MM-DD)'),
  order: z.enum(['asc', 'desc']).default('asc').describe('asc = oldest first (default), desc = newest first'),
  limit: z.number().int().min(1).max(200).default(50),
  offset: z.number().int().min(0).default(0).describe('Rows to skip — the next_offset of the previous page'),
});

export function handler(
  db: DatabaseSync,
  args: { object_name: string; endpoint?: 'v1.0' | 'beta'; since?: string; order?: 'asc' | 'desc'; limit?: number; offset?: number },
) {
  // object_name casing differs across sources — seed data keeps CSDL casing (accessPackageSuggestion),
  // backfill data uses lowercase URL slugs (accesspackagesuggestion) — match case-insensitively.
  const conditions = ['lower(object_name) = lower(?)'];
  const params: SQLInputValue[] = [args.object_name];

  if (args.endpoint) {
    conditions.push('endpoint = ?');
    params.push(args.endpoint);
  }
  if (args.since) {
    conditions.push('snapshot_date >= ?');
    params.push(args.since);
  }

  const where = conditions.join(' AND ');
  const dir = args.order === 'desc' ? 'DESC' : 'ASC';
  const limit = Math.min(args.limit ?? 50, 200);
  const offset = args.offset ?? 0;

  const total = (db.prepare(`SELECT COUNT(*) AS c FROM changes WHERE ${where}`).get(...params) as { c: number }).c;
  // id breaks ties so pages never overlap — one snapshot can hold dozens of changes to one object.
  const rows = db
    .prepare(
      `SELECT ${CHANGE_SUMMARY_COLUMNS} FROM changes WHERE ${where}
       ORDER BY snapshot_date ${dir}, detected_at ${dir}, id ${dir} LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset) as Array<Record<string, unknown>>;

  const overview = lazy(() => changeOverview(db, where, params));
  const { payload } = fitRows(rows.map((row) => toSummary(row)), (kept) => ({
    object_name: args.object_name,
    order: args.order ?? 'asc',
    ...page(total, offset, kept.length),
    ...(kept.length < total ? { overview: overview() } : {}),
    history: kept,
  }));

  return jsonResult(payload);
}
