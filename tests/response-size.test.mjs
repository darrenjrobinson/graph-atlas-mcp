// No tool may return more than RESPONSE_CEILING_CHARS, whatever is in the database, and a
// trimmed list must still be reachable in full. Both have failed before: get_permission_context
// dropped an MCP transport at 417KB, and once the seed rows' raw_diff filled in,
// get_object_history, search_changes and get_change_detail reached 1.8MB each
// (src/tools/respond.ts). The fixture is built to be worse than the real data on every axis
// that produced those: many changes to one object on one day, each carrying two full copies of
// a large enum's CSDL; a permission with 2,000 endpoints; an object 200 permissions touch.
//
// Runs against the built dist/ (pretest runs tsc) with an in-memory database. The schema-graph
// cases read the committed snapshots/, as the server does.

import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import * as sqliteVec from 'sqlite-vec';
import { SCHEMA_SQL, EMBEDDING_DIMENSIONS, openDbWithVec } from '../scripts/schema.js';
import { SEARCH_WINDOW } from '../dist/search.js';
import { RESPONSE_CEILING_CHARS, RESPONSE_TARGET_CHARS, fitRows, guard, page, resultChars } from '../dist/tools/respond.js';
import { childElements, elementDiff, rawWindow, toSummary } from '../dist/change-rows.js';
import { fitGraph } from '../dist/tools/app-helpers.js';
import * as getRecentChanges from '../dist/tools/get-recent-changes.js';
import * as getObjectHistory from '../dist/tools/get-object-history.js';
import * as searchChanges from '../dist/tools/search-changes.js';
import * as getChangeDetail from '../dist/tools/get-change-detail.js';
import * as getPermissionContext from '../dist/tools/get-permission-context.js';
import * as getSnapshotSummary from '../dist/tools/get-snapshot-summary.js';
import * as getNodeTimeline from '../dist/tools/get-node-timeline.js';
import * as schemaChangeReport from '../dist/tools/schema-change-report.js';
import * as visualizeSchemaGraph from '../dist/tools/visualize-schema-graph.js';
import * as expandSchemaNode from '../dist/tools/expand-schema-node.js';
import * as searchSchemaObjects from '../dist/tools/search-schema-objects.js';

// ---------- fixture ----------

const HOT_OBJECT = 'security.auditLogRecordType';
const HOT_DATE = '2026-10-09';
const HOT_CHANGES = 120;
const OTHER_CHANGES = 320;
const USER_PERMISSIONS = 200;
const BIG_PERMISSION = 'Big.ReadWrite.All';
const BIG_ENDPOINTS = 2000;

const member = (name, value) => `<Member Name="${name}" Value="${value}" />`;
const enumXml = (members) => `<EnumType Name="auditLogRecordType" xmlns="http://docs.oasis-open.org/odata/ns/edm">${members.join('')}</EnumType>`;
// ~470 members, ~24KB a copy: the size of the real security.auditLogRecordType.
const BASE_MEMBERS = Array.from({ length: 470 }, (_, i) => member(`RecordTypeNumber${i}WithALongName`, i));

/** raw_diff for hot change i: one member added, one removed, everything else unchanged. */
function hotRawDiff(i) {
  const previous = enumXml([...BASE_MEMBERS, member(`Removed_${i}`, 900 + i)]);
  const current = enumXml([...BASE_MEMBERS, member(`Added_${i}`, 900 + i)]);
  return JSON.stringify({ current, previous });
}

function buildDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA_SQL);

  const insertChange = db.prepare(
    `INSERT INTO changes (detected_at, endpoint, object_type, object_name, property_name, change_kind, change_target,
       old_value, new_value, description, raw_diff, snapshot_date, source)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  db.exec('BEGIN');
  // Every hot change shares one detected_at, so only the id tie-break keeps pages from overlapping.
  for (let i = 0; i < HOT_CHANGES; i++) {
    insertChange.run(
      `${HOT_DATE}T02:00:00Z`, 'beta', 'EnumType', HOT_OBJECT, `members[Added_${i}]`, i % 2 ? 'added' : 'removed', 'enum_value',
      'o'.repeat(800), 'n'.repeat(800), `changed members[Added_${i}] on ${HOT_OBJECT} (EnumType)`, hotRawDiff(i), HOT_DATE, 'seed-entra-ms',
    );
  }
  // Backfill-style rows: no diff, changelog prose for a description.
  for (let i = 0; i < OTHER_CHANGES; i++) {
    const day = String((i % 28) + 1).padStart(2, '0');
    insertChange.run(
      `2026-11-${day}T02:00:00Z`, i % 2 ? 'v1.0' : 'beta', 'EntityType', `thing${i % 40}`, `prop${i}`, 'added', 'property',
      null, '"Edm.String"', `Added the prop${i} property. ${'Changelog prose. '.repeat(i % 5 === 0 ? 260 : 4)}`, null, `2026-11-${day}`,
      i % 5 === 0 ? 'backfill-graph-changelog' : 'self',
    );
  }
  // A type added whole (no previous), a diff that isn't the expected JSON, and a user change.
  insertChange.run('2026-12-01T02:00:00Z', 'beta', 'EntityType', 'brandNewType', null, 'added', 'type', null, null, 'added brandNewType',
    JSON.stringify({ current: `<EntityType Name="brandNewType">${'<Property Name="p" Type="Edm.String" />'.repeat(600)}</EntityType>`, previous: null }),
    '2026-12-01', 'seed-entra-ms');
  insertChange.run('2026-12-01T02:00:00Z', 'beta', 'EntityType', 'oddType', null, 'modified', 'type', null, null, 'modified oddType',
    'not json at all '.repeat(3000), '2026-12-01', 'seed-entra-ms');
  insertChange.run('2026-12-02T02:00:00Z', 'v1.0', 'EntityType', 'user', 'newProp', 'added', 'property', null, '"Edm.String"', 'added newProp on user', null,
    '2026-12-02', 'self');
  // One changed child element far larger than the diff budget, on each side.
  const hugeChild = (tag) => `<EntityType Name="hugeChildType"><Property Name="p" Type="Edm.String"><Annotation Term="Core.LongDescription" String="${tag.repeat(35_000)}" /></Property></EntityType>`;
  insertChange.run('2026-12-03T02:00:00Z', 'beta', 'EntityType', 'hugeChildType', 'p', 'modified', 'property', null, null, 'modified p on hugeChildType',
    JSON.stringify({ current: hugeChild('ab'), previous: hugeChild('cd') }), '2026-12-03', 'seed-entra-ms');
  // Text that doubles when escaped, in every field at once, on an object with permission context.
  const quotes = '"\\'.repeat(50_000);
  const quotedChildren = (tag) => `<EnumType Name="x">${Array.from({ length: 300 }, (_, i) => `<Member Name="${tag}${i}" Value="${'"'.repeat(40)}" />`).join('')}</EnumType>`;
  insertChange.run('2026-12-04T02:00:00Z', 'v1.0', 'EntityType', 'user', 'quoted', 'modified', 'property', quotes, quotes, quotes,
    JSON.stringify({ current: quotedChildren('new'), previous: quotedChildren('old') }), '2026-12-04', 'seed-entra-ms');
  db.exec('COMMIT');

  const insertPermission = db.prepare(
    `INSERT INTO permissions (permission_name, app_identifier, delegated_identifier, display_text, description_app,
       admin_consent_required_app, admin_consent_required_delegated, graph_endpoints, resources, collected_at)
     VALUES (?, ?, ?, ?, ?, 1, 0, ?, ?, '2026-10-22')`,
  );
  const guid = (i) => `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`;
  db.exec('BEGIN');
  for (let i = 0; i < USER_PERMISSIONS; i++) {
    const endpoints = Array.from({ length: 30 }, (_, e) => `${e % 3 ? 'GET' : 'PATCH'} /users/{id}/segment${i}/navigationProperty${e}/andALongerTail`);
    const resources = ['user', ...Array.from({ length: i % 20 }, (_, r) => `resource${i}x${r}`)];
    insertPermission.run(`User.Perm${i}.All`, guid(i), guid(1000 + i), `Read and write the user's segment ${i} `.repeat(4), 'Allows the app to do things.',
      JSON.stringify(endpoints), JSON.stringify(resources));
  }
  const bigEndpoints = Array.from({ length: BIG_ENDPOINTS }, (_, e) =>
    `${['GET', 'POST', 'PATCH', 'DELETE'][e % 4]} /deviceManagement/configurationPolicies/{id}/settings/{id}/children${e}/withAVeryLongPathSegmentToPadTheLength`);
  insertPermission.run(BIG_PERMISSION, guid(5000), guid(5001), 'Read and write everything', 'Allows the app to do everything.',
    JSON.stringify(bigEndpoints), JSON.stringify(['user', ...Array.from({ length: 300 }, (_, r) => `bigResource${r}`)]));
  db.exec('COMMIT');

  const insertRole = db.prepare(`INSERT INTO roles (role_name, template_id, description, is_privileged, actions, collected_at) VALUES (?, ?, ?, ?, ?, '2026-10-22')`);
  const insertMap = db.prepare(`INSERT INTO role_permission_map (role_template_id, permission_name, grant_type) VALUES (?, ?, 'app')`);
  for (let r = 0; r < 20; r++) {
    insertRole.run(`Role Number ${r} Administrator`, `role-${r}`, 'Can manage a great many things. '.repeat(12), r % 2, JSON.stringify(['microsoft.directory/users/create']));
    insertMap.run(`role-${r}`, BIG_PERMISSION);
    for (let i = 0; i < USER_PERMISSIONS; i += 7) insertMap.run(`role-${r}`, `User.Perm${i}.All`);
  }

  const insertSnapshot = db.prepare(
    `INSERT INTO snapshots (snapshot_date, endpoint, csdl_hash, entity_count, property_count, enum_count, csdl_size_bytes, change_count) VALUES (?, ?, 'h', 1, 1, 1, 1, 1)`,
  );
  for (let d = 1; d <= 28; d++) for (const ep of ['v1.0', 'beta']) insertSnapshot.run(`2026-11-${String(d).padStart(2, '0')}`, ep);

  return db;
}

const db = buildDb();
const hotIds = db.prepare('SELECT id FROM changes WHERE object_name = ? ORDER BY id').all(HOT_OBJECT).map((r) => r.id);
const idOf = (objectName) => db.prepare('SELECT id FROM changes WHERE object_name = ? ORDER BY id').get(objectName).id;
const QUOTED_ID = db.prepare(`SELECT id FROM changes WHERE property_name = 'quoted'`).get().id;
const json = (result) => JSON.parse(result.content[0].text);

/** Follow next_offset to the end. `call` takes an offset and returns { rows, next }. */
async function pageThrough(call) {
  const all = [];
  let offset = 0;
  for (let pages = 0; offset !== null; pages++) {
    assert.ok(pages < 500, 'paging did not terminate');
    const { rows, next } = await call(offset);
    assert.ok(rows.length > 0, `page at offset ${offset} is empty`);
    all.push(...rows);
    if (next !== null) assert.equal(next, offset + rows.length, 'next_offset continues from this page');
    offset = next;
  }
  return all;
}

