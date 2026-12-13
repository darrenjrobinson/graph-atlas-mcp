// computeRings turns hop distances into ring radii; pure, so tested without a DOM.

import test from 'node:test';
import assert from 'node:assert/strict';
import { computeRings, ringRadiusOf, RING_BASE } from '../app-ui/atlas-app/viz/layout.ts';

const R = 16;
const radiusOf = (_n, isFocus) => (isFocus ? R * 1.45 : R);
const ring = (hop, count) => Array.from({ length: count }, (_, i) => ({ id: `h${hop}n${i}`, hop }));

test('the focus is the centre and a sparse graph gets evenly spaced rings', () => {
  const rings = computeRings([...ring(0, 1), ...ring(1, 3), ...ring(2, 4)], radiusOf);
  assert.equal(rings.radii.get(0), 0);
  assert.equal(rings.radii.get(1), RING_BASE);
  assert.equal(rings.radii.get(2), 2 * RING_BASE);
});

test('a crowded ring grows until its nodes fit round it', () => {
  const gap = 28;
  const rings = computeRings([...ring(0, 1), ...ring(1, 60)], radiusOf, gap);
  const r1 = rings.radii.get(1);
  assert.ok(r1 > RING_BASE, `ring 1 grew to ${r1}`);
  assert.ok(2 * Math.PI * r1 >= 60 * (2 * R + gap) - 1e-6, 'circumference holds every node and its gap');
});

test('a crowded inner ring pushes the next one out, never the other way round', () => {
  const rings = computeRings([...ring(0, 1), ...ring(1, 200), ...ring(2, 2)], radiusOf);
  assert.ok(rings.radii.get(2) >= rings.radii.get(1) + RING_BASE * 0.6);
});

test('unreachable nodes sit outside the last ring', () => {
  const nodes = [...ring(0, 1), ...ring(1, 3), { id: 'lost', hop: Infinity }, { id: 'unset' }];
  const rings = computeRings(nodes, radiusOf);
  assert.equal(rings.outer, RING_BASE + RING_BASE);
  assert.equal(ringRadiusOf(rings, Infinity), rings.outer);
  assert.equal(ringRadiusOf(rings, undefined), rings.outer);
  assert.equal(ringRadiusOf(rings, 1), RING_BASE);
});

test('a hop the rings were not computed for falls back to its spacing', () => {
  const rings = computeRings(ring(0, 1), radiusOf);
  assert.equal(ringRadiusOf(rings, 3), 3 * RING_BASE);
});

test('with no focus there are no rings', () => {
  const rings = computeRings([{ id: 'a', hop: Infinity }, { id: 'b', hop: Infinity }], radiusOf);
  assert.equal(rings.radii.size, 0);
});
