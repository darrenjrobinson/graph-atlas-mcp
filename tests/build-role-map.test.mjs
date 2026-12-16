// The role<->permission map is a heuristic: a permission's name is matched against the paths
// of the RBAC actions each role publishes. These pin down which names reach which paths.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { SCHEMA_SQL } from '../scripts/schema.js';
import { buildLinks, classifyAction, permissionResourceKeys, writeLinks } from '../scripts/build-role-permission-map.js';

const role = (template_id, ...actions) => ({ template_id, actions: JSON.stringify(actions) });
const linksOf = (links, template_id) => links.filter((l) => l.role_template_id === template_id).map((l) => `${l.permission_name} (${l.grant_type})`).sort();

// The four Tenant Governance roles, with the tenantGovernance actions each publishes.
const tg = (path) => `microsoft.directory/tenantGovernance/${path}`;
const TENANT_GOVERNANCE_ROLES = [
  role(
    'administrator',
    'microsoft.directory/crossTenantAccessPolicy/partners/create',
    ...['invitations/create', 'invitations/delete', 'invitations/standard/read', 'policyTemplates/allProperties/update', 'policyTemplates/create', 'policyTemplates/delete',
      'policyTemplates/standard/read', 'relatedTenants/refresh', 'relatedTenants/standard/read', 'relationships/allProperties/update', 'relationships/create',
      'relationships/standard/read', 'requests/allProperties/update', 'requests/create', 'requests/standard/read', 'settings/allProperties/update', 'settings/standard/read'].map(tg),
    'microsoft.office365.webPortal/allEntities/standard/read',
  ),
  role('reader', ...['invitations', 'policyTemplates', 'relatedTenants', 'relationships', 'requests', 'settings'].map((s) => tg(`${s}/standard/read`))),
  role('relationship-reader', ...['invitations', 'policyTemplates', 'relationships', 'requests', 'settings'].map((s) => tg(`${s}/standard/read`))),
];
const TENANT_GOVERNANCE_PERMISSIONS = ['Invitation', 'PolicyTemplate', 'RelatedTenant', 'Relationship', 'Request', 'Setting'].flatMap((s) => [`TenantGovernance-${s}.Read.All`, `TenantGovernance-${s}.ReadWrite.All`]);

test('an action is indexed by its resource, and by the segment after it when there is one', () => {
  assert.deepEqual(classifyAction('microsoft.directory/users/create'), { resourceKey: 'users', subKey: null, category: 'create' });
  assert.deepEqual(classifyAction('microsoft.directory/tenantGovernance/invitations/standard/read'), { resourceKey: 'tenantgovernance', subKey: 'tenantgovernance/invitations', category: 'read' });
  assert.deepEqual(classifyAction('microsoft.directory/groups.unified/members/update'), { resourceKey: 'groups', subKey: 'groups/members', category: 'update' });
  assert.equal(classifyAction('microsoft.office365.webPortal/allEntities/standard/read'), null);
});

test('a permission is looked up by its resource, or by area and sub-resource when hyphenated', () => {
  assert.deepEqual(permissionResourceKeys('AdministrativeUnit.Read.All'), ['administrativeunits']);
  assert.deepEqual(permissionResourceKeys('Policy.ReadWrite.CrossTenantAccess'), ['policies']);
  assert.deepEqual(permissionResourceKeys('TenantGovernance-Invitation.Read.All'), ['tenantgovernance/invitations']);
  assert.deepEqual(permissionResourceKeys('TenantGovernance-PolicyTemplate.ReadWrite.All'), ['tenantgovernance/policytemplates']);
  // an area that is a collection is already plural in the name, and is not pluralized again
  assert.deepEqual(permissionResourceKeys('LifecycleWorkflows-Workflow.Activate'), ['lifecycleworkflows/workflows']);
  // ...nor is a singular one pluralized into another resource's actions
  assert.deepEqual(permissionResourceKeys('User-Mail.ReadWrite.All'), ['user/mails']);
  // half a name asks for nothing
  assert.deepEqual([permissionResourceKeys('-Invitation.Read.All'), permissionResourceKeys('TenantGovernance-.Read.All')], [[], []]);
});