// ---------- the ceiling ----------

const WORST_CASES = [
  [getObjectHistory, { object_name: HOT_OBJECT }],
  [getObjectHistory, { object_name: HOT_OBJECT, limit: 200, order: 'desc' }],
  [getRecentChanges, { since: '2020-01-01', limit: 200 }],
  [getRecentChanges, { since: '2020-01-01', limit: 200, source: 'backfill-graph-changelog' }],
  [getRecentChanges, { since: '2020-01-01', limit: 200, object_name: HOT_OBJECT }],
  [searchChanges, { query: 'audit log record type members', mode: 'keyword', limit: 50 }],
  [searchChanges, { query: 'changelog prose property', mode: 'keyword', limit: 50, offset: 200 }],
  [getChangeDetail, { change_id: hotIds[0] }],
  [getChangeDetail, { change_id: hotIds[0], raw_diff: 'full' }],
  [getChangeDetail, { change_id: hotIds[0], raw_diff: 'none', related_offset: 100 }],
  [getChangeDetail, { change_id: idOf('brandNewType') }],
  [getChangeDetail, { change_id: idOf('oddType') }],
  [getChangeDetail, { change_id: idOf('user') }],
  [getChangeDetail, { change_id: idOf('hugeChildType') }],
  [getChangeDetail, { change_id: QUOTED_ID }],
  [getChangeDetail, { change_id: QUOTED_ID, raw_diff: 'full' }],
  [getPermissionContext, { object_name: 'user', limit: 50 }],
  [getPermissionContext, { object_name: 'user', limit: 50, endpoints_limit: 200 }],
  [getPermissionContext, { object_name: 'user', permission_name: BIG_PERMISSION, endpoints_limit: 200 }],
  [getPermissionContext, { permission_name: BIG_PERMISSION }],
  [getPermissionContext, { permission_name: BIG_PERMISSION, endpoints_limit: 200 }],
  [getSnapshotSummary, {}],
  [getNodeTimeline, { node_id: 'thing0', limit: 50 }],
  [getNodeTimeline, { node_id: HOT_OBJECT, limit: 50 }],
  [schemaChangeReport, {}],
  [schemaChangeReport, { limit: 100 }],
  [schemaChangeReport, { limit: 100, endpoint: 'beta' }],
  [schemaChangeReport, { limit: 100, object_name: 'directoryObject', endpoint: 'beta' }],
  [schemaChangeReport, { view: 'role', limit: 100 }],
  [schemaChangeReport, { view: 'permission', limit: 100 }],
  [schemaChangeReport, { view: 'role', object_name: 'Role Number 1 Administrator' }],
  [visualizeSchemaGraph, {}],
  [visualizeSchemaGraph, { view: 'role' }],
  [visualizeSchemaGraph, { view: 'permission', focus_object: BIG_PERMISSION }],
  // The densest neighbourhoods in the committed schema.
  ...['user', 'group', 'directoryObject', 'deviceManagement', 'entity'].flatMap((node_id) => [
    [visualizeSchemaGraph, { focus_object: node_id }],
    [expandSchemaNode, { node_id, kind: 'EntityType', endpoint: 'beta' }],
  ]),
  [expandSchemaNode, { node_id: 'user', kind: 'EntityType', view: 'role' }],
  [expandSchemaNode, { node_id: 'user', kind: 'EntityType', view: 'permission' }],
  [expandSchemaNode, { node_id: BIG_PERMISSION, kind: 'Permission' }],
  [expandSchemaNode, { node_id: 'Role Number 1 Administrator', kind: 'Role' }],
  [searchSchemaObjects, { query: 'us', limit: 25 }],
];

test('every tool stays under the response ceiling on its worst case', async () => {
  for (const [tool, args] of WORST_CASES) {
    const result = await tool.handler(db, args);
    const label = `${tool.name} ${JSON.stringify(args)}`;
    assert.ok(!result.isError, `${label} failed: ${result.content[0].text}`);
    const chars = resultChars(result);
    assert.ok(chars <= RESPONSE_CEILING_CHARS, `${label} is ${chars} chars, ceiling ${RESPONSE_CEILING_CHARS}`);
    assert.equal(guard(tool.name, result), result, `${label} passes the guard untouched`);
  }
});

test('the list tools fit the response target, not just the ceiling', async () => {
  for (const [tool, args] of WORST_CASES.filter(([t]) => [getObjectHistory, getRecentChanges, searchChanges, getChangeDetail, getPermissionContext, schemaChangeReport].includes(t))) {
    const result = await tool.handler(db, args);
    // A raw window is escaped a second time inside the response, so it alone may pass the target;
    // the all-quotes record is the ceiling's test, not the target's.
    if (args.raw_diff === 'full' || args.change_id === QUOTED_ID) continue;
    assert.ok(resultChars(result) <= RESPONSE_TARGET_CHARS, `${tool.name} ${JSON.stringify(args)} is ${resultChars(result)} chars`);
    assert.doesNotThrow(() => json(result), `${tool.name} returns one JSON document`);
  }
});

