// d3 force-directed SVG canvas, ported from EntraPulse Polyarchy — including its
// hard-won interaction fixes: manual double-click detection (native dblclick is
// unreliable in host iframes), reheat-only-on-structural-change (so selection and
// theme re-renders never scatter the layout), and drag that only heats the
// simulation once real movement starts.

import * as d3 from 'd3';
import { edgeColor } from './colors.js';
import { installDefs, drawNode, radiusOf } from './nodes.js';
import {
  computeRings,
  outsideView,
  pairEdges,
  pairLines,
  placeNewNodes,
  radialSeed,
  ringRadiusOf,
  type Bounds,
  type EdgePair,
  type Rings,
} from './layout.js';
import type { ExportFrame } from '../export.js';
import type { EdgeKind, GraphEdge, GraphNode, NodeKind, StoreSnapshot } from '../types.js';

const LINK_DISTANCE: Record<EdgeKind, number> = {
  navigation_property: 90,
  inheritance: 70,
  grants: 110,
  touches: 100,
};

// Hop rings: with a focus, it is pinned at the ring centre and every hop sits on its own
// ring, so distance from the focus is a position and not only a colour. Without one (the
// overview seed, or after Reset) there are no hops to ring, and the graph is held together
// by a weak pull to the origin instead.
const RING_STRENGTH = 0.8;
const DRIFT_STRENGTH = 0.03;
const COLLIDE_PAD = 14; // room the collide force keeps round every node
// Schema graphs are dense with links between nodes on the same ring (entity types that
// navigate to each other). At full strength those drag their ends together into clumps and
// off the ring; kept this weak they only nudge related nodes into neighbouring positions.
const SAME_RING_LINK_STRENGTH = 0.03;
// A node reached from several nodes on the ring inside it is pulled toward all of them, and
// so inward. Capped, the links still choose where round the ring it sits; the radial force
// alone decides how far out.
const CROSS_RING_LINK_STRENGTH = 0.3;

interface CanvasCallbacks {
  onNodeClick?: (node: GraphNode) => void;
  onNodeDblClick?: (node: GraphNode) => void;
  onBackgroundClick?: () => void;
  /** Ids of the nodes linked to this one — asked for on hover, so the canvas needs no store. */
  neighbors?: (id: string) => string[];
}

let svg: d3.Selection<SVGSVGElement, unknown, null, undefined>;
let viewport: d3.Selection<SVGGElement, unknown, null, undefined>;
let edgeLayer: d3.Selection<SVGGElement, unknown, null, undefined>;
let edgeHitLayer: d3.Selection<SVGGElement, unknown, null, undefined>;
let nodeLayer: d3.Selection<SVGGElement, unknown, null, undefined>;
let raisedLayer: d3.Selection<SVGGElement, unknown, null, undefined>; // copies painted on top; see syncRaised
let edgeTip: d3.Selection<HTMLDivElement, unknown, null, undefined>; // the edge hover tooltip, a div over the svg
let simulation: d3.Simulation<GraphNode, GraphEdge>;
let zoomBehavior: d3.ZoomBehavior<SVGSVGElement, unknown>;
let handlers: CanvasCallbacks = {};
let lastNodeCount = 0;
let lastEdgeCount = 0;
let lastFocusId: string | null = null;
let lastFocusNode: GraphNode | null = null; // kept by reference: the store caches node objects across resets
let ringCenter = { x: 0, y: 0 };
let rings: Rings = { radii: new Map(), outer: 0 }; // recomputed on every reheat
let ringsOn = false;
let degree = new Map<string, number>(); // links per node, for the link force's default strength
let lastClick: { id: string | null; t: number } = { id: null, t: 0 };
let lastCenterId: string | null = null; // last programmatic center target
let lastFitSize = { w: 0, h: 0 }; // rect size at the last successful fit
let userAdjusted = false; // user panned/zoomed since our last fit

let hoverId: string | null = null;
let dragging = false;
let selectedId: string | null = null;
let kbdFocusId: string | null = null; // the node showing a keyboard focus ring, if any
let drawContext: { focusId: string | null; maxHop: number; hasFocus: boolean } = { focusId: null, maxHop: 1, hasFocus: false };

// The edge tooltip. It can be long (every relationship between two nodes), so it must be
// readable at leisure: it lingers after the pointer leaves the edge, stays while the pointer
// is on the tooltip itself, and Escape dismisses it without moving the pointer.
const TIP_LINGER_MS = 300;
let tipPairId: string | null = null; // the pair the tooltip is showing
let overPair: { pair: EdgePair; at: MouseEvent } | null = null; // the pair the pointer is on, and where
let tipDismissedId: string | null = null; // dismissed with Escape: quiet until the pointer leaves that edge
let tipHideTimer: ReturnType<typeof setTimeout> | null = null;

