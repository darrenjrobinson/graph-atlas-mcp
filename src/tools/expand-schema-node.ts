import { z } from 'zod';
import type { DatabaseSync } from 'node:sqlite';
import { entityNeighborhoodDelta, entityRolesDelta, entityUsageDelta, permissionDelta, roleDelta } from '../schema-graph.js';
import { ok, fail, deltaText, fitGraph } from './app-helpers.js';

export const name = 'expand_schema_node';
export const description =
  'Expand one node of the schema graph and return a {nodes, edges, message} delta to merge into the ' +
  'canvas — the interactive companion to visualize_schema_graph. kind="EntityType" with view="entity" ' +
  'returns the schema neighborhood (navigation targets, base type, referrers); with view="permission" ' +
  'the permissions that touch the entity; with view="role" those permissions plus the roles granting ' +
  'them (heuristic role map). kind="Permission" returns touched entities plus the roles granting it. ' +
  'kind="Role" returns granted permissions and their entities.';

export const inputSchema = z.object({
  node_id: z.string().describe('Node id — a lowercase entity type, or a permission or role name (casing ignored)'),
  kind: z.enum(['EntityType', 'Permission', 'Role']),
  view: z.enum(['entity', 'permission', 'role']).default('entity').describe('Steers EntityType expansion: schema neighborhood vs permission usage'),
  endpoint: z.enum(['v1.0', 'beta']).default('v1.0').describe('Only applies to EntityType schema neighborhoods'),
  since: z.string().optional().describe('Change-activity window — ISO date or day count (e.g. "30")'),
});

export function handler(
  db: DatabaseSync,
  args: { node_id: string; kind: 'EntityType' | 'Permission' | 'Role'; view?: 'entity' | 'permission' | 'role'; endpoint?: 'v1.0' | 'beta'; since?: string },
) {
  const view = args.view ?? 'entity';
  // Only the schema neighbourhood takes a limit — it is the one expansion whose size the
  // schema decides (the others are held by the caps in schema-graph.ts).
  const build = (limit: number | undefined) =>
    args.kind === 'Role'
      ? roleDelta(db, { nodeId: args.node_id, since: args.since })
      : args.kind === 'Permission'
        ? permissionDelta(db, { nodeId: args.node_id, since: args.since })
        : view === 'entity'
          ? entityNeighborhoodDelta(db, { nodeId: args.node_id, endpoint: args.endpoint, since: args.since, limit })
          : view === 'role'
            ? entityRolesDelta(db, { nodeId: args.node_id, since: args.since })
            : entityUsageDelta(db, { nodeId: args.node_id, since: args.since });

  const result = fitGraph(build, (delta) => ok(deltaText(delta), delta as unknown as Record<string, unknown>));
  return 'error' in result ? fail(result.error) : result;
}