test('list rows never carry raw_diff, only its length', async () => {
  const history = json(getObjectHistory.handler(db, { object_name: HOT_OBJECT }));
  const recent = json(getRecentChanges.handler(db, { since: '2020-01-01', object_name: HOT_OBJECT }));
  const found = json(await searchChanges.handler(db, { query: 'auditLogRecordType', mode: 'keyword' }));
  const detail = json(getChangeDetail.handler(db, { change_id: hotIds[0] }));
  for (const row of [...history.history, ...recent.results, ...found.results, ...detail.related_changes]) {
    assert.ok(!('raw_diff' in row), 'no raw_diff on a list row');
    assert.ok(row.raw_diff_chars > 40_000, 'raw_diff_chars says a diff exists and how large');
    assert.equal(row.old_value.length, 301, 'long values are clipped');
    assert.equal(row.old_value_truncated, true);
  }
});

// ---------- nothing is lost to the trimming ----------

test('get_object_history pages through every change exactly once, in order', async () => {
  const first = json(getObjectHistory.handler(db, { object_name: HOT_OBJECT }));
  assert.equal(first.total_count, HOT_CHANGES);
  assert.ok(first.returned < HOT_CHANGES && first.next_offset === first.returned);
  assert.deepEqual(Object.values(first.overview.by_change_kind).reduce((a, b) => a + b, 0), HOT_CHANGES, 'the overview covers the whole history');
  assert.equal(first.overview.first_date, HOT_DATE);

  for (const order of ['asc', 'desc']) {
    const rows = await pageThrough((offset) => {
      const p = json(getObjectHistory.handler(db, { object_name: HOT_OBJECT, order, limit: 200, offset }));
      return { rows: p.history, next: p.next_offset };
    });
    assert.deepEqual(rows.map((r) => r.id), order === 'asc' ? hotIds : [...hotIds].reverse());
  }
});

test('get_recent_changes pages through every change exactly once', async () => {
  const total = db.prepare('SELECT COUNT(*) AS c FROM changes').get().c;
  const rows = await pageThrough((offset) => {
    const p = json(getRecentChanges.handler(db, { since: '2020-01-01', limit: 200, offset }));
    assert.equal(p.total_count, total);
    return { rows: p.results, next: p.next_offset };
  });
  assert.equal(rows.length, total);
  assert.equal(new Set(rows.map((r) => r.id)).size, total);

  const firstPage = json(getRecentChanges.handler(db, { since: '2020-01-01', limit: 200 }));
  assert.ok(firstPage.returned < 200, 'a 200-row page of long rows is trimmed to fit');
  assert.ok(firstPage.overview.top_objects.some((o) => o.object_name === HOT_OBJECT && o.changes === HOT_CHANGES));

  const whole = json(getRecentChanges.handler(db, { since: '2026-12-02', object_name: 'user', change_kind: 'added' }));
  assert.deepEqual([whole.total_count, whole.returned, whole.next_offset], [1, 1, null]);
  assert.ok(!('overview' in whole), 'no overview when the page is the whole result');
});

test('search_changes pages without repeating a result', async () => {
  const rows = await pageThrough(async (offset) => {
    const p = json(await searchChanges.handler(db, { query: 'auditLogRecordType', mode: 'keyword', limit: 50, offset }));
    return { rows: p.results, next: p.next_offset };
  });
  assert.deepEqual(rows.map((r) => r.id).sort((a, b) => a - b), hotIds);
});

test('search_changes accepts every next_offset it returns', async () => {
  // 320 matches at 50 a page: the continuation after offset 200 is 250, which a schema capped
  // at 200 rejected, leaving the last 70 matches unreachable.
  const rows = await pageThrough(async (offset) => {
    const args = searchChanges.inputSchema.parse({ query: 'changelog prose', mode: 'keyword', limit: 50, offset });
    const p = json(await searchChanges.handler(db, args));
    return { rows: p.results, next: p.next_offset };
  });
  assert.equal(new Set(rows.map((r) => r.id)).size, OTHER_CHANGES);
});

test('search_changes says so when there are more matches than it ranks', async () => {
  const many = new DatabaseSync(':memory:');
  many.exec(SCHEMA_SQL);
  const insert = many.prepare(
    `INSERT INTO changes (detected_at, endpoint, object_name, change_kind, description, snapshot_date) VALUES ('2026-12-01T02:00:00Z', 'beta', ?, 'added', 'zeta', '2026-12-01')`,
  );
  for (let i = 0; i < SEARCH_WINDOW + 20; i++) insert.run(`zetaThing${i}`);

  let last;
  const rows = await pageThrough(async (offset) => {
    const args = searchChanges.inputSchema.parse({ query: 'zeta', mode: 'keyword', limit: 50, offset });
    last = json(await searchChanges.handler(many, args));
    assert.ok(last.next_offset !== null || !('capped_at' in last) || offset + last.returned === SEARCH_WINDOW);
    return { rows: last.results, next: last.next_offset };
  });
  assert.equal(new Set(rows.map((r) => r.id)).size, SEARCH_WINDOW, 'the whole window is reachable');
  assert.equal(last.capped_at, SEARCH_WINDOW, 'and the last page says the ranking went on');
  assert.throws(() => searchChanges.inputSchema.parse({ query: 'zeta', offset: SEARCH_WINDOW }));

  const few = json(await searchChanges.handler(db, { query: 'brandNewType', mode: 'keyword' }));
  assert.ok(few.next_offset === null && !('capped_at' in few));
});