// what a screen reader calls each kind of node
const KIND_NAMES: Record<string, string> = { EntityType: 'Entity', Permission: 'Permission', Role: 'Role' };

const DBLCLICK_MS = 450;
const FADE_IN_MS = 300;
const FADE_OUT_MS = 200;
const LABEL_MIN_SCALE = 0.6; // below this zoom only the focus and selection keep labels
const FIT_PADDING = 40;
const FIT_MAX_SCALE = 1.5; // a tiny graph is not blown up past this
let fitPending = false; // a structural change happened; check the fit once the layout settles
let fitAlways = false; // frame the settled layout even if it already fits
// How the view was last framed, so a container reshape repeats the right one: re-centre
// the focus at the current zoom, or re-fit the whole graph.
let lastFraming: 'center' | 'fit' = 'center';
let currentFilters: { edgeKinds: Set<EdgeKind>; nodeKinds: Set<NodeKind> } = {
  edgeKinds: new Set(),
  nodeKinds: new Set(),
}; // sets = hidden

export function initCanvas(container: HTMLElement, callbacks: CanvasCallbacks = {}) {
  handlers = callbacks;

  svg = d3.select(container).append('svg').attr('width', '100%').attr('height', '100%');

  installDefs(svg);

  viewport = svg.append('g').attr('class', 'viewport');
  edgeLayer = viewport.append('g').attr('class', 'edges');
  edgeHitLayer = viewport.append('g').attr('class', 'edge-hits'); // under the nodes, so a node always wins the pointer
  edgeTip = d3
    .select(container)
    .append('div')
    .attr('class', 'edge-tip')
    .attr('role', 'tooltip')
    .property('hidden', true)
    .on('mouseenter', cancelTipHide)
    .on('mouseleave', scheduleTipHide);
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || tipPairId === null) return;
    tipDismissedId = overPair?.pair.id ?? null; // or the next mousemove on the edge would bring it straight back
    hideEdgeTip();
  });
  nodeLayer = viewport.append('g').attr('class', 'nodes');
  raisedLayer = viewport.append('g').attr('class', 'nodes raised').attr('aria-hidden', 'true');
  // Which node, if any, is showing a keyboard focus ring: its copy has to show one too.
  // Listened for on the container and not on the node layer, because Chromium makes an
  // SVG element focusable once it has a focus listener, which would add a tab stop.
  d3.select(container)
    .on('focusin', (event: FocusEvent) => {
      const el = (event.target as Element).closest('g.node');
      let ringed = false;
      try {
        ringed = el?.matches(':focus-visible') ?? false;
      } catch {
        // an engine without :focus-visible draws no ring to copy
      }
      setKeyboardFocus(ringed && el ? d3.select<Element, GraphNode>(el).datum().id : null);
    })
    .on('focusout', () => setKeyboardFocus(null));

  zoomBehavior = d3
    .zoom<SVGSVGElement, unknown>()
    .scaleExtent([0.15, 4])
    .on('zoom', (event) => {
      if (event.sourceEvent) userAdjusted = true; // real gesture, not our own transition
      viewport.attr('transform', event.transform);
      viewport.classed('zoomed-out', event.transform.k < LABEL_MIN_SCALE);
      hideEdgeTip(); // the edge has moved out from under the pointer
    });

  svg.call(zoomBehavior).on('dblclick.zoom', null);
  svg.on('click', (event) => {
    // the invisible hover line over an edge is background as far as a click is concerned
    const target = event.target as Element;
    if (target === svg.node() || target.classList.contains('edge-hit')) handlers.onBackgroundClick?.();
  });

  simulation = d3
    .forceSimulation<GraphNode>()
    .force(
      'link',
      d3
        .forceLink<GraphNode, GraphEdge>()
        .id((d) => d.id)
        .distance(linkDistance)
        .strength(linkStrength),
    )
    .force('charge', d3.forceManyBody().strength(-300))
    .force('collide', d3.forceCollide<GraphNode>().radius((d) => radiusOf(d, false) + COLLIDE_PAD))
    .force('x', d3.forceX<GraphNode>().strength(DRIFT_STRENGTH))
    .force('y', d3.forceY<GraphNode>().strength(DRIFT_STRENGTH))
    // off until there is a focus to ring around; see setRingsActive
    .force('radial', d3.forceRadial<GraphNode>((d) => ringRadiusOf(rings, d.hop), 0, 0).strength(0))
    .on('tick', tick)
    .on('end', () => {
      // Auto-fit after an expansion only when the graph no longer fits; a small graph
      // keeps the zoom the user (or the opening glide) chose.
      if (!fitPending) return;
      fitPending = false;
      const always = fitAlways;
      fitAlways = false;
      if (always || overflows()) fitToView();
    });

  // d3's timer runs on requestAnimationFrame, which browsers freeze for hidden
  // iframes — a graph seeded while the host has the widget hidden (e.g. MCP Jam's
  // Data tab) never gets laid out. Kick the simulation whenever the canvas
  // becomes visible again; restart() resumes the timer without touching alpha,
  // and the small alpha floor spreads anything that never got a first tick.
  if (typeof IntersectionObserver === 'function') {
    new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting) && simulation.nodes().length) {
        simulation.alpha(Math.max(simulation.alpha(), 0.3)).restart();
        if (lastFitSize.w < 10) refit(); // a fit deferred while hidden — finish it now
      }
    }).observe(container);
  }

  // centerOn() measures the container exactly once, so a fit computed against a
  // hidden (0×0) iframe pins the graph top-left, and a host that reshapes the
  // container later (minimize/restore, panel resize) leaves the focus off-center.
  // Watch real geometry and re-fit — but never report sizes from here: our report
  // sets the iframe size this observer measures, which would be a feedback loop.
  if (typeof ResizeObserver === 'function') {
    let raf = 0;
    new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const { width, height } = container.getBoundingClientRect();
        if (width < 10 || height < 10) return;
        if (lastFitSize.w < 10 || lastFitSize.h < 10) {
          // first real size after a hidden/collapsed start — the earlier fit was
          // computed against nothing; redo it and spread anything unlaid-out
          if (simulation.nodes().length) simulation.alpha(Math.max(simulation.alpha(), 0.3)).restart();
          refit();
        } else if (!userAdjusted && (Math.abs(width - lastFitSize.w) > 24 || Math.abs(height - lastFitSize.h) > 24)) {
          refit(); // container reshaped materially — keep the focus centered
        }
      });
    }).observe(container);
  }
}

