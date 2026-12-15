import { z } from 'zod';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { normalizeSince } from '../schema-graph.js';
import { ok } from './app-helpers.js';

export const name = 'get_node_timeline';
export const description =
  'Compact newest-first change timeline for one schema object, sized for the visualizer detail panel. ' +
  'App-facing companion to get_object_history.';

export const inputSchema = z.object({
  node_id: z.string().describe('Entity type name (case-insensitive)'),
  endpoint: z.enum(['v1.0', 'beta']).optional(),
  since: z.string().optional().describe('ISO date or day count (e.g. "90")'),
  limit: z.number().int().min(1).max(50).default(20),
});

const DESCRIPTION_CLIP_CHARS = 400;

export function handler(db: DatabaseSync, args: { node_id: string; endpoint?: 'v1.0' | 'beta'; since?: string; limit?: number }) {
  // object_name casing differs across sources (CSDL camelCase vs lowercase URL slugs) — match
  // case-insensitively, same as get_object_history.
  const conditions = ['lower(object_name) = lower(?)'];
  const params: SQLInputValue[] = [args.node_id];

  if (args.endpoint) {
    conditions.push('endpoint = ?');
    params.push(args.endpoint);
  }
  if (args.since) {
    conditions.push('snapshot_date >= ?');
    params.push(normalizeSince(args.since));
  }

  const where = conditions.join(' AND ');
  const total = (db.prepare(`SELECT COUNT(*) c FROM changes WHERE ${where}`).get(...params) as { c: number }).c;
  // No changes is an answer, not a failure: most entity types have none in any given window.
  // As an error it reached the app as a red line in the status bar and nothing in the panel
  // the History button sits in, which read as the button doing nothing.
  if (total === 0) {
    return ok(`${args.node_id}: no recorded changes${args.since ? ` since ${normalizeSince(args.since)}` : ''}`, { object: args.node_id, total: 0, events: [] });
  }

  const limit = args.limit ?? 20;
  const events = db
    .prepare(
      `SELECT snapshot_date, endpoint, change_kind, property_name, description FROM changes
       WHERE ${where} ORDER BY snapshot_date DESC, detected_at DESC LIMIT ?`,
    )
    .all(...params, limit) as Array<{
    snapshot_date: string;
    endpoint: string;
    change_kind: string;
    property_name: string | null;
    description: string | null;
  }>;

  // Backfilled changelog prose runs to 4,000+ characters an event — 50 of those is 200KB into
  // a side panel that shows a line each.
  for (const ev of events) {
    if (ev.description && ev.description.length > DESCRIPTION_CLIP_CHARS) ev.description = `${ev.description.slice(0, DESCRIPTION_CLIP_CHARS)}…`;
  }

  return ok(`${args.node_id}: ${total} change(s), returning ${events.length}`, { object: args.node_id, total, events });
}
