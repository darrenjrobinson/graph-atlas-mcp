// buildExportJson and exportBaseName are the pure half of Export; exportPng needs a browser
// and is checked there.

import test from 'node:test';
import assert from 'node:assert/strict';
import { buildExportJson, exportBaseName } from '../app-ui/atlas-app/export.ts';

const group = {
  id: 'group',
  kind: 'EntityType',
  label: 'group',
  hop: 0,
  data: { change_count: 3 },
  // runtime state the canvas and the store hang on a node
  x: 12.5,
  y: -40,
  fx: 12.5,
  fy: -40,
  expanded: true,
  expandedIn: new Set(['entity:v1.0']),
  timeline: { total: 1, events: [{ date: '2026-12-01' }] },
};
const dirObj = { id: 'directoryobject', kind: 'EntityType', label: 'directoryObject', hop: 1, data: {} };
const perm = { id: 'Group.Read.All', kind: 'Permission', label: 'Group.Read.All', hop: Infinity, data: {} };
// after a d3 forceLink pass, endpoints are node objects
const edges = [
  { id: 'group|navigation_property|directoryobject|members', source: group, target: dirObj, kind: 'navigation_property', label: 'members' },
  { id: 'Group.Read.All|touches|group|touches', source: 'Group.Read.All', target: 'group', kind: 'touches', label: 'touches' },
];
const at = new Date('2026-12-13T09:30:00Z');

test('buildExportJson: context, focus, nodes and edges as plain data', () => {
  const out = buildExportJson({
    snapshot: { nodes: [group, dirObj, perm], edges, focusId: 'group', selectedId: null },
    view: 'entity',
    endpoint: 'v1.0',
    changesSince: '2026-11-13',
    version: '0.5.0',
    exportedAt: at,
  });
  assert.equal(out.exportedAt, '2026-12-13T09:30:00.000Z');
  assert.equal(out.version, '0.5.0');
  assert.deepEqual([out.view, out.endpoint, out.changesSince], ['entity', 'v1.0', '2026-11-13']);
  assert.deepEqual(out.focus, { id: 'group', kind: 'EntityType', label: 'group' });
  assert.deepEqual(out.nodes[0], { id: 'group', kind: 'EntityType', label: 'group', hop: 0, data: { change_count: 3 } });
  assert.equal(out.nodes[2].hop, null, 'Infinity has no JSON form');
  assert.deepEqual(
    out.edges.map((e) => [e.source, e.kind, e.target, e.label]),
    [
      ['group', 'navigation_property', 'directoryobject', 'members'],
      ['Group.Read.All', 'touches', 'group', 'touches'],
    ],
  );
});

test('buildExportJson: layout and cache state stay out, and the result survives JSON', () => {
  const out = buildExportJson({ snapshot: { nodes: [group], edges: [], focusId: 'group', selectedId: null }, exportedAt: at });
  assert.deepEqual(Object.keys(out.nodes[0]).sort(), ['data', 'hop', 'id', 'kind', 'label']);
  assert.deepEqual(JSON.parse(JSON.stringify(out)), out);
});

test('buildExportJson: a node with no hop yet exports null, not undefined', () => {
  const out = buildExportJson({ snapshot: { nodes: [{ id: 'x', kind: 'Role', label: 'x', data: {} }], edges: [], focusId: null, selectedId: null }, exportedAt: at });
  assert.equal(out.nodes[0].hop, null);
});

test('buildExportJson: no focus and nothing passed for context', () => {
  const out = buildExportJson({ snapshot: { nodes: [], edges: [], focusId: null, selectedId: null }, exportedAt: at });
  assert.equal(out.focus, null);
  assert.deepEqual([out.view, out.endpoint, out.changesSince, out.version], [null, null, null, null]);
  assert.deepEqual(out.nodes, []);
  assert.deepEqual(out.edges, []);
});

test('buildExportJson: a focus id that is not on the canvas exports no focus', () => {
  const out = buildExportJson({ snapshot: { nodes: [dirObj], edges: [], focusId: 'group', selectedId: null }, exportedAt: at });
  assert.equal(out.focus, null);
});

test('exportBaseName: focus slug and date', () => {
  assert.equal(exportBaseName('group', at), 'graph-atlas-group-2026-12-13');
  assert.equal(exportBaseName('User Administrator', at), 'graph-atlas-user-administrator-2026-12-13');
  assert.equal(exportBaseName('microsoft.directory/users/create', at), 'graph-atlas-microsoft-directory-users-create-2026-12-13');
  assert.equal(exportBaseName("  Zoë / O'Brien (Admin) ", at), 'graph-atlas-zoe-o-brien-admin-2026-12-13');
});

test('exportBaseName: no focus leaves the date alone', () => {
  assert.equal(exportBaseName('', at), 'graph-atlas-2026-12-13');
  assert.equal(exportBaseName(null, at), 'graph-atlas-2026-12-13');
  assert.equal(exportBaseName('///', at), 'graph-atlas-2026-12-13');
});

test('exportBaseName: a long focus name is cut to 60 characters', () => {
  assert.ok(exportBaseName('x'.repeat(200), at).length <= 'graph-atlas-'.length + 60 + 11);
});
