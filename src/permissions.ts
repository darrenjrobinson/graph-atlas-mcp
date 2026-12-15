import type { DatabaseSync } from 'node:sqlite';

interface PermissionRow {
  permission_name: string;
  app_identifier: string | null;
  delegated_identifier: string | null;
  display_text: string | null;
  admin_consent_required_app: number | null;
  admin_consent_required_delegated: number | null;
  graph_endpoints: string;
  resources: string;
  combined_with: string | null;
}

export interface PermissionContext {
  permission_name: string;
  app_identifier: string | null;
  delegated_identifier: string | null;
  display_text: string | null;
  admin_consent_required: boolean;
  graph_endpoints: string[];
  /** Endpoints matching the request (after endpoint_filter) — what offset pages through. */
  graph_endpoints_total_count: number;
  graph_endpoints_offset: number;
  graph_endpoints_next_offset: number | null;
  graph_endpoints_truncated: boolean;
  /** Present only with endpoint_filter: how many endpoints there are before it. */
  graph_endpoints_unfiltered_count?: number;
  /** HTTP method -> endpoint count, over every endpoint (before endpoint_filter and paging). */
  graph_endpoints_by_method: Record<string, number>;
  combined_with: string[] | null;
  grantable_by: string[];
}

// Broad permissions list hundreds of endpoints (DeviceManagementConfiguration.ReadWrite.All has
// 1,961, 238KB on its own) — one MCP tool response returning the full list for many permissions
// at once produced a 417KB payload in testing (get_permission_context for object_name="user",
// 192 matching permissions), which is almost certainly what caused a real MCP transport
// disconnect a user hit. So endpoints are paged, never dumped: a short sample per permission
// when many permissions are listed, a long page when one permission is asked for by name, and
// in both cases the total, a per-method breakdown and a next_offset to reach the rest.
const ENDPOINTS_PER_LISTED_PERMISSION = 10;
const ENDPOINTS_PER_NAMED_PERMISSION = 100;
const MAX_ENDPOINTS_PER_PAGE = 200;
// A page is also bounded by size: endpoints average 120 characters, but 200 long ones would
// by themselves pass the response target (tools/respond.ts), and a single permission is one
// row that fitRows cannot trim.
const ENDPOINT_PAGE_BUDGET_CHARS = 18_000;
const MAX_PERMISSIONS_PER_QUERY = 25;

export interface EndpointPaging {
  /** Endpoints per permission; the default depends on whether one permission was named. */
  endpointsLimit?: number;
  endpointsOffset?: number;
  /** Case-insensitive substring of "METHOD /path", e.g. "/users" or "POST". */
  endpointFilter?: string;
}