/**
 * The box round everything drawn for the positioned nodes: rings, body and label, as
 * rendered, since a label is centred under its node and can reach well past it on either
 * side. Labels hidden by semantic zoom are measured as if showing, because a fit can bring
 * the zoom back to where they do. Null when the canvas is empty.
 */
function graphBounds(): Bounds | null {
  const live = new Set(simulation.nodes()); // not the ones still fading out
  let b: Bounds | null = null;
  const zoomedOut = viewport.classed('zoomed-out');
  viewport.classed('zoomed-out', false);
  try {
    nodeLayer.selectAll<SVGGElement, GraphNode>('g.node').each(function (d) {
      if (!live.has(d) || !Number.isFinite(d.x) || !Number.isFinite(d.y)) return;
      const r = radiusOf(d, d.id === lastFocusId);
      let box = { x: -r, y: -r, width: 2 * r, height: 2 * r };
      try {
        // in the node's own space, so relative to its centre
        const drawn = this.getBBox();
        if (drawn.width > 0 && drawn.height > 0) box = drawn;
      } catch {
        // getBBox needs a rendered SVG; the body's circle will do for a hidden canvas
      }
      const x0 = d.x! + box.x;
      const y0 = d.y! + box.y;
      const x1 = x0 + box.width;
      const y1 = y0 + box.height;
      b = b ? { x0: Math.min(b.x0, x0), y0: Math.min(b.y0, y0), x1: Math.max(b.x1, x1), y1: Math.max(b.y1, y1) } : { x0, y0, x1, y1 };
    });
  } finally {
    viewport.classed('zoomed-out', zoomedOut);
  }
  if (!b) return null;
  const pad = 6; // getBBox leaves out stroke widths and the focus ring's glow
  const { x0, y0, x1, y1 }: Bounds = b;
  return { x0: x0 - pad, y0: y0 - pad, x1: x1 + pad, y1: y1 + pad };
}

/**
 * What Export needs to draw the whole graph, not just the visible part: the svg, its
 * viewport group, and the graph's extent in graph space, labels included. Null when the
 * canvas is empty.
 */
export function getExportFrame(): ExportFrame | null {
  const b = graphBounds();
  if (!b) return null;
  let x = b.x0;
  let y = b.y0;
  let width = b.x1 - b.x0;
  let height = b.y1 - b.y0;
  // exportPng shows labels that semantic zoom hides, so measure with them showing
  const zoomedOut = viewport.classed('zoomed-out');
  viewport.classed('zoomed-out', false);
  try {
    // the viewport's own box, in its untransformed space, covers the labels too
    const bb = viewport.node()!.getBBox();
    if (bb.width > 0 && bb.height > 0) ({ x, y, width, height } = bb);
  } catch {
    // getBBox needs a rendered SVG; the node extent will do
  } finally {
    viewport.classed('zoomed-out', zoomedOut);
  }
  const pad = 24;
  return {
    svg: svg.node()!,
    viewport: viewport.node()!,
    bounds: { x: x - pad, y: y - pad, width: width + 2 * pad, height: height + 2 * pad },
  };
}

