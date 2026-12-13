// Layout maths for the canvas, kept apart from it so it can be tested: nothing here touches
// the DOM or the store. Keep it that way, and keep the runtime imports to bare packages
// (types are erased): Node loads this file directly in tests/viz-*.test.mjs, and it cannot
// follow the bundler-style './x.js' specifiers the rest of the app uses.

import type { GraphEdge, GraphNode } from '../types.js';

const idOf = (endpoint: string | GraphNode): string => (typeof endpoint === 'object' ? endpoint.id : endpoint);

/**
 * Give never-positioned nodes a starting spot next to a positioned neighbour (or the
 * focus), instead of d3's default spiral around the global origin — expansions bloom out of
 * the node they came from, and a node can never render without coordinates even if the
 * simulation is frozen.
 */
export function placeNewNodes(nodes: GraphNode[], edges: GraphEdge[], focusId: string | null): void {
  const positioned = new Map<string, GraphNode>();
  for (const n of nodes) {
    if (Number.isFinite(n.x) && Number.isFinite(n.y)) positioned.set(n.id, n);
  }
  const focus = focusId ? positioned.get(focusId) : undefined;
  // Index neighbours once so each new node looks only at its own edges: a role expansion
  // brings in hundreds of nodes, and rescanning every edge for each of them is quadratic.
  const neighbours = new Map<string, string[]>();
  const link = (a: string, b: string) => {
    const list = neighbours.get(a);
    if (list) list.push(b);
    else neighbours.set(a, [b]);
  };
  for (const e of edges) {
    const src = idOf(e.source);
    const tgt = idOf(e.target);
    link(src, tgt);
    link(tgt, src);
  }
  for (const n of nodes) {
    if (positioned.has(n.id)) continue;
    // the first positioned neighbour other than the focus; failing that, the focus
    let anchor = focus;
    for (const id of neighbours.get(n.id) ?? []) {
      const p = positioned.get(id);
      if (!p) continue;
      anchor = p;
      if (p !== focus) break;
    }
    const angle = Math.random() * 2 * Math.PI;
    const radius = 40 + Math.random() * 50;
    n.x = (anchor?.x ?? 0) + Math.cos(angle) * radius;
    n.y = (anchor?.y ?? 0) + Math.sin(angle) * radius;
    positioned.set(n.id, n);
  }
}

/** How a node's drawn radius is looked up; passed in so this module needs nothing from nodes.ts. */
export type RadiusOf = (node: GraphNode, isFocus: boolean) => number;

export const RING_BASE = 120; // ring spacing when a ring isn't crowded
export const RING_GAP = 10; // default breathing room between neighbours sharing a ring

/** One radius per hop, and where nodes the focus can't reach sit. */
export interface Rings {
  radii: Map<number, number>;
  outer: number;
}

const reachable = (hop: number | undefined): hop is number => hop != null && Number.isFinite(hop);

/**
 * Size each hop's ring so its population fits around the circumference — a big fan-out
 * grows its ring instead of overlapping — and keep rings monotonic so a crowded inner ring
 * never swallows the next one. `gap` is the room each node needs beyond its own diameter.
 */
export function computeRings(nodes: GraphNode[], radiusOf: RadiusOf, gap = RING_GAP): Rings {
  const span = new Map<number, number>(); // hop -> summed node diameters + gaps
  for (const n of nodes) {
    if (!reachable(n.hop)) continue;
    span.set(n.hop, (span.get(n.hop) ?? 0) + 2 * radiusOf(n, n.hop === 0) + gap);
  }
  const radii = new Map<number, number>();
  let prev = 0;
  for (const hop of [...span.keys()].sort((a, b) => a - b)) {
    const r = hop === 0 ? 0 : Math.max(hop * RING_BASE, span.get(hop)! / (2 * Math.PI), prev + RING_BASE * 0.6);
    radii.set(hop, r);
    prev = r;
  }
  return { radii, outer: prev + RING_BASE };
}

/** The ring a node belongs on; unreachable nodes sit outside them all. */
export function ringRadiusOf(rings: Rings, hop: number | undefined): number {
  if (!reachable(hop)) return rings.outer;
  return rings.radii.get(hop) ?? hop * RING_BASE;
}

/** A box in graph space. */
export interface Bounds {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/**
 * True when any part of a graph-space box lies outside the viewport once projected through
 * the zoom transform. Size alone is not enough to decide whether to re-fit: a graph small
 * enough to fit can still be pushed partly off screen by an expansion that grows it on one
 * side.
 */
export function outsideView(b: Bounds, { k, x, y }: { k: number; x: number; y: number }, width: number, height: number): boolean {
  return b.x0 * k + x < 0 || b.y0 * k + y < 0 || b.x1 * k + x > width || b.y1 * k + y > height;
}

/** Every relationship drawn between one pair of nodes, whichever way each points. */
export interface EdgePair {
  id: string;
  edges: GraphEdge[];
}

/**
 * Group edges by the two nodes they join. Several edges between the same two nodes are
 * drawn as coincident lines (one per navigation property, say), so the pointer cannot tell
 * them apart: the canvas gives each pair one hover target and lists everything on it.
 * A node's edge to itself has no length to hover and is left out.
 */
export function pairEdges(edges: GraphEdge[]): EdgePair[] {
  const pairs = new Map<string, EdgePair>();
  for (const e of edges) {
    const a = idOf(e.source);
    const b = idOf(e.target);
    if (a === b) continue;
    const id = a < b ? `${a}\n${b}` : `${b}\n${a}`;
    const pair = pairs.get(id);
    if (pair) pair.edges.push(e);
    else pairs.set(id, { id, edges: [e] });
  }
  return [...pairs.values()];
}

/**
 * One line of text per direction and kind: "group → directoryObject · members, owners".
 * Ends are named by their label once d3 has resolved them to nodes, by their id before.
 */
export function pairLines(edges: GraphEdge[]): string[] {
  const nameOf = (endpoint: string | GraphNode): string => (typeof endpoint === 'object' ? endpoint.label : endpoint);
  const lines = new Map<string, { from: string; to: string; labels: Set<string> }>();
  for (const e of edges) {
    const key = `${idOf(e.source)}\n${idOf(e.target)}\n${e.kind}`;
    const line = lines.get(key);
    if (line) line.labels.add(e.label);
    else lines.set(key, { from: nameOf(e.source), to: nameOf(e.target), labels: new Set([e.label]) });
  }
  return [...lines.values()].map(
    ({ from, to, labels }) => `${from} → ${to} · ${[...labels].sort((x, y) => x.localeCompare(y)).join(', ')}`,
  );
}
