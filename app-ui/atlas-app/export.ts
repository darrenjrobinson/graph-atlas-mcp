// Export what's on the canvas: a PNG for tickets, reviews and write-ups, and the same graph
// as JSON. buildExportJson and exportBaseName are pure and tested in tests/export.test.mjs,
// which loads this file directly: keep the runtime imports to none. exportPng needs a browser.

import type { GraphNode, StoreSnapshot } from './types.js';

const idOf = (endpoint: string | GraphNode): string => (typeof endpoint === 'object' && endpoint ? endpoint.id : endpoint);

/** "graph-atlas-<focus>-<yyyy-mm-dd>": a file name safe on every OS. */
export function exportBaseName(focusLabel: string | null | undefined, date = new Date()): string {
  const slug = String(focusLabel ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '') // the accents NFKD split off their letters
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  const day = date.toISOString().slice(0, 10);
  return slug ? `graph-atlas-${slug}-${day}` : `graph-atlas-${day}`;
}

export interface ExportInput {
  snapshot: StoreSnapshot;
  /** The tab the graph was explored on, the Graph endpoint, and the start of the change window. */
  view?: string | null;
  endpoint?: string | null;
  changesSince?: string | null;
  version?: string | null;
  exportedAt?: Date;
}

/**
 * The graph as plain data. Layout state (positions, pins) and loaded change timelines are
 * left out: the first is meaningless outside the canvas, the second is reloadable and can be
 * long. Unreached hops become null, since JSON has no Infinity.
 */
export function buildExportJson({ snapshot, view = null, endpoint = null, changesSince = null, version = null, exportedAt = new Date() }: ExportInput) {
  const focus = snapshot.nodes.find((n) => n.id === snapshot.focusId);
  return {
    exportedAt: exportedAt.toISOString(),
    version,
    view,
    endpoint,
    changesSince,
    focus: focus ? { id: focus.id, kind: focus.kind, label: focus.label } : null,
    nodes: snapshot.nodes.map((n) => ({
      id: n.id,
      kind: n.kind,
      label: n.label,
      hop: n.hop != null && Number.isFinite(n.hop) ? n.hop : null,
      data: n.data ?? {},
    })),
    edges: snapshot.edges.map((e) => ({
      id: e.id,
      source: idOf(e.source),
      target: idOf(e.target),
      kind: e.kind,
      label: e.label,
    })),
  };
}

/** What exportPng draws from; see getExportFrame() in viz/canvas.ts. */
export interface ExportFrame {
  svg: SVGSVGElement;
  viewport: SVGGElement;
  /** The graph's extent in graph space, labels included. */
  bounds: { x: number; y: number; width: number; height: number };
}

// what the PNG needs from CSS: the stylesheet doesn't travel with a serialised SVG
const INLINE_PROPS = [
  'display',
  'visibility',
  'opacity',
  'fill',
  'fill-opacity',
  'stroke',
  'stroke-opacity',
  'stroke-width',
  'stroke-dasharray',
  'stroke-linejoin',
  'stroke-linecap',
  'paint-order',
  'font-family',
  'font-size',
  'font-weight',
  'text-anchor',
  'dominant-baseline',
];
const MAX_SIDE = 8192; // stay under browsers' canvas limits

/**
 * Rasterise the whole graph to a PNG (base64, no data: prefix), not only the part in view.
 * Styles are copied from the live elements, so the theme and the legend filters come out as
 * they look; labels hidden by semantic zoom are shown, since the image has room for them.
 *
 * The drawing is copied before the first await, so the image is of the graph as it stood
 * when this was called, whatever changes while it renders. Callers rely on that to keep the
 * image and the JSON beside it in step: keep the copy ahead of any await.
 */
export async function exportPng(frame: ExportFrame, { background, scale = 2 }: { background?: string; scale?: number } = {}): Promise<string> {
  const { svg, viewport, bounds } = frame;
  const zoomedOut = viewport.classList.contains('zoomed-out');
  viewport.classList.remove('zoomed-out'); // computed styles below see every label
  let clone: SVGSVGElement;
  try {
    clone = svg.cloneNode(true) as SVGSVGElement;
    const live = svg.querySelectorAll('*');
    const copies = clone.querySelectorAll('*');
    for (let i = 0; i < live.length; i++) {
      // icon definitions inherit their paint from each <use> that draws them; inlining the
      // definitions' own computed (default black) fill would override it
      if (live[i].closest('defs')) continue;
      const cs = getComputedStyle(live[i]);
      copies[i].setAttribute('style', INLINE_PROPS.map((p) => `${p}:${cs.getPropertyValue(p)}`).join(';'));
    }
  } finally {
    if (zoomedOut) viewport.classList.add('zoomed-out');
  }

  const { x, y, width, height } = bounds;
  const k = Math.min(scale, MAX_SIDE / width, MAX_SIDE / height);
  const w = Math.max(1, Math.round(width * k));
  const h = Math.max(1, Math.round(height * k));
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  clone.setAttribute('viewBox', `${x} ${y} ${width} ${height}`);
  clone.setAttribute('width', String(w));
  clone.setAttribute('height', String(h));
  clone.querySelector('g.viewport')?.removeAttribute('transform');
  if (background) {
    const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    for (const [a, v] of Object.entries({ x, y, width, height, fill: background })) rect.setAttribute(a, String(v));
    clone.insertBefore(rect, clone.firstChild);
  }

  const markup = new XMLSerializer().serializeToString(clone);
  const img = new Image();
  img.decoding = 'sync';
  await new Promise<void>((resolve, reject) => {
    img.onload = () => resolve();
    img.onerror = () => reject(new Error('Could not render the graph as an image'));
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`;
  });
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Could not render the graph as an image');
  ctx.drawImage(img, 0, 0, w, h);
  return canvas.toDataURL('image/png').split(',')[1];
}