/** True when any part of the graph lies outside the viewport at the current pan and zoom. */
function overflows(): boolean {
  const b = graphBounds();
  if (!b) return false;
  const { width, height } = (svg.node() as SVGSVGElement).getBoundingClientRect();
  if (width < 10 || height < 10) return false; // hidden: the observers frame it once it has a size
  return outsideView(b, d3.zoomTransform(svg.node() as SVGSVGElement), width, height);
}

/**
 * Pan and zoom so every node is in view, never magnifying past FIT_MAX_SCALE. A graph too
 * big for the default zoom floor lowers the floor to the scale it needs, so Fit never
 * leaves nodes clipped.
 */
export function fitToView(duration = 600) {
  const b = graphBounds();
  if (!b) return;
  const { width, height } = (svg.node() as SVGSVGElement).getBoundingClientRect();
  if (width < 10 || height < 10) return;
  const [kMin, kMax] = zoomBehavior.scaleExtent();
  const k = Math.min(
    FIT_MAX_SCALE,
    kMax,
    (width - 2 * FIT_PADDING) / (b.x1 - b.x0),
    (height - 2 * FIT_PADDING) / (b.y1 - b.y0),
  );
  if (k < kMin) zoomBehavior.scaleExtent([k, kMax]);
  userAdjusted = false;
  lastFitSize = { w: width, h: height };
  lastFraming = 'fit';
  const cx = (b.x0 + b.x1) / 2;
  const cy = (b.y0 + b.y1) / 2;
  const t = d3.zoomIdentity.translate(width / 2 - cx * k, height / 2 - cy * k).scale(k);
  svg.transition().duration(duration).call(zoomBehavior.transform, t);
}

const radialForce = () => simulation.force<d3.ForceRadial<GraphNode>>('radial')!;

// The link force calls these once its links are resolved to node objects. With rings on,
// the links are made to agree with them, or the two forces fight and neither wins: a link
// across rings is as long as the gap between its rings, which also swings a node round to
// sit outside the one it hangs off.
const ringOf = (end: string | GraphNode) => ringRadiusOf(rings, typeof end === 'object' ? end.hop : undefined);

function linkDistance(l: GraphEdge): number {
  const gap = ringsOn ? Math.abs(ringOf(l.source) - ringOf(l.target)) : 0;
  return gap || (LINK_DISTANCE[l.kind] ?? 100);
}

function linkStrength(l: GraphEdge): number {
  const id = (end: string | GraphNode) => (typeof end === 'object' ? end.id : end);
  // d3's own default: a link to a busy node pulls less
  const natural = 1 / Math.min(degree.get(id(l.source)) ?? 1, degree.get(id(l.target)) ?? 1);
  if (!ringsOn) return natural;
  return Math.min(natural, ringOf(l.source) === ringOf(l.target) ? SAME_RING_LINK_STRENGTH : CROSS_RING_LINK_STRENGTH);
}

function moveRingCenter(x: number, y: number) {
  ringCenter = { x, y };
  radialForce().x(x).y(y);
}

/** Rings when there is a focus to ring around, the weak pull to the origin when there isn't. */
function setRingsActive(on: boolean) {
  ringsOn = on;
  radialForce().strength(on ? RING_STRENGTH : 0);
  simulation.force<d3.ForceX<GraphNode>>('x')!.strength(on ? 0 : DRIFT_STRENGTH);
  simulation.force<d3.ForceY<GraphNode>>('y')!.strength(on ? 0 : DRIFT_STRENGTH);
}

/**
 * The focus is the ring centre. Rather than teleporting a new focus to the origin, the
 * rings move to wherever that node already sits, so a context flip re-rings the graph in
 * place and the centerOn glide lands on it. The outgoing focus is released; the incoming
 * one is pinned for as long as it is the focus.
 */
function retarget(nodes: GraphNode[], focusId: string | null) {
  if (lastFocusNode) {
    lastFocusNode.fx = null;
    lastFocusNode.fy = null;
  }
  lastFocusId = focusId;
  lastFocusNode = (focusId && nodes.find((n) => n.id === focusId)) || null;
  setRingsActive(lastFocusNode !== null);
  if (!lastFocusNode) return;
  if (Number.isFinite(lastFocusNode.x) && Number.isFinite(lastFocusNode.y)) {
    moveRingCenter(lastFocusNode.x!, lastFocusNode.y!);
  } else {
    lastFocusNode.x = ringCenter.x; // a freshly loaded focus starts at the centre
    lastFocusNode.y = ringCenter.y;
  }
  lastFocusNode.fx = ringCenter.x;
  lastFocusNode.fy = ringCenter.y;
}