test('hybrid search pages are slices of one ranking', async (t) => {
  // Keyword and semantic rank the same rows in different orders. Fused from lists that grew
  // with the offset, a row deep in both overtook rows already served and page two repeated
  // page one. Runs the real path: sqlite-vec for the neighbours, the embeddings call stubbed.
  let vec;
  try {
    vec = openDbWithVec(DatabaseSync, sqliteVec, ':memory:');
  } catch (err) {
    t.skip(`sqlite-vec did not load here (${err.message})`);
    return;
  }
  const insert = vec.prepare(
    `INSERT INTO changes (detected_at, endpoint, object_name, change_kind, description, snapshot_date) VALUES ('2026-12-01T02:00:00Z', 'beta', ?, 'added', ?, '2026-12-01')`,
  );
  const embed = vec.prepare('INSERT INTO change_embeddings (rowid, embedding) VALUES (?, ?)');
  const direction = (angle) => {
    const v = new Float32Array(EMBEDDING_DIMENSIONS);
    v[0] = Math.cos(angle);
    v[1] = Math.sin(angle);
    return v;
  };
  const ROWS = 24;
  for (let i = 0; i < ROWS; i++) {
    // Keyword rank falls with i (fewer hits on "alpha"); semantic rank rises with it.
    const { lastInsertRowid } = insert.run(`thing${i}`, 'alpha '.repeat(ROWS - i));
    embed.run(BigInt(lastInsertRowid), Buffer.from(direction(((ROWS - i) / ROWS) * 1.5).buffer));
  }

  process.env.OPENAI_API_KEY = 'test-key';
  t.after(() => delete process.env.OPENAI_API_KEY);
  t.mock.method(globalThis, 'fetch', async () => ({ ok: true, status: 200, json: async () => ({ data: [{ embedding: Array.from(direction(0)) }] }) }));

  const whole = json(await searchChanges.handler(vec, { query: 'alpha', limit: 50 }));
  assert.equal(whole.mode, 'hybrid');
  assert.equal(whole.results.length, ROWS);

  for (const limit of [2, 5]) {
    const rows = await pageThrough(async (offset) => {
      const p = json(await searchChanges.handler(vec, { query: 'alpha', limit, offset }));
      return { rows: p.results, next: p.next_offset };
    });
    assert.deepEqual(rows.map((r) => r.id), whole.results.map((r) => r.id), `pages of ${limit} are the one ranking, in order`);
  }
});

test('get_change_detail pages through its related changes', async () => {
  const rows = await pageThrough((offset) => {
    const p = json(getChangeDetail.handler(db, { change_id: hotIds[0], raw_diff: 'none', related_offset: offset }));
    assert.equal(p.related.total_count, HOT_CHANGES - 1);
    return { rows: p.related_changes, next: p.related.next_offset };
  });
  assert.deepEqual(rows.map((r) => r.id), hotIds.slice(1));
});

test('get_permission_context pages through every permission touching an object', async () => {
  const rows = await pageThrough((offset) => {
    const p = json(getPermissionContext.handler(db, { object_name: 'user', limit: 50, offset }));
    assert.equal(p.total_count, USER_PERMISSIONS + 1);
    return { rows: p.permissions, next: p.next_offset };
  });
  assert.equal(new Set(rows.map((r) => r.permission_name)).size, USER_PERMISSIONS + 1);
  assert.equal(rows.at(-1).permission_name, BIG_PERMISSION, 'narrowest first: the broadest permission is last');
  assert.equal(rows[0].graph_endpoints.length, 10, 'a short sample of endpoints per listed permission');
  assert.equal(rows[0].graph_endpoints_total_count, 30);
});

// ---------- one permission's endpoints ----------

test("a named permission's endpoints page through to all of them", async () => {
  const first = json(getPermissionContext.handler(db, { permission_name: BIG_PERMISSION })).target;
  assert.equal(first.graph_endpoints.length, 100, 'naming the permission gets the long page');
  assert.equal(first.graph_endpoints_total_count, BIG_ENDPOINTS);
  assert.deepEqual(first.graph_endpoints_by_method, { GET: 500, POST: 500, PATCH: 500, DELETE: 500 });
  assert.equal(first.grantable_by.length, 20);

  const endpoints = await pageThrough((offset) => {
    const p = json(getPermissionContext.handler(db, { permission_name: BIG_PERMISSION, endpoints_limit: 200, endpoints_offset: offset }));
    assert.ok(offset === 0 ? Array.isArray(p.related) : !('related' in p), 'alternatives come with the first page only');
    return { rows: p.target.graph_endpoints, next: p.target.graph_endpoints_next_offset };
  });
  assert.equal(endpoints.length, BIG_ENDPOINTS);
  assert.equal(new Set(endpoints).size, BIG_ENDPOINTS);
});

test('endpoint_filter narrows the endpoints and says what it narrowed from', () => {
  const posts = json(getPermissionContext.handler(db, { permission_name: BIG_PERMISSION, endpoint_filter: 'post ' })).target;
  assert.equal(posts.graph_endpoints_total_count, 500);
  assert.equal(posts.graph_endpoints_unfiltered_count, BIG_ENDPOINTS);
  assert.ok(posts.graph_endpoints.every((e) => e.startsWith('POST ')));

  const one = json(getPermissionContext.handler(db, { permission_name: BIG_PERMISSION, endpoint_filter: '/children1999/' })).target;
  assert.deepEqual([one.graph_endpoints.length, one.graph_endpoints_next_offset, one.graph_endpoints_truncated], [1, null, false]);
});

