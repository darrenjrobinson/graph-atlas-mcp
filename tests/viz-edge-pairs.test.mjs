// pairEdges and pairLines are the pure half of the edge tooltip: which edges share a hover
// target, and what the tooltip says about them.

import test from 'node:test';
import assert from 'node:assert/strict';
import { pairEdges, pairLines } from '../app-ui/atlas-app/viz/layout.ts';

const nav = (source, target, label) => ({ id: `${source}|navigation_property|${target}|${label}`, source, target, kind: 'navigation_property', label });
const inherits = (source, target) => ({ id: `${source}|inheritance|${target}|inherits`, source, target, kind: 'inheritance', label: 'inherits' });

test('parallel edges between two nodes share one pair', () => {
  const pairs = pairEdges([nav('group', 'directoryobject', 'members'), nav('group', 'directoryobject', 'owners'), nav('group', 'team', 'team')]);
  assert.equal(pairs.length, 2);
  assert.deepEqual(pairs.map((p) => p.edges.length), [2, 1]);
});

test('edges in opposite directions share a pair', () => {
  const pairs = pairEdges([nav('user', 'group', 'memberOf'), nav('group', 'user', 'members')]);
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0].edges.length, 2);
});

test('a pair id is the same whichever edge is seen first', () => {
  const [a] = pairEdges([nav('user', 'group', 'memberOf')]);
  const [b] = pairEdges([nav('group', 'user', 'members')]);
  assert.equal(a.id, b.id);
});

test('an edge from a node to itself has no pair', () => {
  assert.deepEqual(pairEdges([nav('user', 'user', 'manager')]), []);
});

test('ends already resolved to node objects pair by id', () => {
  const group = { id: 'group', label: 'group' };
  const dirObj = { id: 'directoryobject', label: 'directoryObject' };
  const pairs = pairEdges([
    { ...nav('group', 'directoryobject', 'members'), source: group, target: dirObj },
    nav('group', 'directoryobject', 'owners'),
  ]);
  assert.equal(pairs.length, 1);
});

test('one line lists every property in a direction, sorted', () => {
  const lines = pairLines([nav('group', 'directoryobject', 'owners'), nav('group', 'directoryobject', 'members')]);
  assert.deepEqual(lines, ['group → directoryobject · members, owners']);
});

test('each direction and each kind gets its own line', () => {
  const lines = pairLines([nav('user', 'group', 'memberOf'), nav('group', 'user', 'members'), inherits('user', 'group')]);
  assert.deepEqual(lines, ['user → group · memberOf', 'group → user · members', 'user → group · inherits']);
});

test('resolved ends are named by label, not id', () => {
  const group = { id: 'group', label: 'group' };
  const dirObj = { id: 'directoryobject', label: 'directoryObject' };
  const lines = pairLines([{ ...nav('group', 'directoryobject', 'members'), source: group, target: dirObj }]);
  assert.deepEqual(lines, ['group → directoryObject · members']);
});

test('a repeated label is listed once', () => {
  const lines = pairLines([nav('a', 'b', 'x'), { ...nav('a', 'b', 'x'), id: 'dup' }]);
  assert.deepEqual(lines, ['a → b · x']);
});