function tick() {
  edgeLayer
    .selectAll<SVGLineElement, GraphEdge>('line')
    .attr('x1', (d) => (d.source as GraphNode).x ?? 0)
    .attr('y1', (d) => (d.source as GraphNode).y ?? 0)
    .attr('x2', (d) => (d.target as GraphNode).x ?? 0)
    .attr('y2', (d) => (d.target as GraphNode).y ?? 0);
  // every edge of a pair joins the same two nodes, so the first one positions the hit line
  edgeHitLayer
    .selectAll<SVGLineElement, EdgePair>('line')
    .attr('x1', (d) => (d.edges[0].source as GraphNode).x ?? 0)
    .attr('y1', (d) => (d.edges[0].source as GraphNode).y ?? 0)
    .attr('x2', (d) => (d.edges[0].target as GraphNode).x ?? 0)
    .attr('y2', (d) => (d.edges[0].target as GraphNode).y ?? 0);
  allNodes().attr('transform', (d) => `translate(${d.x},${d.y})`);
}

/** Every node element: the real ones and the copies in the raised layer. */
const allNodes = () => viewport.selectAll<SVGGElement, GraphNode>('g.node');

function dragBehavior() {
  // Heat the simulation only once real movement starts — a bare mousedown
  // (e.g. the first press of a double-click) must not shuffle the graph.
  let heated = false;
  return d3
    .drag<SVGGElement, GraphNode>()
    .clickDistance(4)
    .on('start', (event, d) => {
      heated = false;
      d.fx = d.x;
      d.fy = d.y;
    })
    .on('drag', (event, d) => {
      if (!heated) {
        heated = true;
        dragging = true;
        if (!event.active) simulation.alphaTarget(0.3).restart();
      }
      d.fx = event.x;
      d.fy = event.y;
      if (d === lastFocusNode) moveRingCenter(event.x, event.y); // the rings follow the focus
    })
    .on('end', (event, d) => {
      if (heated && !event.active) simulation.alphaTarget(0);
      dragging = false;
      if (d === lastFocusNode) return; // the focus stays pinned as the ring centre
      // A real drag pins the node where it was dropped — the point of dragging is
      // to rearrange the layout, and releasing it back to the simulation would
      // just spring it home. A plain press (no movement) releases as before.
      if (!heated) {
        d.fx = null;
        d.fy = null;
      }
    });
}

export function setFilters(filters: { edgeKinds: Set<EdgeKind>; nodeKinds: Set<NodeKind> }) {
  currentFilters = filters;
  hideEdgeTip(); // it lists what was showing before the change
  applyFilters();
}

/**
 * Hover spotlight: everything outside the hovered node's neighbourhood dims. A class of its
 * own rather than the legend's .dim, so the two compose.
 */
function applyHover() {
  const keep = hoverId ? new Set([hoverId, ...(handlers.neighbors?.(hoverId) ?? [])]) : null;
  const idOf = (end: string | GraphNode) => (typeof end === 'object' ? end.id : end);
  allNodes()
    .classed('hover', (d) => d.id === hoverId)
    .classed('dim-hover', (d) => keep !== null && !keep.has(d.id));
  edgeLayer
    .selectAll<SVGLineElement, GraphEdge>('line')
    .classed('dim-hover', (d) => keep !== null && idOf(d.source) !== hoverId && idOf(d.target) !== hoverId);
}

/**
 * The focus, the selection, the keyboard-focused node and the hovered node are painted
 * above everything else, so their labels are never covered. SVG paints in document order,
 * but moving the nodes themselves would move them in the tab order too: a node selected
 * from the keyboard would jump to the end, and the next Tab would leave the graph. So the
 * nodes stay put, and each of those few is drawn a second time in a layer on top. The copy
 * is for the eye only (no pointer events, hidden from assistive technology, not a tab
 * stop); the node underneath goes transparent while it has one, and is still what the
 * pointer and the keyboard act on.
 */
