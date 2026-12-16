// Prints the size of each tool's response for the largest cases a real database produces —
// the table behind the response budget in src/tools/respond.ts. Run it before and after a
// change that touches what tools return:
//
//   npm run build && npm run measure
//
// Reads the same database the server would (GRAPH_ATLAS_DB, else the cache at
// ~/.graph-atlas-mcp, else ./graph-atlas.db), read-only, and calls the built handlers in
// dist/ directly. search_changes runs in keyword mode so nothing leaves the machine.
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const DIST_TOOLS = new URL('../dist/tools/', import.meta.url);

function resolveDbPath() {
  if (process.env.GRAPH_ATLAS_DB) return process.env.GRAPH_ATLAS_DB;
  const cache = join(homedir(), '.graph-atlas-mcp', 'graph-atlas.db');
  if (existsSync(cache)) return cache;
  return join(process.cwd(), 'graph-atlas.db');
}

const dbPath = resolveDbPath();
if (!existsSync(dbPath)) {
  console.error(`No database at ${dbPath} — set GRAPH_ATLAS_DB.`);
  process.exit(1);
}
const db = new DatabaseSync(dbPath, { readOnly: true });
const { resultChars, RESPONSE_TARGET_CHARS, RESPONSE_CEILING_CHARS } = await import(new URL('respond.js', DIST_TOOLS).href);

// The worst cases are found in the data, not hard-coded, so the table stays honest as it grows.
const one = (sql, ...params) => db.prepare(sql).get(...params);
const busiest = one(
  `SELECT object_name AS name FROM changes WHERE object_name IS NOT NULL
   GROUP BY lower(object_name) ORDER BY SUM(length(coalesce(raw_diff, ''))) DESC LIMIT 1`,
)?.name;
const biggestChange = one(`SELECT id FROM changes ORDER BY length(coalesce(raw_diff, '')) DESC LIMIT 1`)?.id;
const widestPermission = one(`SELECT permission_name AS name FROM permissions ORDER BY length(coalesce(graph_endpoints, '')) DESC LIMIT 1`)?.name;
const busiestWords = (busiest ?? 'group').replace(/^.*\./, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2');

const cases = [
  ['get-object-history', { object_name: busiest }],
  ['get-object-history', { object_name: busiest, limit: 200 }],
  ['get-object-history', { object_name: 'group' }],
  ['get-recent-changes', {}],
  ['get-recent-changes', { since: '2020-01-01', limit: 200 }],
  ['get-recent-changes', { since: '2020-01-01', limit: 200, source: 'seed-entra-ms' }],
  ['search-changes', { query: busiestWords, mode: 'keyword' }],
  ['search-changes', { query: busiestWords, mode: 'keyword', limit: 50 }],
  ['get-change-detail', { change_id: biggestChange }],
  ['get-change-detail', { change_id: biggestChange, raw_diff: 'full' }],
  ['get-permission-context', { object_name: 'user' }],
  ['get-permission-context', { object_name: 'user', limit: 50 }],
  ['get-permission-context', { object_name: 'user', limit: 50, endpoints_limit: 200 }],
  ['get-permission-context', { permission_name: widestPermission }],
  ['get-permission-context', { permission_name: widestPermission, endpoints_limit: 200 }],
  ['schema-change-report', {}],
  ['schema-change-report', { limit: 100 }],
  ['schema-change-report', { limit: 100, endpoint: 'beta' }],
  ['schema-change-report', { view: 'role', limit: 100 }],
  ['schema-change-report', { view: 'permission', limit: 100 }],
  ['visualize-schema-graph', { focus_object: 'user' }],
  ['expand-schema-node', { node_id: 'user', kind: 'EntityType' }],
  ['expand-schema-node', { node_id: 'user', kind: 'EntityType', view: 'role' }],
  ['get-node-timeline', { node_id: busiest, limit: 50 }],
  ['get-snapshot-summary', {}],
];

console.log(`database: ${dbPath}`);
console.log(`target ${RESPONSE_TARGET_CHARS} chars, ceiling ${RESPONSE_CEILING_CHARS} chars\n`);

let worst = 0;
for (const [tool, args] of cases) {
  const { handler } = await import(new URL(`${tool}.js`, DIST_TOOLS).href);
  const chars = resultChars(await handler(db, args));
  worst = Math.max(worst, chars);
  const flag = chars > RESPONSE_CEILING_CHARS ? '  OVER CEILING' : chars > RESPONSE_TARGET_CHARS ? '  over target' : '';
  console.log(`${String(chars).padStart(9)}  ${tool.replaceAll('-', '_')} ${JSON.stringify(args)}${flag}`);
}

console.log(`\nlargest: ${worst} chars`);
process.exit(worst > RESPONSE_CEILING_CHARS ? 1 : 0);
