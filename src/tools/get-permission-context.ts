import { z } from 'zod';
import type { DatabaseSync } from 'node:sqlite';
import { getPermissionsForObject, getRelatedPermissions } from '../permissions.js';
import { fitRows, jsonError, jsonResult, page } from './respond.js';

export const name = 'get_permission_context';
export const description =
  'Two modes. (1) Pass object_name: which permissions touch a Graph object, what each unlocks, who can grant them, ' +
  'and its recent changes. (2) Pass permission_name alone (e.g. when comparing "is there a less-privileged alternative ' +
  'to Synchronization.ReadWrite.All"): that permission\'s detail plus other permissions with overlapping resource scope, ' +
  'annotated with resource_count and is_ownership_scoped (OwnedBy-suffixed permissions restrict to owned objects only) ' +
  'so you can reason about the tradeoff yourself — this does NOT rank or claim to compute "least privilege" automatically, ' +
  'since resource-type count and instance-level ownership scoping are different privilege axes. ' +
  'Role<->permission cross-referencing is a heuristic correlation (no official Microsoft crosswalk exists) — treat ' +
  '"grantable_by" as a strong signal to verify, not ground truth. ' +
  'Both lists are paged. Permissions: total_count and next_offset — pass next_offset back as offset. Each permission\'s ' +
  'graph_endpoints: graph_endpoints_total_count, graph_endpoints_by_method and graph_endpoints_next_offset — name the ' +
  'permission and pass that back as endpoints_offset to walk a long list, or narrow it with endpoint_filter.';

export const inputSchema = z.object({
  object_name: z.string().optional().describe('e.g. administrativeUnit, user, group, accessPackage, synchronizationJob'),
  endpoint: z.enum(['v1.0', 'beta']).optional(),
  permission_name: z.string().optional().describe(
    'A specific permission scope, e.g. AdministrativeUnit.Read.All or Synchronization.ReadWrite.All. ' +
    'If object_name is omitted, returns this permission\'s detail plus resource-overlapping alternatives to compare.',
  ),
  limit: z.number().int().min(1).max(50).default(25).describe(
    'Max permissions to return when using object_name (sorted narrowest-first by resource count); broad objects like "user" can match 100+',
  ),
  offset: z.number().int().min(0).default(0).describe('Permissions to skip when using object_name — the next_offset of the previous page'),
  endpoints_limit: z.number().int().min(1).max(200).optional().describe(
    'graph_endpoints per permission. Default 10 when listing permissions for an object, 100 when permission_name is given',
  ),
  endpoints_offset: z.number().int().min(0).default(0).describe('graph_endpoints to skip — the graph_endpoints_next_offset of the previous page'),
  endpoint_filter: z.string().optional().describe('Only graph_endpoints containing this text (case-insensitive), e.g. "/users" or "POST"'),
});

type Args = {
  object_name?: string;
  endpoint?: 'v1.0' | 'beta';
  permission_name?: string;
  limit?: number;
  offset?: number;
  endpoints_limit?: number;
  endpoints_offset?: number;
  endpoint_filter?: string;
};

export function handler(db: DatabaseSync, args: Args) {
  if (!args.object_name && !args.permission_name) return jsonError('Provide object_name and/or permission_name.');

  const endpointPaging = { endpointsLimit: args.endpoints_limit, endpointsOffset: args.endpoints_offset, endpointFilter: args.endpoint_filter };

  if (!args.object_name && args.permission_name) {
    const result = getRelatedPermissions(db, args.permission_name, endpointPaging);
    if (!result) return jsonError(`No permission named ${args.permission_name}`);
    // A later endpoints page is asked for the endpoints; the alternatives came with the first.
    return jsonResult(args.endpoints_offset ? { target: result.target } : result);
  }

  const objectName = args.object_name as string;
  const offset = args.offset ?? 0;
  const { permissions, total_matching_count } = getPermissionsForObject(db, objectName, {
    permissionName: args.permission_name,
    limit: args.limit,
    offset,
    ...endpointPaging,
  });

  const changeConditions = ['lower(object_name) = ?'];
  const changeParams: unknown[] = [objectName.toLowerCase()];
  if (args.endpoint) {
    changeConditions.push('endpoint = ?');
    changeParams.push(args.endpoint);
  }
  const recentChanges = db
    .prepare(`
      SELECT id, property_name, change_kind, snapshot_date, endpoint FROM changes
      WHERE ${changeConditions.join(' AND ')}
      ORDER BY detected_at DESC, id DESC LIMIT 10
    `)
    .all(...(changeParams as never[]));

  const { payload } = fitRows(permissions, (kept) => ({
    object_name: objectName,
    ...page(total_matching_count, offset, kept.length),
    permissions: kept,
    recent_changes: recentChanges,
  }));

  return jsonResult(payload);
}