function syncRaised() {
  const live = new Set(simulation.nodes());
  const originals = new Map<string, SVGGElement>();
  nodeLayer.selectAll<SVGGElement, GraphNode>('g.node').each(function (d) {
    if (live.has(d)) originals.set(d.id, this);
  });
  // later is higher: the hovered node on top
  const ids = [...new Set([drawContext.focusId, selectedId, kbdFocusId, hoverId])].filter((id): id is string => id != null && originals.has(id));
  raisedLayer
    .selectAll<SVGGElement, GraphNode>('g.node')
    .data(
      ids.map((id) => d3.select<SVGGElement, GraphNode>(originals.get(id)!).datum()),
      (d) => d.id,
    )
    .join((enter) =>
      enter.append((d) => {
        // the node as it looks this instant, so a size or colour tween under way carries on
        const copy = originals.get(d.id)!.cloneNode(true) as SVGGElement;
        for (const name of ['tabindex', 'role', 'aria-label', 'opacity']) copy.removeAttribute(name);
        return copy;
      }),
    )
    .attr('class', 'node')
    .classed('focus', (d) => d.id === drawContext.focusId)
    .classed('selected', (d) => d.id === selectedId)
    .classed('kbd', (d) => d.id === kbdFocusId)
    .attr('transform', (d) => `translate(${d.x},${d.y})`)
    .call(drawNode, drawContext);
  const raised = new Set(ids);
  nodeLayer.selectAll<SVGGElement, GraphNode>('g.node').classed('has-copy', (d) => raised.has(d.id));
}

/** After anything that changes which nodes are raised: rebuild the copies, then class them like the rest. */
function refreshRaised() {
  syncRaised();
  applyFilters();
  applyHover();
}

function setKeyboardFocus(id: string | null) {
  if (id === kbdFocusId) return;
  kbdFocusId = id;
  refreshRaised();
}

/** True when the legend has filtered this edge out: its own kind, or the kind of either end. */
function edgeFiltered(d: GraphEdge): boolean {
  const { edgeKinds, nodeKinds } = currentFilters;
  const kindOf = (endpoint: string | GraphNode): NodeKind | '' => (typeof endpoint === 'object' ? endpoint.kind : '');
  return edgeKinds.has(d.kind) || nodeKinds.has(kindOf(d.source) as NodeKind) || nodeKinds.has(kindOf(d.target) as NodeKind);
}

function applyFilters() {
  const { nodeKinds } = currentFilters;
  allNodes().classed('dim', (d) => nodeKinds.has(d.kind));
  edgeLayer.selectAll<SVGLineElement, GraphEdge>('line').classed('dim', edgeFiltered);
}

/**
 * Hovering an edge names it: which way it points and, for navigation properties, what each
 * one is called — the lines themselves carry no labels. Edges the legend has filtered out
 * are left out, and a pair with nothing else on it shows no tooltip at all.
 */
function showEdgeTip(event: MouseEvent, pair: EdgePair) {
  overPair = { pair, at: event };
  if (dragging || tipDismissedId === pair.id) return;
  // The pointer may be crossing this edge on its way from another one to that one's
  // tooltip: leave the tooltip it is heading for alone. If it turns out to have stopped
  // here, lingerOver() swaps to this edge when the linger runs out.
  if (tipPairId !== null && tipPairId !== pair.id && tipHideTimer !== null) return;
  cancelTipHide();
  if (tipPairId !== pair.id) {
    const shown = pair.edges.filter((e) => !edgeFiltered(e));
    if (!shown.length) return;
    const ids = new Set(shown.map((e) => e.id));
    edgeLayer.selectAll<SVGLineElement, GraphEdge>('line').classed('hovered', (d) => ids.has(d.id));
    edgeTip
      .property('hidden', false)
      .selectAll<HTMLDivElement, string>('div')
      .data(pairLines(shown))
      .join('div')
      .text((line) => line);
    tipPairId = pair.id;
  }
  moveEdgeTip(event);
}

function leaveEdge(_event: MouseEvent, pair: EdgePair) {
  if (overPair?.pair.id === pair.id) overPair = null;
  if (tipDismissedId === pair.id) tipDismissedId = null;
  scheduleTipHide();
}

function scheduleTipHide() {
  if (tipPairId === null || tipHideTimer !== null) return;
  tipHideTimer = setTimeout(lingerOver, TIP_LINGER_MS);
}

/** The linger ran out. If the pointer has come to rest on another edge meanwhile, show that one. */
function lingerOver() {
  hideEdgeTip();
  if (overPair) showEdgeTip(overPair.at, overPair.pair);
}

function cancelTipHide() {
  if (tipHideTimer === null) return;
  clearTimeout(tipHideTimer);
  tipHideTimer = null;
}

function moveEdgeTip(event: MouseEvent) {
  if (edgeTip.property('hidden')) return;
  const tipNode = edgeTip.node()!;
  const box = (tipNode.parentNode as HTMLElement).getBoundingClientRect();
  const tip = tipNode.getBoundingClientRect();
  // beside the pointer, flipped to stay inside the canvas
  let x = event.clientX - box.left + 14;
  let y = event.clientY - box.top + 14;
  if (x + tip.width > box.width - 4) x = event.clientX - box.left - tip.width - 10;
  if (y + tip.height > box.height - 4) y = event.clientY - box.top - tip.height - 10;
  edgeTip.style('left', `${Math.max(4, x)}px`).style('top', `${Math.max(4, y)}px`);
}

