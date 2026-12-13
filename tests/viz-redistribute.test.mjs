// radialSeed is the pure half of Redistribute: nodes, resolved edges and the ring radii in,
// coordinates out.

import test from 'node:test';
import assert from 'node:assert/strict';
import { computeRings, radialSeed } from '../app-ui/atlas-app/viz/layout.ts';

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const link = (a, b) => ({ id: `${a.id}|navigation_property|${b.id}|x`, source: a, target: b, kind: 'navigation_property', label: 'x' });
const radiusOf = () => 16;
const seed = (nodes, edges) => radialSeed(nodes, edges, computeRings(nodes, radiusOf));

/** focus -> a, b; a -> c; b -> c (reached two ways) and b -> d; z unreachable */
function graph() {
  const f = { id: 'f', kind: 'EntityType', hop: 0, x: 50, y: -20 };
  const a = { id: 'a', kind: 'EntityType', hop: 1, x: 999, y: 999 };
  const b = { id: 'b', kind: 'EntityType', hop: 1 };
  const c = { id: 'c', kind: 'EntityType', hop: 2 };
  const d = { id: 'd', kind: 'EntityType', hop: 2 };
  const z = { id: 'z', kind: 'EntityType', hop: Infinity };
  return { f, a, b, c, d, z, nodes: [f, a, b, c, d, z], edges: [link(f, a), link(f, b), link(a, c), link(b, c), link(b, d)] };
}

test('every node gets coordinates and the focus stays where it was', () => {
  const g = graph();
  assert.equal(seed(g.nodes, g.edges), 6);
  for (const n of g.nodes) assert.ok(Number.isFinite(n.x) && Number.isFinite(n.y), `${n.id} placed`);
  assert.ok(Math.abs(g.f.x - 50) < 1e-9);
  assert.ok(Math.abs(g.f.y + 20) < 1e-9);
});

test('each hop shares one ring, rings grow outward, unreachable nodes sit outside', () => {
  const g = graph();
  seed(g.nodes, g.edges);
  const r1 = dist(g.f, g.a);
  const r2 = dist(g.f, g.c);
  assert.ok(Math.abs(dist(g.f, g.b) - r1) < 1e-6, 'hop-1 nodes share a ring');
  assert.ok(Math.abs(dist(g.f, g.d) - r2) < 1e-6, 'hop-2 nodes share a ring, the doubly reached one included');
  assert.ok(r2 > r1, 'hop 2 is further out than hop 1');
  assert.ok(dist(g.f, g.z) > r2, 'the unreachable node is outermost');
});

test('nodes land on the rings the radial force will hold them to', () => {
  const g = graph();
  const rings = computeRings(g.nodes, radiusOf);
  radialSeed(g.nodes, g.edges, rings);
  assert.ok(Math.abs(dist(g.f, g.a) - rings.radii.get(1)) < 1e-6);
  assert.ok(Math.abs(dist(g.f, g.c) - rings.radii.get(2)) < 1e-6);
  assert.ok(Math.abs(dist(g.f, g.z) - rings.outer) < 1e-6);
});

test('an uncrowded graph uses 120px per hop', () => {
  const g = graph();
  seed(g.nodes, g.edges);
  assert.ok(Math.abs(dist(g.f, g.a) - 120) < 1e-6);
  assert.ok(Math.abs(dist(g.f, g.c) - 240) < 1e-6);
});

test('children sit round the ring next to their parent', () => {
  // two hop-1 parents on opposite sides, each with three children
  const f = { id: 'f', hop: 0, x: 0, y: 0 };
  const p = { id: 'p', hop: 1 };
  const q = { id: 'q', hop: 1 };
  const pc = [0, 1, 2].map((i) => ({ id: `pc${i}`, hop: 2 }));
  const qc = [0, 1, 2].map((i) => ({ id: `qc${i}`, hop: 2 }));
  const nodes = [f, p, q, ...pc, ...qc];
  seed(nodes, [link(f, p), link(f, q), ...pc.map((c) => link(p, c)), ...qc.map((c) => link(q, c))]);
  for (const c of pc) assert.ok(dist(c, p) < dist(c, q), `${c.id} is nearer its own parent`);
  for (const c of qc) assert.ok(dist(c, q) < dist(c, p), `${c.id} is nearer its own parent`);
});

test('a crowded ring spreads its nodes without overlap', () => {
  const f = { id: 'f', hop: 0, x: 0, y: 0 };
  const members = Array.from({ length: 60 }, (_, i) => ({ id: `m${i}`, hop: 1 }));
  seed([f, ...members], members.map((m) => link(f, m)));
  const r = dist(f, members[0]);
  assert.ok(r > 120, `ring grew to ${r}`);
  let closest = Infinity;
  for (let i = 0; i < members.length; i++) {
    for (let j = i + 1; j < members.length; j++) closest = Math.min(closest, dist(members[i], members[j]));
  }
  assert.ok(closest >= 2 * 16, `closest pair is ${closest} apart`);
});

test('returns 0 and moves nothing when there is no focus', () => {
  const lone = { id: 'x', hop: Infinity, x: 7, y: 8 };
  assert.equal(seed([lone], []), 0);
  assert.equal(lone.x, 7);
});

test('edges still carrying id strings are skipped, not crashed on', () => {
  const f = { id: 'f', hop: 0, x: 0, y: 0 };
  const a = { id: 'a', hop: 1 };
  assert.equal(seed([f, a], [{ id: 'e', source: 'f', target: 'a', kind: 'navigation_property', label: 'x' }]), 2);
  assert.ok(Number.isFinite(a.x), 'unparented reachable node still lands on the outer ring');
});

test('linked nodes from a disconnected earlier exploration land on the outer ring', () => {
  const f = { id: 'f', hop: 0, x: 0, y: 0 };
  const a = { id: 'a', hop: 1 };
  const y1 = { id: 'y1', hop: Infinity, x: 999, y: 999 };
  const y2 = { id: 'y2', hop: Infinity, x: -999, y: 999 };
  const nodes = [f, a, y1, y2];
  const rings = computeRings(nodes, radiusOf);
  radialSeed(nodes, [link(f, a), link(y1, y2)], rings);
  for (const n of [y1, y2]) {
    assert.ok(Math.abs(dist(f, n) - rings.outer) < 1e-6, `${n.id} sits on the outer ring, ${dist(f, n)} from the focus`);
  }
});
