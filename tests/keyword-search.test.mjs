// Keyword search ranks by BM25 over a full-text index (src/fts.ts). These are the rankings the
// index was tuned against, on rows shaped like the real data: collected rows with a camelCase
// name and a one-line description that repeats it, and changelog rows with a lowercased name
// and prose. The case that started it: "access package" has to find accessPackage — one token
// to plain FTS5 — and has to put it above packageAccessEntity, which has both words too.
//
// Runs against the built dist/ (pretest runs tsc) with in-memory databases.

import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SCHEMA_SQL } from '../scripts/schema.js';
import { keywordSearch, likeSearch } from '../dist/search.js';
import { buildMatchQuery, expandIdentifiers, recoverCase, splitIdentifier, warmKeywordIndex } from '../dist/fts.js';

// ---------- fixture ----------

const INSERT = `INSERT INTO changes (detected_at, endpoint, object_type, object_name, property_name, change_kind, change_target,
  old_value, new_value, description, snapshot_date, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

function adder(db) {
  const insert = db.prepare(INSERT);
  return {
    /** A collected row: the description is generated from the names, as the collector does. */
    collected(objectName, propertyName, opts = {}) {
      const type = opts.type ?? 'EntityType';
      const kind = opts.kind ?? 'added';
      const date = opts.date ?? '2026-11-01';
      const description = propertyName ? `${kind} ${propertyName} on ${objectName} (${type})` : `${kind} ${type} ${objectName}`;
      const { lastInsertRowid } = insert.run(`${date}T02:00:00Z`, opts.endpoint ?? 'beta', type, objectName, propertyName, kind,
        propertyName ? 'property' : 'entity_type', null, opts.newValue ?? null, description, date, 'self');
      return Number(lastInsertRowid);
    },
    /** A changelog row: lowercased name, no object type, prose with a category prefix. */
    changelog(objectName, prose, opts = {}) {
      const date = opts.date ?? '2026-10-01';
      const { lastInsertRowid } = insert.run(`${date}T00:00:00Z`, opts.endpoint ?? 'v1.0', null, objectName, null, 'added', 'entity_type',
        null, null, prose, date, 'backfill-graph-changelog');
      return Number(lastInsertRowid);
    },
  };
}

function buildDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA_SQL);
  const add = adder(db);
  const ids = {
    accessPackage: add.collected('accessPackage', 'uniqueName'),
    accessPackagePolicy: add.collected('accessPackageAssignmentPolicy', 'expiration', { endpoint: 'v1.0' }),
    accessPackageSuggestion: add.collected('accessPackageSuggestion', null),
    accessPackageNav: add.collected('entitlementManagement', 'navProps[accessPackageSuggestions]'),
    accessPackageSubject: add.changelog('accesspackagesubject',
      '[Identity and access | Governance] Added the Get and Update methods to the accessPackageSubject resource type so that a subject can be read and its lifecycle changed.'),
    packageAccessEntity: add.collected('packageAccessEntity', null, { type: 'ComplexType' }),
    packageVersion: add.collected('copilotPackageRequestInfo', 'packageVersion', { type: 'ComplexType' }),
    conditionalAccess: add.collected('conditionalAccessPolicy', 'sessionControls', { endpoint: 'v1.0' }),
    nesting: add.collected('group', 'disableNesting'),
    ownerless: add.changelog('ownerlessgrouppolicy', '[Groups] Added the ownerlessGroupPolicy resource and related API operations to manage groups that have lost their owners.'),
    apiUsage: add.collected('apiUsageReportEnablementStatus', null, { type: 'EnumType' }),
    fido2: add.collected('fido2AuthenticationMethod', 'aaGuid', { endpoint: 'v1.0' }),
    methodsPolicy: add.collected('authenticationMethodsPolicy', 'policyMigrationState'),
    oauth: add.collected('oAuth2PermissionGrant', 'expiryTime', { endpoint: 'v1.0' }),
  };
  // One object changed many times with the same text, as a large enum is: the scores tie.
  ids.audit = [
    add.collected('security.auditLogRecordType', 'value', { type: 'EnumType', date: '2026-11-03' }),
    add.collected('security.auditLogRecordType', 'value', { type: 'EnumType', date: '2026-11-05' }),
    add.collected('security.auditLogRecordType', 'value', { type: 'EnumType', date: '2026-11-05' }),
    add.collected('security.auditLogRecordType', 'value', { type: 'EnumType', date: '2026-11-04' }),
  ];
  // "group" and "api" are common words in the real data too.
  for (const property of ['sponsorOf', 'mailboxId', 'accessType', 'isFavorite', 'infoCatalogs', 'welcomeMessageEnabled']) add.collected('group', property);
  for (const name of ['apiUsageReportOnboardingStatus', 'apiApplication', 'integrationApiKeyCredentials', 'apiServicePrincipal', 'onPremisesPublishingApiCall']) add.collected(name, null);
  // Enough ordinary rows that "type" and "added" are what they are in the real data: everywhere.
  for (let i = 0; i < 60; i++) add.collected(`widgetKind${i}`, i % 3 ? `setting${i}` : null, { endpoint: i % 2 ? 'v1.0' : 'beta' });
  return { db, ids };
}

const { db, ids } = buildDb();
const idsOf = (rows) => rows.map((row) => row.id);
const search = (query, opts = {}) => keywordSearch(db, query, { limit: 100, ...opts });
/** Asserts every id in `above` is ranked before every id in `below`. */
function assertAbove(rows, above, below, message) {
  const rank = new Map(idsOf(rows).map((id, i) => [id, i]));
  for (const id of [...above, ...below]) assert.ok(rank.has(id), `${message}: change ${id} was not found at all`);
  assert.ok(Math.max(...above.map((id) => rank.get(id))) < Math.min(...below.map((id) => rank.get(id))), message);
}

// ---------- the pieces ----------

test('an identifier splits into its words', () => {
  assert.deepEqual(splitIdentifier('accessPackageAssignment'), ['access', 'Package', 'Assignment']);
  assert.deepEqual(splitIdentifier('cloudPCUserSetting'), ['cloud', 'PC', 'User', 'Setting'], 'an acronym is one word');
  assert.deepEqual(splitIdentifier('fido2AuthenticationMethod'), ['fido2', 'Authentication', 'Method'], 'digits stay with the word before them');
  assert.deepEqual(splitIdentifier('group'), ['group']);
  assert.deepEqual(splitIdentifier('DLP'), ['DLP']);
});

test('a lone letter is never a word', () => {
  assert.deepEqual(splitIdentifier('eTag'), ['eTag']);
  assert.deepEqual(splitIdentifier('oAuth2PermissionGrant'), ['oAuth2', 'Permission', 'Grant']);
  assert.deepEqual(splitIdentifier('b2BRegistrationMetrics'), ['b2B', 'Registration', 'Metrics']);
  assert.deepEqual(splitIdentifier('iOSDevice'), ['iOS', 'Device']);
  assert.deepEqual(splitIdentifier('SoD'), ['SoD'], 'so a mixed-case abbreviation in a query stays one word');
});

test('indexed text keeps each name and adds its words beside it', () => {
  assert.equal(expandIdentifiers('added uniqueName on accessPackage (EntityType)'),
    'added uniqueName unique Name on accessPackage access Package (EntityType Entity Type)');
  assert.equal(expandIdentifiers('security.auditLogRecordType'), 'security.auditLogRecordType audit Log Record Type');
  assert.equal(expandIdentifiers(null), '');
});

test('a lowercased name gets its capitals back from the description', () => {
  assert.equal(recoverCase('accesspackagesubject', 'Added the Get method to the accessPackageSubject resource type.'), 'accessPackageSubject');
  assert.equal(recoverCase('accesspackagesubject', 'Added a method to the resource.'), 'accesspackagesubject', 'left alone when the prose never spells it');
  assert.equal(recoverCase('accessPackage', 'the ACCESSPACKAGE resource'), 'accessPackage', 'a name that has capitals is trusted');
  assert.equal(recoverCase('group', 'the group resource'), 'group');
  assert.equal(recoverCase(null, 'anything'), '');
});

test('a plain word is searched exactly and as a prefix, and neighbours as a phrase', () => {
  assert.equal(buildMatchQuery('access package'), '"access" OR "access" * OR "package" OR "package" * OR "access package"');
  assert.equal(buildMatchQuery('ID Gov'), '"id" OR "gov" OR "gov" * OR "id gov"', 'two letters are too few for a prefix');
  assert.equal(buildMatchQuery('separation of duties'),
    '"separation" OR "separation" * OR "duties" OR "duties" * OR "separation of" OR "of duties"', 'a stopword is not a term, but still part of a phrase');
});

test('a phrase of nothing but ignored words is not searched for', () => {
  // "of the" as a term of its own made every row whose prose contains it a match for any
  // query that did, whatever else the query asked for.
  assert.equal(buildMatchQuery('of the zxqv'), '"zxqv" OR "zxqv" * OR "the zxqv"');
  assert.equal(buildMatchQuery('members of a group'), '"members" OR "members" * OR "group" OR "group" * OR "members of" OR "a group"');
  assert.equal(buildMatchQuery('is a of the'), '');

  const prose = new DatabaseSync(':memory:');
  prose.exec(SCHEMA_SQL);
  const add = adder(prose);
  const row = add.changelog('group', '[Groups] Added the members of the group to the response of the list operation.');
  for (let i = 0; i < 10; i++) add.collected(`widgetKind${i}`, null);
  assert.deepEqual(keywordSearch(prose, 'of the zxqv'), [], 'nothing matches zxqv, so nothing is found');
  assert.deepEqual(idsOf(keywordSearch(prose, 'members of the group')), [row], 'and the stopwords do not get in the way of a real match');
});

test('a camelCase word is searched as one name, not word by word', () => {
  assert.equal(buildMatchQuery('auditLogRecordType'), '"auditlogrecordtype" OR "auditlogrecordtype" * OR "audit log record type"');
  assert.equal(buildMatchQuery('educationClass members'),
    '"educationclass" OR "educationclass" * OR "education class" OR "members" OR "members" *', 'and it is not joined to its neighbour');
});

test('a query with nothing to search for is empty', () => {
  for (const query of ['', '   ', 'of the', 'a', '?!', '"; DROP TABLE changes; --'.replace(/[a-z]+/gi, '')]) assert.equal(buildMatchQuery(query), '', JSON.stringify(query));
  assert.deepEqual(search('of the'), []);
  assert.doesNotThrow(() => search('") OR (x NEAR y) AND *'), 'query syntax in the input is only ever words');
  assert.ok(buildMatchQuery('word '.repeat(500)).length < 100, 'repeats collapse');
  assert.ok(buildMatchQuery(Array.from({ length: 500 }, (_, i) => `word${i}`).join(' ')).split(' OR ').length <= 32 * 3, 'and a long query is cut');
});

// ---------- ranking ----------

test('"access package" finds accessPackage, above a name that only has both words', () => {
  const rows = search('access package');
  const accessPackages = [ids.accessPackage, ids.accessPackagePolicy, ids.accessPackageSuggestion, ids.accessPackageNav, ids.accessPackageSubject];
  assertAbove(rows, accessPackages, [ids.packageAccessEntity], 'every accessPackage change outranks packageAccessEntity');
  assertAbove(rows, [ids.packageAccessEntity], [ids.packageVersion, ids.conditionalAccess], 'which outranks a change with only one of the words');
});

test('a changelog row with a lowercased name ranks with the collected rows', () => {
  // Without recoverCase it matches the phrase in its prose only, and lands below packageAccessEntity.
  const rows = search('access package');
  assertAbove(rows, [ids.accessPackageSubject], [ids.packageAccessEntity], 'accesspackagesubject is an access package change');
});

test('a camelCase query finds the name and the names that contain it, the exact one first', () => {
  const rows = search('accessPackage');
  assert.equal(rows[0].id, ids.accessPackage, 'the object called exactly that comes first');
  assert.deepEqual(idsOf(rows).sort((a, b) => a - b),
    [ids.accessPackage, ids.accessPackagePolicy, ids.accessPackageSuggestion, ids.accessPackageNav, ids.accessPackageSubject].sort((a, b) => a - b),
    'and nothing that merely has "access" or "package" in it');
});

test('a name typed without its capitals still finds the longer names', () => {
  const found = idsOf(search('accesspackage'));
  for (const id of [ids.accessPackage, ids.accessPackagePolicy, ids.accessPackageSuggestion, ids.accessPackageSubject]) assert.ok(found.includes(id));
  assert.ok(!found.includes(ids.packageAccessEntity));
});

test('a rare word outweighs common ones', () => {
  assert.equal(search('groups API nesting')[0].id, ids.nesting, 'only one change mentions nesting');
  assert.equal(search('fido2 type added')[0].id, ids.fido2, '"type" and "added" are in nearly every row');
});

test('plurals and tenses are folded, and a word finds the words it starts', () => {
  assert.ok(idsOf(search('policies')).includes(ids.conditionalAccess), 'policies → conditionalAccessPolicy');
  assert.ok(idsOf(search('nested groups')).includes(ids.nesting), 'nested → disableNesting');
  const auth = idsOf(search('auth method'));
  assert.ok(auth.includes(ids.fido2) && auth.includes(ids.methodsPolicy), 'auth → authentication');
  assert.ok(idsOf(search('oauth2 permission grant')).includes(ids.oauth), 'a lone leading letter does not hide the name');
});

test('a word the stemmer shortens is not searched as a prefix', () => {
  // FTS5 stems a prefix term too, so the prefix searched would be the stem, not what was typed.
  const stems = { added: 'ad', used: 'us', settings: 'set', identity: 'ident', groups: 'group', package: 'packag', policy: 'polici', auth: 'auth' };
  const stem = (word) => stems[word] ?? word;
  assert.equal(buildMatchQuery('added', stem), '"added"');
  assert.equal(buildMatchQuery('used settings', stem), '"used" OR "settings" OR "used settings"');
  assert.equal(buildMatchQuery('identity groups', stem), '"identity" OR "groups" OR "identity groups"');
  assert.equal(buildMatchQuery('auth', stem), '"auth" OR "auth" *', 'a word left whole still is');
  assert.equal(buildMatchQuery('package', stem), '"package" OR "package" *', 'a dropped final e is not shortening');
  assert.equal(buildMatchQuery('policy', stem), '"policy"', 'a y turned to i leaves a stem the word does not start with: nothing to complete');
  assert.equal(buildMatchQuery('accessPackages', stem), '"accesspackages" OR "accesspackages" * OR "access packages"', 'and a name always is');
});

test('a whole word does not find the words its stem happens to start', () => {
  const db2 = new DatabaseSync(':memory:');
  db2.exec(SCHEMA_SQL);
  const add = adder(db2);
  const usedLicenses = add.collected('licenseUnitsDetail', 'usedLicenses');
  const user = add.collected('user', 'mailNickname');
  const groupSettings = add.collected('groupSettings', null);
  const setup = add.collected('deviceEnrollment', 'setupComplete');
  const identitySet = add.collected('identitySet', 'application');
  const identifier = add.collected('application', 'identifierUris');
  const admin = add.collected('adminConsentRequestPolicy', 'isEnabled', { kind: 'removed' });
  // A changelog name its prose never spells, so only a prefix can reach inside it.
  const packageManifest = add.changelog('packagemanifest', '[Teamwork] The manifest of an app can now be read.');
  for (let i = 0; i < 20; i++) add.collected(`widgetKind${i}`, null);
  const found = (query) => idsOf(keywordSearch(db2, query, { limit: 100 }));

  assert.deepEqual(found('used'), [usedLicenses], '"used" is not "us…": no user');
  assert.ok(found('settings').includes(groupSettings) && !found('settings').includes(setup), '"settings" is not "set…": no setup');
  assert.ok(found('identity').includes(identitySet) && !found('identity').includes(identifier), '"identity" is not "ident…": no identifier');
  assert.ok(!found('added').includes(admin), '"added" is not "ad…": no admin');
  assert.ok(found('user').includes(user) && found('users').includes(user), 'the stem itself still matches, either way round');

  assert.deepEqual(found('package'), [packageManifest], 'a word the stemmer leaves whole still completes');
  assert.deepEqual(found('policy'), [admin], 'and a word it only respells still finds its own forms');
  assert.deepEqual(found('policies'), [admin]);
});

test('an exact word outranks a word that only starts with it', () => {
  // "method" is fido2AuthenticationMethod exactly, and only the start of authenticationMethodsPolicy.
  const db2 = new DatabaseSync(':memory:');
  db2.exec(SCHEMA_SQL);
  const add = adder(db2);
  const exact = add.collected('signInMethod', null);
  const prefixOnly = add.collected('signInMethodology', null);
  for (let i = 0; i < 20; i++) add.collected(`widgetKind${i}`, null);
  assert.deepEqual(idsOf(keywordSearch(db2, 'method')), [exact, prefixOnly]);
});

test('the endpoint filter is applied before the limit', () => {
  const all = search('access package');
  const v1 = search('access package', { endpoint: 'v1.0' });
  assert.ok(v1.length > 0 && v1.every((row) => row.endpoint === 'v1.0'));
  assert.deepEqual(idsOf(v1), idsOf(all.filter((row) => row.endpoint === 'v1.0')), 'the same ranking, filtered');
  assert.deepEqual(idsOf(search('widget', { endpoint: 'beta', limit: 5 })).length, 5, 'a filtered search still fills its page');
});

test('equal scores are ordered newest first, then by id, and a shorter limit is a prefix', () => {
  const rows = search('auditLogRecordType');
  const [first, second, third, fourth] = ids.audit; // dated the 3rd, 5th, 5th, 4th
  assert.deepEqual(idsOf(rows), [third, second, fourth, first]);
  assert.equal(new Set(rows.map((row) => row.score)).size, 1, 'the fixture does tie');

  const whole = search('widget type');
  assert.ok(whole.length > 20);
  for (const limit of [1, 7, 20]) assert.deepEqual(idsOf(search('widget type', { limit })), idsOf(whole).slice(0, limit));
});

test('rows are summary rows with a positive score, best first', () => {
  const rows = search('access package');
  for (const row of rows) {
    assert.ok(!('raw_diff' in row) && 'raw_diff_chars' in row && 'snapshot_date' in row);
    assert.ok(row.score > 0);
  }
  assert.deepEqual(rows.map((row) => row.score), rows.map((row) => row.score).sort((a, b) => b - a));
});

test('a word in nearly every row still scores above zero', () => {
  // BM25 gives such a word almost no weight — 0.000003 or so — which four decimal places made 0.
  const rows = search('added', { limit: 500 });
  assert.ok(rows.length > 60, 'the fixture has it in nearly every row');
  for (const row of rows) assert.ok(row.score > 0, `change ${row.id} scored ${row.score}`);
  assert.ok(rows[0].score < 0.001, 'and the scores really are that small');
  assert.deepEqual(rows.map((row) => row.score), rows.map((row) => row.score).sort((a, b) => b - a));
});

test('a score is six significant digits, large or small', () => {
  const significant = (score) => String(score).replace(/e.*$/, '').replace(/^0\.0*/, '').replace('.', '').length;
  for (const query of ['access package', 'auditLogRecordType', 'added', 'widget type']) {
    const rows = search(query);
    assert.ok(rows.length > 0);
    for (const row of rows) assert.ok(significant(row.score) <= 6, `${query}: ${row.score}`);
    assert.deepEqual(rows.map((row) => row.score), rows.map((row) => row.score).sort((a, b) => b - a), 'and rounding never puts a row out of order');
  }
  assert.ok(search('access package').some((row) => significant(row.score) === 6), 'not fewer, where there are six to give');
});

// ---------- the index follows the data ----------

test('a change added after the index was built is found', () => {
  const live = new DatabaseSync(':memory:');
  live.exec(SCHEMA_SQL);
  const add = adder(live);
  const first = add.collected('group', 'disableNesting');
  assert.deepEqual(warmKeywordIndex(live).rows, 1);
  assert.deepEqual(keywordSearch(live, 'passkey'), []);

  // Each search below also matches the first row. A stale index would answer with that row
  // alone; searching for the new word by itself proves nothing, because an index that finds
  // nothing hands over to the substring scan, which reads the table and finds it.
  const added = add.collected('fido2AuthenticationMethod', 'passkeyType');
  assert.deepEqual(idsOf(keywordSearch(live, 'nesting passkey')).sort(), [first, added]);
  assert.equal(warmKeywordIndex(live).rows, 2);

  // And a change rewritten in place, which leaves the row count and the newest id as they were.
  live.prepare('UPDATE changes SET description = ? WHERE id = ?').run('added a phishing-resistant credential', added);
  assert.deepEqual(idsOf(keywordSearch(live, 'nesting phishing')).sort(), [first, added]);

  // Nothing written since: the index is the one already built, not a new one.
  const before = warmKeywordIndex(live);
  keywordSearch(live, 'passkey');
  assert.equal(warmKeywordIndex(live).buildMs, before.buildMs);
});

test('a change committed by another connection is found, as when a collector writes under a running server', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'graph-atlas-fts-'));
  const file = join(dir, 'graph-atlas.db');
  const writer = new DatabaseSync(file);
  writer.exec('PRAGMA journal_mode = WAL');
  writer.exec(SCHEMA_SQL);
  const add = adder(writer);
  const first = add.collected('group', 'disableNesting');
  // The server's connection: read-only, so it never writes a row of its own.
  const server = new DatabaseSync(file, { readOnly: true });
  t.after(() => {
    server.close();
    writer.close();
    rmSync(dir, { recursive: true, force: true });
  });

  assert.equal(warmKeywordIndex(server).rows, 1);
  assert.deepEqual(keywordSearch(server, 'passkey'), []);

  const added = add.collected('fido2AuthenticationMethod', 'passkeyType');
  assert.deepEqual(idsOf(keywordSearch(server, 'nesting passkey')).sort(), [first, added], 'from the index, not the substring scan');

  const before = warmKeywordIndex(server);
  keywordSearch(server, 'passkey');
  assert.equal(warmKeywordIndex(server).buildMs, before.buildMs, 'and with no further commit, no further rebuild');
});

// ---------- fallback ----------

test('a fragment the index cannot match falls back to the substring scan', () => {
  // Not a word, a prefix or a camelCase word of anything — but it is inside "disableNesting".
  const rows = search('ableNest');
  assert.deepEqual(idsOf(rows), [ids.nesting]);
  assert.deepEqual(rows, likeSearch(db, 'ableNest', { limit: 100 }));
});

test('without FTS5, keyword search is the LIKE scan, in the same shape', (t) => {
  const { db: plain } = buildDb();
  const exec = DatabaseSync.prototype.exec;
  // What a SQLite build without the extension says.
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (/fts5/i.test(sql)) throw new Error('no such module: fts5');
    return exec.call(this, sql);
  });
  const logged = t.mock.method(console, 'error', () => {});

  assert.equal(warmKeywordIndex(plain).engine, 'like');
  for (const query of ['access package', 'auditLogRecordType', 'groups API nesting']) {
    const rows = keywordSearch(plain, query, { limit: 50 });
    assert.ok(rows.length > 0);
    assert.deepEqual(rows, likeSearch(plain, query, { limit: 50 }), query);
    assert.deepEqual(Object.keys(rows[0]).sort(), Object.keys(search(query)[0]).sort(), 'the same fields either way');
  }
  assert.equal(logged.mock.callCount(), 1, 'said once, and the index is not attempted again');
  assert.match(logged.mock.calls[0].arguments[0], /no such module: fts5.*LIKE/);
});

test('the index reports itself', () => {
  const status = warmKeywordIndex(db);
  assert.equal(status.engine, 'fts5');
  assert.equal(status.rows, db.prepare('SELECT COUNT(*) AS c FROM changes').get().c);
});
