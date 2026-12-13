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