function hideEdgeTip() {
  cancelTipHide();
  tipPairId = null;
  if (!edgeTip || edgeTip.property('hidden')) return;
  edgeTip.property('hidden', true);
  edgeLayer.selectAll('line.hovered').classed('hovered', false);
}

/**
 * Re-join the store snapshot into the SVG and reheat the simulation. The node elements are
 * joined in the snapshot's order and never re-ordered afterwards, so the tab order is the
 * order the nodes arrived in and a focused node keeps its keyboard focus across a render.
 */
export function render(snapshot: StoreSnapshot) {
  const { nodes, edges, focusId } = snapshot;
  const hasFocus = focusId != null;
  const maxHop = nodes.reduce((m, n) => (n.hop !== Infinity && n.hop !== undefined && n.hop > m ? n.hop : m), 1);

  edgeLayer
    .selectAll<SVGLineElement, GraphEdge>('line')
    .data(edges, (d) => d.id)
    .join(
      (enter) => {
        // the opacity attribute, not the style: a style would beat the .dim class rule
        const line = enter.append('line').attr('opacity', 0);
        line.transition('fade').duration(FADE_IN_MS).attr('opacity', 1);
        return line;
      },
      // an element still fading out can be re-joined: cancel the pending remove
      (update) => update.interrupt('fade').attr('opacity', 1),
      (exit) => exit.interrupt('fade').transition('fade').duration(FADE_OUT_MS).attr('opacity', 0).remove(),
    )
    .attr('class', 'edge')
    .attr('stroke', (d) => edgeColor(d.kind))
    .attr('stroke-width', 1.5);

  // One hover target per pair of linked nodes, not per edge: parallel edges are drawn on
  // top of each other, so the pointer could only ever reach the last of them.
  hideEdgeTip(); // the class reset above dropped the highlight; drop the tooltip with it
  edgeHitLayer
    .selectAll<SVGLineElement, EdgePair>('line')
    .data(pairEdges(edges), (d) => d.id)
    .join((enter) =>
      enter
        .append('line')
        .attr('class', 'edge-hit')
        .on('mouseenter', showEdgeTip)
        .on('mousemove', showEdgeTip) // also follows the pointer, and re-shows after a linger ran out
        .on('mouseleave', leaveEdge),
    );

  nodeLayer
    .selectAll<SVGGElement, GraphNode>('g.node')
    .data(nodes, (d) => d.id)
    .join(
      (enter) => {
        const g = enter.append('g').attr('class', 'node').attr('tabindex', 0).attr('role', 'button').attr('opacity', 0);
        g.transition('fade').duration(FADE_IN_MS).attr('opacity', 1);
        g.call(dragBehavior());
        // Double-click is detected from two clicks on the same node rather
        // than the native dblclick event — the native event needs both clicks
        // to land on the same pixel-stable element, which host iframes and
        // node drift make unreliable.
        g.on('click', (event: PointerEvent, d) => {
          event.stopPropagation();
          handlers.onNodeClick?.(d);
          if (lastClick.id === d.id && event.timeStamp - lastClick.t < DBLCLICK_MS) {
            lastClick = { id: null, t: 0 };
            handlers.onNodeDblClick?.(d);
          } else {
            lastClick = { id: d.id, t: event.timeStamp };
          }
        });
        g.on('dblclick', (event: Event) => event.stopPropagation());
        g.on('mouseenter', (_event: Event, d) => {
          if (dragging) return; // the pointer crosses other nodes mid-drag
          hoverId = d.id;
          refreshRaised();
        });
        g.on('mouseleave', () => {
          hoverId = null;
          refreshRaised();
        });
        g.on('keydown', (event: KeyboardEvent, d) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault(); // Space must not scroll the host page
            handlers.onNodeClick?.(d);
          } else if ((event.key === 'f' || event.key === 'F') && !event.ctrlKey && !event.metaKey && !event.altKey) {
            event.preventDefault();
            handlers.onNodeDblClick?.(d); // flip context
          }
        });
        return g;
      },
      (update) => update.interrupt('fade').attr('opacity', 1),
      (exit) => exit.interrupt('fade').transition('fade').duration(FADE_OUT_MS).attr('opacity', 0).remove(),
    )
    .classed('focus', (d) => d.id === focusId)
    .classed('selected', (d) => d.id === snapshot.selectedId)
    // on the merged selection so it tracks label changes
    .attr('aria-label', (d) => `${KIND_NAMES[d.kind] ?? d.kind}: ${d.label}`)
    .call(drawNode, { focusId, maxHop, hasFocus });

  selectedId = snapshot.selectedId;
  drawContext = { focusId, maxHop, hasFocus };

  // Reheat only on structural change or a context flip — selection/theme re-renders
  // must leave positions alone or a double-click's first click scatters the
  // graph before the second click lands (the first click only selects; the focus
  // moves on the second). Counts suffice for structure: nodes/edges are only
  // ever added (or wiped by reset), never swapped one-for-one.
  const structural = nodes.length !== lastNodeCount || edges.length !== lastEdgeCount;
  if (structural || focusId !== lastFocusId) {
    lastNodeCount = nodes.length;
    lastEdgeCount = edges.length;
    if (focusId !== lastFocusId) retarget(nodes, focusId);
    placeNewNodes(nodes, edges, focusId);
    // sized from what the collide force keeps clear, so a full ring isn't squeezed into two
    rings = computeRings(nodes, radiusOf, 2 * COLLIDE_PAD);
    const idOf = (end: string | GraphNode) => (typeof end === 'object' ? end.id : end);
    degree = new Map();
    for (const e of edges) {
      for (const id of [idOf(e.source), idOf(e.target)]) degree.set(id, (degree.get(id) ?? 0) + 1);
    }
    simulation.nodes(nodes);
    (simulation.force('link') as d3.ForceLink<GraphNode, GraphEdge>).links(edges);
    radialForce().radius((d) => ringRadiusOf(rings, d.hop)); // re-read every node's fresh hop
    simulation.alpha(0.5).restart();
    tick(); // position everything immediately — never render a frame without transforms
    fitPending = true;
  }

  // a hovered or keyboard-focused node that has left the canvas is neither any more
  if (hoverId && !nodes.some((n) => n.id === hoverId)) hoverId = null;
  if (kbdFocusId && !nodes.some((n) => n.id === kbdFocusId)) kbdFocusId = null;
  refreshRaised(); // after the reheat, so a node placed just now has a position to copy
}

