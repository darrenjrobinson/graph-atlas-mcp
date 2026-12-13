// releaseBlockers() is what stops a gutted database being restored onto or released: the
// state every data release from v2026.08.11 to v2026.10.22 shipped in (CLAUDE.md). Each
// test builds an in-memory database from the real schema.

import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA_SQL } from '../scripts/schema.js';
import { releaseBlockers } from '../scripts/check-db.js';

const TODAY = '2026-12-13';

function emptyDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA_SQL);
  return db;
}

function addChange(db, snapshotDate) {
  db.prepare(
    `INSERT INTO changes (detected_at, endpoint, object_name, change_kind, snapshot_date)
     VALUES (?, 'v1.0', 'microsoft.graph.group', 'property_added', ?)`,
  ).run(`${snapshotDate}T02:00:00Z`, snapshotDate);
}

/** Permissions, roles and the role map populated; no changes yet. */
function dbWithReferenceData() {
  const db = emptyDb();
  db.prepare(`INSERT INTO permissions (permission_name, collected_at) VALUES ('User.Read.All', '2026-10-22')`).run();
  db.prepare(
    `INSERT INTO roles (role_name, template_id, collected_at) VALUES ('User Administrator', 'fe930be7', '2026-10-22')`,
  ).run();
  db.prepare(
    `INSERT INTO role_permission_map (role_template_id, permission_name, grant_type) VALUES ('fe930be7', 'User.Read.All', 'app')`,
  ).run();
  return db;
}

test('a sound database has no blockers', () => {
  const db = dbWithReferenceData();
  addChange(db, '2026-12-01');
  addChange(db, TODAY);
  assert.deepEqual(releaseBlockers(db), []);
  assert.deepEqual(releaseBlockers(db, { today: TODAY }), []);
});

test('an empty database is blocked on every count', () => {
  const problems = releaseBlockers(emptyDb());
  assert.equal(problems.length, 4);
  for (const table of ['permissions', 'roles', 'role_permission_map', 'changes']) {
    assert.ok(problems.some((p) => p.startsWith(`${table} is empty`)), `${table} reported`);
  }
});

test('each missing reference table is named with the script that refills it', () => {
  const db = emptyDb();
  addChange(db, '2026-12-01');
  const problems = releaseBlockers(db);
  assert.deepEqual(problems, [
    'permissions is empty — run "npm run collect-permissions"',
    'roles is empty — run "npm run collect-roles"',
    'role_permission_map is empty — run "npm run build-role-map"',
  ]);
});

test("history that starts today means the database was started empty, even with today's changes", () => {
  const db = dbWithReferenceData();
  addChange(db, TODAY);
  assert.deepEqual(releaseBlockers(db), [], 'the restore-time check has no date to compare');
  const problems = releaseBlockers(db, { today: TODAY });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /no change history before 2026-12-13/);
});

test('one change from before today is enough history', () => {
  const db = dbWithReferenceData();
  addChange(db, '2026-12-12');
  assert.deepEqual(releaseBlockers(db, { today: TODAY }), []);
});