function pluralize(name: string): string {
  if (/[sxz]$|[cs]h$/i.test(name)) return `${name}es`;
  if (/[^aeiou]y$/i.test(name)) return `${name.slice(0, -1)}ies`;
  return `${name}s`;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  let intersection = 0;
  for (const x of a) if (b.has(x)) intersection++;
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function pageEndpoints(endpoints: string[], paging: EndpointPaging, defaultLimit: number) {
  const byMethod: Record<string, number> = {};
  for (const e of endpoints) {
    const method = e.slice(0, e.indexOf(' ')) || 'OTHER';
    byMethod[method] = (byMethod[method] ?? 0) + 1;
  }

  const needle = paging.endpointFilter?.trim().toLowerCase();
  const matching = needle ? endpoints.filter((e) => e.toLowerCase().includes(needle)) : endpoints;
  const limit = Math.min(Math.max(1, paging.endpointsLimit ?? defaultLimit), MAX_ENDPOINTS_PER_PAGE);
  const offset = Math.min(Math.max(0, paging.endpointsOffset ?? 0), matching.length);
  const shown: string[] = [];
  let used = 0;
  for (const e of matching.slice(offset, offset + limit)) {
    if (shown.length > 0 && used + e.length > ENDPOINT_PAGE_BUDGET_CHARS) break;
    shown.push(e);
    used += e.length;
  }
  const next = offset + shown.length;

  return {
    graph_endpoints: shown,
    graph_endpoints_total_count: matching.length,
    graph_endpoints_offset: offset,
    graph_endpoints_next_offset: next < matching.length ? next : null,
    graph_endpoints_truncated: shown.length < matching.length,
    ...(needle ? { graph_endpoints_unfiltered_count: endpoints.length } : {}),
    graph_endpoints_by_method: byMethod,
  };
}

function toPermissionContext(
  db: DatabaseSync,
  row: PermissionRow,
  endpoints: string[],
  paging: EndpointPaging,
  defaultEndpointsLimit: number,
): PermissionContext {
  const roleLookupStmt = db.prepare(`
    SELECT r.role_name FROM role_permission_map m
    JOIN roles r ON r.template_id = m.role_template_id
    WHERE m.permission_name = ?
    ORDER BY r.role_name
  `);

  return {
    permission_name: row.permission_name,
    app_identifier: row.app_identifier,
    delegated_identifier: row.delegated_identifier,
    display_text: row.display_text,
    admin_consent_required: Boolean(row.admin_consent_required_app || row.admin_consent_required_delegated),
    ...pageEndpoints(endpoints, paging, defaultEndpointsLimit),
    combined_with: row.combined_with ? JSON.parse(row.combined_with) : null,
    grantable_by: (roleLookupStmt.all(row.permission_name) as Array<{ role_name: string }>).map((r) => r.role_name),
  };
}

/**
 * Permissions whose `resources` list includes objectName, enriched with grantable_by roles
 * (PRD §6.5/§6.7). Shared by get_permission_context and get_change_detail so both tools stay
 * consistent — see README known limitations re: the role<->permission heuristic.
 *
 * Results are paged (MAX_PERMISSIONS_PER_QUERY by default), sorted by resource_count ascending
 * (fewer total resources = more specific to this object) so the narrowest, most relevant
 * permissions come first rather than an arbitrary (e.g. alphabetical) slice burying them behind
 * mega-broad ones like Directory.ReadWrite.All. `offset` reaches the rest.
 */
export function getPermissionsForObject(
  db: DatabaseSync,
  objectName: string,
  opts: { permissionName?: string; limit?: number; offset?: number } & EndpointPaging = {},
): { permissions: PermissionContext[]; total_matching_count: number } {
  const objectLower = objectName.toLowerCase();
  const objectPlural = pluralize(objectLower);
  const limit = Math.min(opts.limit ?? MAX_PERMISSIONS_PER_QUERY, 50);
  const offset = Math.max(0, opts.offset ?? 0);
  // Naming the permission is asking about that one, so its endpoints get the long page.
  const defaultEndpointsLimit = opts.permissionName ? ENDPOINTS_PER_NAMED_PERMISSION : ENDPOINTS_PER_LISTED_PERMISSION;

  const conditions = ['lower(resources) LIKE ?'];
  const params: unknown[] = [`%"${objectLower}"%`];
  if (opts.permissionName) {
    // NOCASE to match the case-insensitive resources filter above — permissionName is
    // caller-supplied, so an exact-case comparison here silently returned nothing.
    conditions.push('permission_name = ? COLLATE NOCASE');
    params.push(opts.permissionName);
  }

  const rows = db
    .prepare(`SELECT * FROM permissions WHERE ${conditions.join(' AND ')}`)
    .all(...(params as never[])) as unknown as PermissionRow[];

  const withResourceCount = rows.map((row) => ({ row, resourceCount: (JSON.parse(row.resources || '[]') as string[]).length }));
  withResourceCount.sort((a, b) => a.resourceCount - b.resourceCount || a.row.permission_name.localeCompare(b.row.permission_name));

  const permissions = withResourceCount.slice(offset, offset + limit).map(({ row }) => {
    const allEndpoints: string[] = JSON.parse(row.graph_endpoints || '[]');
    const filtered = allEndpoints.filter((e) => e.toLowerCase().includes(objectLower) || e.toLowerCase().includes(objectPlural));
    return toPermissionContext(db, row, filtered.length > 0 ? filtered : allEndpoints, opts, defaultEndpointsLimit);
  });

  return { permissions, total_matching_count: rows.length };
}

export interface RelatedPermission {
  permission_name: string;
  display_text: string | null;
  resource_count: number;
  admin_consent_required: boolean;
  is_ownership_scoped: boolean;
  resource_overlap: number;
}

/**
 * For a known permission, find others touching an overlapping set of resources — for
 * "what's a less-privileged alternative to X" questions (PRD §6.7's "combined permissions"
 * angle, extended). Deliberately does NOT rank or claim to compute "least privilege" — resource
 * COUNT isn't the only privilege axis. E.g. Application.ReadWrite.OwnedBy touches ~60 resource
 * types (more than Synchronization.ReadWrite.All's ~13) while still being the documented
 * lower-privilege choice for provisioning automation, because it scopes to owned objects only —
 * an instance-level restriction this data can't see. `is_ownership_scoped` (derived from the
 * permission name containing "OwnedBy") is surfaced as an honest, verifiable signal instead of
 * a fabricated privilege score — the caller should reason over these fields, not treat sort
 * order as a recommendation.
 */
export function getRelatedPermissions(
  db: DatabaseSync,
  permissionName: string,
  paging: EndpointPaging = {},
): { target: PermissionContext; related: RelatedPermission[] } | null {
  // NOCASE: permissionName comes straight from the get_permission_context tool argument.
  const targetRow = db.prepare('SELECT * FROM permissions WHERE permission_name = ? COLLATE NOCASE').get(permissionName) as
    | PermissionRow
    | undefined;
  if (!targetRow) return null;
  const target = toPermissionContext(db, targetRow, JSON.parse(targetRow.graph_endpoints || '[]'), paging, ENDPOINTS_PER_NAMED_PERMISSION);
  const targetResources = new Set<string>(JSON.parse(targetRow.resources ?? '[]'));

  const others = db
    .prepare('SELECT permission_name, display_text, resources, admin_consent_required_app, admin_consent_required_delegated FROM permissions WHERE permission_name != ?')
    .all(permissionName) as Array<{
      permission_name: string;
      display_text: string | null;
      resources: string;
      admin_consent_required_app: number | null;
      admin_consent_required_delegated: number | null;
    }>;

  const related = others
    .map((row) => {
      const resources: string[] = JSON.parse(row.resources || '[]');
      const overlap = jaccard(targetResources, new Set(resources));
      return {
        permission_name: row.permission_name,
        display_text: row.display_text,
        resource_count: resources.length,
        admin_consent_required: Boolean(row.admin_consent_required_app || row.admin_consent_required_delegated),
        is_ownership_scoped: /ownedby/i.test(row.permission_name),
        resource_overlap: Math.round(overlap * 100) / 100,
      };
    })
    .filter((r) => r.resource_overlap > 0.2)
    .sort((a, b) => b.resource_overlap - a.resource_overlap || a.resource_count - b.resource_count);

  return { target, related: related.slice(0, 15) };
}