/**
 * Redistribute: re-seed every node onto a radial tidy tree around the focus, then let the
 * forces relax from that clean start. Once several expansions are loaded the layout
 * tangles, and a plain reheat mostly reproduces the tangle. It is also the way to release
 * nodes pinned by dragging. Returns the number of nodes placed (0 when there is no focus).
 */
export function redistribute(): number {
  const nodes = simulation.nodes();
  const links = (simulation.force('link') as d3.ForceLink<GraphNode, GraphEdge>).links();
  const placed = lastFocusNode ? radialSeed(nodes, links, rings) : 0;
  if (!placed) return 0;
  // release every drag pin and relax from the clean start; the focus stays pinned as the
  // ring centre, which radialSeed laid everything around
  for (const n of nodes) {
    n.vx = 0;
    n.vy = 0;
    if (n === lastFocusNode) continue;
    n.fx = null;
    n.fy = null;
  }
  fitPending = true;
  fitAlways = true; // frame the re-laid graph once it settles
  simulation.alpha(0.6).restart();
  tick();
  return placed;
}

/**
 * Smoothly pan/zoom so the given node is centered (context flip). Resets the
 * zoom to scale 1. Against a hidden/collapsed container the fit is deferred:
 * the target is remembered and the resize/visibility observers finish the job
 * once the canvas has real dimensions.
 */
export function centerOn(nodeId: string, snapshot: StoreSnapshot) {
  lastCenterId = nodeId;
  const node = snapshot.nodes.find((n) => n.id === nodeId);
  if (!node || node.x == null) return;
  const { width, height } = (svg.node() as SVGSVGElement).getBoundingClientRect();
  if (width < 10 || height < 10) return;
  userAdjusted = false;
  lastFitSize = { w: width, h: height };
  lastFraming = 'center';
  const t = d3.zoomIdentity.translate(width / 2 - node.x, height / 2 - (node.y ?? 0));
  svg.transition().duration(600).call(zoomBehavior.transform, t);
}

/** Re-center the last center target at the current zoom scale — used when the
 *  container changes shape, so unlike centerOn it must not reset the zoom. */
function refit() {
  if (lastFraming === 'fit') {
    fitToView(200); // the whole graph was in view; keep it so in the new shape
    return;
  }
  if (!lastCenterId) return;
  const { width, height } = (svg.node() as SVGSVGElement).getBoundingClientRect();
  if (width < 10 || height < 10) return;
  const node = simulation.nodes().find((n) => n.id === lastCenterId);
  if (!node || node.x == null) return;
  userAdjusted = false;
  lastFitSize = { w: width, h: height };
  const k = d3.zoomTransform(svg.node() as SVGSVGElement).k;
  const t = d3.zoomIdentity.translate(width / 2 - k * node.x, height / 2 - k * (node.y ?? 0)).scale(k);
  svg.transition().duration(200).call(zoomBehavior.transform, t);
}
