// placeNewNodes is pure (nodes and edges in, coordinates out). layout.ts is TypeScript, which
// Node loads directly with its types stripped; that is why it imports nothing relative.

import test from 'node:test';
import assert from 'node:assert/strict';
import { placeNewNodes } from '../app-ui/atlas-app/viz/layout.ts';

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const placed = (n) => Number.isFinite(n.x) && Number.isFinite(n.y);

test('a new node starts 40–90px from its positioned neighbour, not at the origin', () => {
  const parent = { id: 'p', x: 400, y: -200 };
  const child = { id: 'c' };
  placeNewNodes([parent, child], [{ id: 'e', source: 'p', target: 'c' }], 'p');
  assert.ok(placed(child), 'child got coordinates');
  const d = dist(parent, child);
  assert.ok(d >= 40 && d <= 90, `distance from parent was ${d}`);
});

test('a neighbour beats the focus as the anchor', () => {
  const focus = { id: 'f', x: 0, y: 0 };
  const parent = { id: 'p', x: 900, y: 900 };
  const child = { id: 'c' };
  placeNewNodes([focus, parent, child], [{ id: 'e', source: 'c', target: 'p' }], 'f');
  assert.ok(dist(parent, child) <= 90, 'child blooms from its parent');
  assert.ok(dist(focus, child) > 90, 'not from the focus');
});

test('an already positioned node is left where it is', () => {
  const settled = { id: 's', x: 123, y: 456 };
  placeNewNodes([settled, { id: 'n' }], [{ id: 'e', source: 's', target: 'n' }], 's');
  assert.deepEqual([settled.x, settled.y], [123, 456]);
});

test('a node with no positioned neighbour starts beside the focus', () => {
  const focus = { id: 'f', x: -300, y: 250 };
  const orphan = { id: 'o' };
  placeNewNodes([focus, orphan], [], 'f');
  assert.ok(dist(focus, orphan) <= 90);
});

test('with no focus and nothing placed, nodes still get coordinates near the origin', () => {
  const a = { id: 'a' };
  const b = { id: 'b' };
  placeNewNodes([a, b], [{ id: 'e', source: 'a', target: 'b' }], null);
  assert.ok(placed(a) && placed(b));
  assert.ok(Math.hypot(a.x, a.y) <= 90, 'the first node starts near the origin');
  assert.ok(dist(a, b) <= 90, 'the second blooms from the first');
});

test('a chain placed in one call blooms link by link', () => {
  // only the focus is positioned; b hangs off a, which is itself new in this call
  const focus = { id: 'f', x: 1000, y: 1000 };
  const a = { id: 'a' };
  const b = { id: 'b' };
  placeNewNodes(
    [focus, a, b],
    [
      { id: 'e1', source: 'f', target: 'a' },
      { id: 'e2', source: 'a', target: 'b' },
    ],
    'f',
  );
  assert.ok(dist(focus, a) <= 90);
  assert.ok(dist(a, b) <= 90, 'b is anchored on a, placed a moment earlier');
});

test('edges already resolved to node objects by d3 are followed too', () => {
  const parent = { id: 'p', x: 50, y: 50 };
  const child = { id: 'c' };
  placeNewNodes([parent, child], [{ id: 'e', source: parent, target: child }], null);
  assert.ok(dist(parent, child) <= 90);
});

test('a large fan-out is placed in one pass', () => {
  const hub = { id: 'hub', x: 0, y: 0 };
  const leaves = Array.from({ length: 5000 }, (_, i) => ({ id: `n${i}` }));
  const edges = leaves.map((n) => ({ id: `e${n.id}`, source: 'hub', target: n.id }));
  const started = performance.now();
  placeNewNodes([hub, ...leaves], edges, 'hub');
  assert.ok(leaves.every(placed));
  assert.ok(performance.now() - started < 1000, 'indexed, not a rescan of every edge per node');
});