test("an object's endpoint offsets page that object's list, not the permission's whole one", () => {
  const scoped = new DatabaseSync(':memory:');
  scoped.exec(SCHEMA_SQL);
  const insert = scoped.prepare(
    `INSERT INTO permissions (permission_name, graph_endpoints, resources, collected_at) VALUES (?, ?, ?, '2026-10-22')`,
  );
  // every other endpoint is about widgets; 25 narrower permissions come before it in the list
  const mixed = Array.from({ length: 60 }, (_, e) => `GET /${e % 2 ? 'gadgets' : 'widgets'}/{id}/part${e}`);
  for (let i = 0; i < 25; i++) insert.run(`Widget.Narrow${i}.All`, JSON.stringify(['GET /widgets']), JSON.stringify(['widget']));
  insert.run('Mixed.Read.All', JSON.stringify(mixed), JSON.stringify(['widget', 'gadget']));
  const widgetOnes = mixed.filter((e) => e.includes('/widgets/'));

  const listed = json(getPermissionContext.handler(scoped, { object_name: 'widget', offset: 25 }));
  const [found] = listed.permissions;
  assert.deepEqual([found.permission_name, found.graph_endpoints_total_count, found.graph_endpoints_next_offset], ['Mixed.Read.All', 30, 10]);
  assert.match(listed.graph_endpoints_paging, /Keep object_name/);

  // the call the response describes: the same one, with the permission named — and the
  // permission-list offset still in it, as a caller repeating the call would leave it
  const rest = [];
  for (let at = found.graph_endpoints_next_offset; at !== null; ) {
    const p = json(getPermissionContext.handler(scoped, { object_name: 'widget', offset: 25, permission_name: 'Mixed.Read.All', endpoints_limit: 7, endpoints_offset: at }));
    assert.deepEqual([p.total_count, p.returned, p.offset], [1, 1, 0]);
    assert.ok(p.permissions[0].graph_endpoints.length > 0 && rest.length < 60, 'paging advances and ends');
    rest.push(...p.permissions[0].graph_endpoints);
    at = p.permissions[0].graph_endpoints_next_offset;
  }
  assert.deepEqual([...found.graph_endpoints, ...rest], widgetOnes, 'every widget endpoint once, in order, and no others');

  // and why object_name has to stay: without it the same offset lands in a different list
  const whole = json(getPermissionContext.handler(scoped, { permission_name: 'Mixed.Read.All', endpoints_offset: 10 })).target;
  assert.equal(whole.graph_endpoints_total_count, 60);
  assert.notEqual(whole.graph_endpoints[0], widgetOnes[10]);

  const short = json(getPermissionContext.handler(scoped, { object_name: 'widget', limit: 5 }));
  assert.ok(!('graph_endpoints_paging' in short), 'not said when no listed permission has more endpoints');
});

// ---------- diffs ----------

test('get_change_detail returns the CSDL as a diff by default', () => {
  const detail = json(getChangeDetail.handler(db, { change_id: hotIds[7] }));
  assert.equal(detail.diff.kind, 'element_diff');
  assert.deepEqual(detail.diff.added, [member('Added_7', 907)]);
  assert.deepEqual(detail.diff.removed, [member('Removed_7', 907)]);
  assert.equal(detail.diff.unchanged_count, BASE_MEMBERS.length);
  assert.equal(detail.change.old_value.length, 800, 'the record itself is not clipped');
  assert.ok(Array.isArray(detail.permission_context));
});

test('raw_diff="full" windows reassemble to the stored text exactly', () => {
  const stored = db.prepare('SELECT raw_diff FROM changes WHERE id = ?').get(hotIds[7]).raw_diff;
  const windows = [];
  for (let offset = 0; offset !== null; ) {
    const p = json(getChangeDetail.handler(db, { change_id: hotIds[7], raw_diff: 'full', raw_offset: offset }));
    assert.equal(p.raw.total_chars, stored.length);
    assert.equal(p.raw.offset, offset);
    assert.ok(p.raw.text.length > 0 && p.raw.text.length <= 20_000);
    assert.ok(!('related_changes' in p), 'a raw window is not padded with the rest of the detail');
    windows.push(p.raw.text);
    offset = p.raw.next_offset;
  }
  assert.ok(windows.length > 1);
  assert.equal(windows.join(''), stored);
});

test('a type added whole, an unparseable diff and a change with no diff are all served', () => {
  const added = json(getChangeDetail.handler(db, { change_id: idOf('brandNewType') }));
  assert.equal(added.diff.kind, 'added_whole');
  assert.ok(added.diff.xml.startsWith('<EntityType Name="brandNewType">'));
  assert.equal(added.diff.truncated, true);
  assert.ok(added.diff.xml_total_chars > added.diff.xml.length);

  const odd = json(getChangeDetail.handler(db, { change_id: idOf('oddType') }));
  assert.equal(odd.diff.kind, 'unparsed');

  const plain = json(getChangeDetail.handler(db, { change_id: idOf('user') }));
  assert.ok(!('diff' in plain));
  assert.equal(json(getChangeDetail.handler(db, { change_id: idOf('user'), raw_diff: 'full' })).raw, null);
  assert.equal(getChangeDetail.handler(db, { change_id: 999_999 }).isError, true);
});

