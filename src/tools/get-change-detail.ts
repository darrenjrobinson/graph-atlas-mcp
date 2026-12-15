import { z } from 'zod';
import type { DatabaseSync } from 'node:sqlite';
import { getPermissionsForObject } from '../permissions.js';
import { CHANGE_SUMMARY_COLUMNS, describeRawDiff, rawWindow, toSummary } from '../change-rows.js';
import { fitRows, jsonError, jsonResult, page } from './respond.js';

export const name = 'get_change_detail';
export const description =
  'Full detail for a single change record: what changed in the CSDL, related changes from the same snapshot/object, ' +
  'and permission context (required permissions, admin consent, grantable-by roles — see get_permission_context for the ' +
  'heuristic caveat). The CSDL comes back as a diff by default (raw_diff="diff"): the child elements added and removed ' +
  'between the two versions. raw_diff="full" returns the stored before/after text instead, in windows — pass ' +
  'raw.next_offset back as raw_offset until it is null. related_changes is paged the same way with related_offset.';

export const inputSchema = z.object({
  change_id: z.number().int().describe('Change record ID'),
  raw_diff: z
    .enum(['diff', 'full', 'none'])
    .default('diff')
    .describe('diff = elements added/removed (default); full = the stored {current, previous} CSDL text, windowed; none = omit'),
  raw_offset: z.number().int().min(0).default(0).describe('With raw_diff="full": character offset — the raw.next_offset of the previous window'),
  related_offset: z.number().int().min(0).default(0).describe('Related changes to skip — the related.next_offset of the previous page'),
});

const RELATED_PAGE = 25;

export function handler(
  db: DatabaseSync,
  args: { change_id: number; raw_diff?: 'diff' | 'full' | 'none'; raw_offset?: number; related_offset?: number },
) {
  const row = db.prepare(`SELECT ${CHANGE_SUMMARY_COLUMNS}, raw_diff FROM changes WHERE id = ?`).get(args.change_id) as
    | (Record<string, unknown> & { snapshot_date: string; object_name: string | null; id: number; raw_diff: string | null })
    | undefined;
  if (!row) return jsonError(`No change record with id ${args.change_id}`);

  const change = toSummary(row, { full: true });
  const mode = args.raw_diff ?? 'diff';

  // A window of the stored text is the whole response: the rest was served with the first
  // call, and repeating it beside each 20,000-character window would double every page.
  if (mode === 'full') {
    if (!row.raw_diff) return jsonResult({ change, raw: null, note: 'This change has no stored CSDL diff.' });
    return jsonResult({ change, raw: rawWindow(row.raw_diff, args.raw_offset ?? 0) });
  }

  const relatedOffset = args.related_offset ?? 0;
  const relatedWhere = 'snapshot_date = ? AND object_name IS ? AND id != ?';
  const relatedParams = [row.snapshot_date, row.object_name, row.id] as const;
  const relatedTotal = (db.prepare(`SELECT COUNT(*) AS c FROM changes WHERE ${relatedWhere}`).get(...relatedParams) as { c: number }).c;
  const related = db
    .prepare(`SELECT ${CHANGE_SUMMARY_COLUMNS} FROM changes WHERE ${relatedWhere} ORDER BY detected_at ASC, id ASC LIMIT ? OFFSET ?`)
    .all(...relatedParams, RELATED_PAGE, relatedOffset) as Array<Record<string, unknown>>;

  const diff = mode === 'diff' && row.raw_diff ? describeRawDiff(row.raw_diff) : undefined;
  const permissionContext = row.object_name ? getPermissionsForObject(db, row.object_name, { limit: 10 }).permissions : [];

  const { payload } = fitRows(related.map((r) => toSummary(r)), (kept) => ({
    change,
    ...(diff ? { diff } : {}),
    related: page(relatedTotal, relatedOffset, kept.length),
    related_changes: kept,
    permission_context: permissionContext,
  }));

  return jsonResult(payload);
}
