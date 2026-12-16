import { z } from 'zod';
import type { DatabaseSync } from 'node:sqlite';
import { buildEntityGraph, buildPermissionGraph, buildRoleGraph } from '../schema-graph.js';
import type { GraphResult } from '../schema-graph.js';
import { RESPONSE_TARGET_CHARS, jsonResult } from './respond.js';

export const name = 'schema_change_report';
export const description =
  'Structured JSON of a schema/permission/role graph (nodes + edges) with change-activity counts, for reasoning ' +
  'over — no UI. view="entity": Graph entity types (focus_object = an entity like "group"). view="permission": ' +
  'permission scopes and the entities they touch (focus_object = a permission like "User.Invite.All"). ' +
  'view="role": Entra roles, the permissions they grant, and the entities those touch (focus_object = a role like ' +
  '"User Administrator") — use this to compare what different roles can actually do. Omit focus_object for an ' +
  'overview of the most consequential entities/permissions/roles. Same data as visualize_schema_graph, without ' +
  'rendering it. A graph has no pages: when the requested limit would not fit one response it is reduced, ' +
  'truncated is set and limit_applied reports what was used — narrow with object_name to see a neighbourhood whole.';

export const inputSchema = z.object({
  view: z.enum(['entity', 'permission', 'role']).default('entity'),
  object_name: z.string().optional().describe('Focus node — an entity type, permission name, or role name depending on view'),
  endpoint: z.enum(['v1.0', 'beta']).default('v1.0').describe('Only applies to view=entity'),
  since: z.string().optional().describe('ISO date for the change-activity window; defaults to 30 days ago'),
  limit: z.number().int().min(5).max(100).optional(),
});

/**
 * The report as the model reads it. An edge's id is its other four fields joined with "|" —
 * the app needs it to de-duplicate across expansions, a reader does not, and it is a third of
 * every edge.
 */
function forReport(result: GraphResult) {
  return { ...result, edges: result.edges.map(({ source, kind, target, label }) => ({ source, kind, target, label })) };
}

export function handler(
  db: DatabaseSync,
  args: { view?: 'entity' | 'permission' | 'role'; object_name?: string; endpoint?: 'v1.0' | 'beta'; since?: string; limit?: number },
) {
  const view = args.view ?? 'entity';
  const build = (limit: number | undefined) =>
    view === 'permission'
      ? buildPermissionGraph(db, { focusObject: args.object_name, since: args.since, limit })
      : view === 'role'
        ? buildRoleGraph(db, { focusObject: args.object_name, since: args.since, limit })
        : buildEntityGraph(db, { endpoint: args.endpoint, focusObject: args.object_name, since: args.since, limit });

  const built = build(args.limit);
  if ('error' in built) return { content: [{ type: 'text' as const, text: JSON.stringify(built) }], isError: true };

  // The builders' own defaults fit comfortably; only an explicit, larger limit can overshoot.
  // Nodes and edges depend on each other, so the graph is rebuilt smaller, not sliced.
  let result = built;
  let report = forReport(result);
  let size = JSON.stringify(report).length;
  let applied = args.limit;
  for (let trying = args.limit; trying !== undefined && size > RESPONSE_TARGET_CHARS && trying > 5; ) {
    // From the node count when that is the lower of the two: an entity neighbourhood of 60
    // is untouched by any limit above 60, and each rebuild of one re-reads the snapshot.
    trying = Math.max(5, Math.floor(Math.min(trying, result.nodes.length) * 0.75));
    const next = build(trying);
    if ('error' in next) break;
    const nextSize = JSON.stringify(forReport(next)).length;
    // A lower limit that changes nothing is not adopted, only passed over: an overview's
    // limit counts roles or permissions, so it can sit above their total for several steps,
    // and a focused permission or role ignores it altogether (and is small without it).
    if (nextSize >= size) continue;
    applied = trying;
    result = next;
    report = forReport(next);
    size = nextSize;
  }

  if (applied !== args.limit) return jsonResult({ ...report, truncated: true, limit_requested: args.limit, limit_applied: applied });
  return jsonResult(report);
}