test('elementDiff compares direct children, nested content and the root tag', () => {
  const previous =
    '<EntityType Name="group" BaseType="graph.directoryObject">' +
    '<Key><PropertyRef Name="id" /></Key>' +
    '<Property Name="displayName" Type="Edm.String" />' +
    '<Property Name="note" Type="Edm.String"><Annotation Term="Core.Description" String="a > b" /></Property>' +
    '<NavigationProperty Name="members" Type="Collection(graph.directoryObject)" />' +
    '</EntityType>';
  const current =
    '<EntityType Name="group" BaseType="graph.directoryObject" OpenType="true">' +
    '<Key><PropertyRef Name="id" /></Key>' +
    '<Property Name="displayName" Type="Edm.String" Nullable="false" />' +
    '<Property Name="note" Type="Edm.String"><Annotation Term="Core.Description" String="a > b" /></Property>' +
    '<NavigationProperty Name="owners" Type="Collection(graph.directoryObject)" />' +
    '</EntityType>';

  assert.equal(childElements(previous).children.length, 4, 'a nested element and a quoted ">" do not split a child');
  const diff = elementDiff(previous, current);
  assert.deepEqual(diff.added, ['<Property Name="displayName" Type="Edm.String" Nullable="false" />', '<NavigationProperty Name="owners" Type="Collection(graph.directoryObject)" />']);
  assert.deepEqual(diff.removed, ['<Property Name="displayName" Type="Edm.String" />', '<NavigationProperty Name="members" Type="Collection(graph.directoryObject)" />']);
  assert.equal(diff.unchanged_count, 2);
  assert.equal(diff.root_current, '<EntityType Name="group" BaseType="graph.directoryObject" OpenType="true">');

  const same = elementDiff(previous, previous);
  assert.deepEqual([same.added, same.removed, 'root_current' in same], [[], [], false]);
});

test('a diff too large to return is cut with its true counts kept', () => {
  const big = (prefix) => `<EnumType Name="e">${Array.from({ length: 400 }, (_, i) => member(`${prefix}MemberWithALongName${i}`, i)).join('')}</EnumType>`;
  const diff = elementDiff(big('Old'), big('New'));
  assert.equal(diff.truncated, true);
  assert.deepEqual([diff.added_count, diff.removed_count], [400, 400]);
  assert.ok(diff.added.length > 0 && diff.removed.length > 0, 'both sides are represented');
  assert.ok(JSON.stringify(diff).length < RESPONSE_TARGET_CHARS);
});

test('one changed element larger than the budget is cut, not sent whole', () => {
  const child = (tag) => `<E><Property Name="p"><Annotation String="${tag.repeat(40_000)}" /></Property></E>`;
  const diff = elementDiff(child('ab'), child('cd'));
  assert.equal(diff.truncated, true);
  assert.deepEqual([diff.added_count, diff.removed_count, diff.added.length, diff.removed.length], [1, 1, 1, 1]);
  assert.ok(diff.added[0].startsWith('<Property Name="p">') && diff.added[0].endsWith('…'));
  assert.ok(JSON.stringify(diff).length < RESPONSE_TARGET_CHARS);

  const detail = json(getChangeDetail.handler(db, { change_id: idOf('hugeChildType') }));
  assert.equal(detail.diff.truncated, true);
  assert.match(detail.diff.note, /raw_diff="full"/);
  assert.ok(detail.diff.added[0].length < 5000);
});

test('a record that cannot fit even in parts is returned clipped, never withheld', () => {
  const result = getChangeDetail.handler(db, { change_id: QUOTED_ID });
  assert.ok(!result.isError);
  assert.ok(resultChars(result) <= RESPONSE_CEILING_CHARS);
  assert.equal(guard('get_change_detail', result), result);

  const detail = json(result);
  assert.match(detail.note, /too large to return whole/);
  assert.equal(detail.change.description_truncated, true);
  assert.ok(!('diff' in detail) && !('permission_context' in detail));

  // The same record's stored diff is still reachable, a window at a time.
  const stored = db.prepare('SELECT raw_diff FROM changes WHERE id = ?').get(QUOTED_ID).raw_diff;
  let text = '';
  for (let offset = 0; offset !== null; ) {
    const page = getChangeDetail.handler(db, { change_id: QUOTED_ID, raw_diff: 'full', raw_offset: offset });
    assert.ok(resultChars(page) <= RESPONSE_CEILING_CHARS);
    text += json(page).raw.text;
    offset = json(page).raw.next_offset;
  }
  assert.equal(text, stored);
});

test('get_change_detail says how many permissions its context was drawn from', () => {
  const detail = json(getChangeDetail.handler(db, { change_id: idOf('user') }));
  assert.equal(detail.permission_context_total_count, USER_PERMISSIONS + 1);
  assert.ok(detail.permission_context.length > 0 && detail.permission_context.length <= 10);
});

// ---------- the shared pieces ----------

test('page() and rawWindow() end with a null next_offset', () => {
  assert.deepEqual(page(120, 0, 50), { total_count: 120, returned: 50, offset: 0, next_offset: 50 });
  assert.deepEqual(page(120, 100, 20), { total_count: 120, returned: 20, offset: 100, next_offset: null });
  assert.deepEqual(rawWindow('abcdef', 4, 4), { text: 'ef', total_chars: 6, offset: 4, next_offset: null });
  assert.deepEqual(rawWindow('abcdef', 99, 4), { text: '', total_chars: 6, offset: 6, next_offset: null });
});

test('fitRows trims whole rows and reports what it kept', () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({ i, pad: 'x'.repeat(500) }));
  const { payload, kept } = fitRows(rows, (k) => ({ ...page(rows.length, 0, k.length), rows: k }), 10_000);
  assert.ok(kept > 1 && kept < 100);
  assert.ok(JSON.stringify(payload).length <= 10_000);
  assert.deepEqual([payload.returned, payload.next_offset, payload.rows.length], [kept, kept, kept]);

  assert.equal(fitRows(rows, (k) => k, 1_000_000).kept, 100, 'nothing is trimmed when it fits');
  assert.equal(fitRows([{ pad: 'x'.repeat(50_000) }], (k) => k, 10_000).kept, 1, 'one row is always returned');
});