test('the Tenant Governance roles map to the Tenant Governance permissions', () => {
  // none of them mapped to anything while the name was matched whole
  const links = buildLinks(TENANT_GOVERNANCE_ROLES, TENANT_GOVERNANCE_PERMISSIONS);

  assert.deepEqual(linksOf(links, 'administrator'), [
    'TenantGovernance-Invitation.Read.All (read)',
    'TenantGovernance-Invitation.ReadWrite.All (create)',
    'TenantGovernance-PolicyTemplate.Read.All (read)',
    'TenantGovernance-PolicyTemplate.ReadWrite.All (update)',
    // related tenants can be read and refreshed, and "refresh" is not a write this knows
    'TenantGovernance-RelatedTenant.Read.All (read)',
    'TenantGovernance-Relationship.Read.All (read)',
    'TenantGovernance-Relationship.ReadWrite.All (update)',
    'TenantGovernance-Request.Read.All (read)',
    'TenantGovernance-Request.ReadWrite.All (update)',
    'TenantGovernance-Setting.Read.All (read)',
    'TenantGovernance-Setting.ReadWrite.All (update)',
  ]);
  // a reader gets the Read permissions and no ReadWrite one
  assert.deepEqual(linksOf(links, 'reader'), TENANT_GOVERNANCE_PERMISSIONS.filter((p) => p.includes('.Read.')).map((p) => `${p} (read)`).sort());
  // and only for the sub-resources it has actions on: this one has none on relatedTenants
  assert.ok(!linksOf(links, 'relationship-reader').some((l) => l.includes('RelatedTenant')));
  assert.equal(linksOf(links, 'relationship-reader').length, 5);
  assert.equal(links.length, 11 + 6 + 5);
});

test('a hyphenated permission is matched on its sub-resource, not the whole area', () => {
  const roles = [
    role('invitations-only', tg('invitations/standard/read')),
    // an action on the area itself is not taken to reach each sub-resource
    role('area-wide', 'microsoft.directory/tenantGovernance/allProperties/allTasks'),
    // nor is a look-alike under another resource
    role('elsewhere', 'microsoft.directory/policies/invitations/standard/read'),
  ];
  const links = buildLinks(roles, ['TenantGovernance-Invitation.Read.All', 'TenantGovernance-Setting.Read.All']);
  assert.deepEqual(links, [{ role_template_id: 'invitations-only', permission_name: 'TenantGovernance-Invitation.Read.All', grant_type: 'read' }]);
});

test('permissions without a hyphen map as they did', () => {
  const roles = [
    // the false positive the category matching exists for: no delete or restore action
    role('directory-writers', 'microsoft.directory/users/create', 'microsoft.directory/users/basic/update', 'microsoft.directory/users/disable', 'microsoft.directory/users/enable'),
    role('user-administrator', 'microsoft.directory/users/create', 'microsoft.directory/users/delete', 'microsoft.directory/users/restore', 'microsoft.directory/users/standard/read'),
    role('unreadable', 'microsoft.directory/users/delete'),
  ];
  roles[2].actions = '{not json';
  const links = buildLinks(roles, ['User.DeleteRestore.All', 'User.Read.All', 'User.ReadWrite.All', 'Group.Read.All']);
  assert.deepEqual(linksOf(links, 'directory-writers'), ['User.ReadWrite.All (create)']);
  assert.deepEqual(linksOf(links, 'user-administrator'), ['User.DeleteRestore.All (delete)', 'User.Read.All (read)', 'User.ReadWrite.All (create)']);
  assert.deepEqual(linksOf(links, 'unreadable'), []);
  // one link per role and permission, however many of its actions satisfy it
  assert.equal(new Set(links.map((l) => `${l.role_template_id}|${l.permission_name}`)).size, links.length);
});

test('the stored map is replaced whole, or not at all', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA_SQL);
  for (const id of ['a', 'b', 'c']) db.prepare("INSERT INTO roles (role_name, template_id, actions, collected_at) VALUES (?, ?, '[]', '2026-12-17')").run(`Role ${id}`, id);
  for (const p of ['User.Read.All', 'Group.Read.All']) db.prepare("INSERT INTO permissions (permission_name, collected_at) VALUES (?, '2026-12-17')").run(p);
  const stored = () => db.prepare('SELECT role_template_id, permission_name, grant_type FROM role_permission_map ORDER BY id').all().map((r) => ({ ...r }));
  const first = [{ role_template_id: 'a', permission_name: 'User.Read.All', grant_type: 'read' }, { role_template_id: 'b', permission_name: 'User.Read.All', grant_type: 'all' }];

  writeLinks(db, first);
  assert.deepEqual(stored(), first);

  const second = [{ role_template_id: 'c', permission_name: 'Group.Read.All', grant_type: 'read' }];
  writeLinks(db, second);
  assert.deepEqual(stored(), second);

  // a write that fails part-way (here, on a permission the database does not hold) puts back
  // what was there, and leaves the database usable
  assert.throws(() => writeLinks(db, [first[0], { role_template_id: 'a', permission_name: 'Missing.Read.All', grant_type: 'read' }]), /FOREIGN KEY/);
  assert.deepEqual(stored(), second);
  writeLinks(db, first);
  assert.deepEqual(stored(), first);
});