test('toSummary drops nulls and clips only when asked to', () => {
  const row = { id: 1, snapshot_date: '2026-12-01', detected_at: 'x', endpoint: 'beta', old_value: null, new_value: 'v'.repeat(400), raw_diff_chars: 0, description: 'd' };
  assert.deepEqual(Object.keys(toSummary(row)), ['id', 'snapshot_date', 'endpoint', 'new_value', 'new_value_truncated', 'description']);
  assert.equal(toSummary(row, { full: true }).new_value.length, 400);
});

test('guard() withholds an oversized result and says how to narrow it', (t) => {
  t.mock.method(console, 'error', () => {});
  const oversized = { content: [{ type: 'text', text: 'x'.repeat(RESPONSE_CEILING_CHARS) }], structuredContent: { more: 'y' } };
  const guarded = guard('some_tool', oversized);
  assert.equal(guarded.isError, true);
  assert.match(guarded.content[0].text, /some_tool produced a \d+-character response/);
  assert.ok(resultChars(guarded) < 1000);

  const fine = { content: [{ type: 'text', text: 'ok' }] };
  assert.equal(guard('some_tool', fine), fine);
});

test('get_node_timeline answers "no changes" as a result, not an error', () => {
  const none = getNodeTimeline.handler(db, { node_id: 'managedTenants.managedTenant', since: '90' });
  assert.ok(!none.isError);
  assert.deepEqual([none.structuredContent.total, none.structuredContent.events], [0, []]);
  assert.match(none.content[0].text, /no recorded changes since \d{4}-\d{2}-\d{2}/);

  const some = getNodeTimeline.handler(db, { node_id: 'thing0', limit: 50 });
  assert.ok(some.structuredContent.total > 0);
  assert.ok(some.structuredContent.events.every((e) => !e.description || e.description.length <= 401), 'long descriptions are clipped');
});

// ---------- the graph tools ----------

test('schema_change_report shrinks an oversized graph and says so', () => {
  const report = json(schemaChangeReport.handler(db, { limit: 100 }));
  assert.equal(report.truncated, true);
  assert.equal(report.limit_requested, 100);
  assert.ok(report.limit_applied < 100 && report.nodes.length === report.limit_applied);
  assert.ok(report.edges.length > 0 && report.edges.every((e) => !('id' in e) && e.source && e.target));

  const byDefault = json(schemaChangeReport.handler(db, {}));
  assert.ok(!('limit_applied' in byDefault), 'the default graph is returned as built');
});

test('a graph too dense to send twice is rebuilt smaller, with both copies the same graph', () => {
  // Dense like deviceManagement: every node linked to several others by long-named properties.
  const builds = [];
  const dense = (limit) => {
    builds.push(limit);
    const n = limit ?? 40;
    const nodes = Array.from({ length: n }, (_, i) => ({ id: `n${i}`, kind: 'EntityType', label: `n${i}`, data: { change_count: i, endpoint: 'v1.0' } }));
    const edges = [];
    for (let i = 0; i < n; i++) {
      for (let j = 1; j <= 8; j++) {
        const [source, target, label] = [`n${i}`, `n${(i + j) % n}`, `navigationPropertyWithALongName${i}x${j}`];
        edges.push({ id: `${source}|navigation_property|${target}|${label}`, source, target, kind: 'navigation_property', label });
      }
    }
    return { nodes, edges, message: `${n} nodes` };
  };
  const toResult = (delta) => ({ content: [{ type: 'text', text: `${delta.message}\n${JSON.stringify(delta.edges.map(({ source, kind, target, label }) => ({ source, kind, target, label })))}` }], structuredContent: delta });

  assert.ok(resultChars(toResult(dense(undefined))) > RESPONSE_CEILING_CHARS, 'the fixture really is too large as first built');
  builds.length = 0;

  const result = fitGraph(dense, toResult);
  assert.ok(resultChars(result) <= RESPONSE_CEILING_CHARS);
  assert.equal(builds[0], undefined, "the builder's own default is tried first");
  assert.ok(result.structuredContent.nodes.length < 40 && result.structuredContent.nodes.length >= 5);
  const textEdges = JSON.parse(result.content[0].text.split('\n')[1]);
  assert.equal(textEdges.length, result.structuredContent.edges.length, 'the text copy has every edge the app copy has');
  assert.ok(textEdges.length > 0);

  // A graph that fits is built once and returned as built.
  builds.length = 0;
  const small = fitGraph((limit) => { builds.push(limit); return { nodes: [1, 2, 3], edges: [] }; }, () => ({ content: [{ type: 'text', text: 'ok' }] }));
  assert.deepEqual([builds, small.content[0].text], [[undefined], 'ok']);

  assert.deepEqual(fitGraph(() => ({ error: 'nope' }), toResult), { error: 'nope' });
});

test('an expansion in a host without structuredContent still carries its edges', () => {
  // What bridge.ts parseFencedDelta reads: the fenced JSON in the text block.
  for (const node_id of ['deviceManagement', 'directoryObject']) {
    const result = expandSchemaNode.handler(db, { node_id, kind: 'EntityType', endpoint: 'beta' });
    const fenced = JSON.parse(result.content[0].text.match(/```json\n([\s\S]*?)\n```/)[1]);
    assert.equal(fenced.edges.length, result.structuredContent.edges.length);
    assert.equal(fenced.nodes.length, result.structuredContent.nodes.length);
    assert.ok(fenced.edges.length > 50, `${node_id} is a dense neighbourhood`);
  }
});
