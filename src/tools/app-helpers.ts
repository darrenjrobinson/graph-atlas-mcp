import type { Delta } from '../schema-graph.js';
import { RESPONSE_CEILING_CHARS, resultChars } from './respond.js';
import type { ToolResult } from './respond.js';

// A graph result may use most of the ceiling guard() enforces, not just the lower response
// target: it travels twice (see fitGraph), and the densest neighbourhoods in today's schema
// come to 53,000 characters that way. Trimming those to the target would halve what the
// canvas shows for exactly the nodes people open it to explore.
const GRAPH_RESULT_BUDGET_CHARS = Math.floor(RESPONSE_CEILING_CHARS * 0.9);
const MIN_GRAPH_NODES = 5;

/**
 * Result helpers shared by the MCP App tools. Node ids/labels are rendered into the
 * text block, not just structuredContent, because not every MCP client shows the
 * model the latter (pattern from EntraPulse Polyarchy).
 */
export function ok(text: string, structuredContent: Record<string, unknown>) {
  return { content: [{ type: 'text' as const, text }], structuredContent };
}

export function fail(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return { content: [{ type: 'text' as const, text: message }], isError: true as const };
}

// The text block repeats what structuredContent already carries, so prose is clipped here:
// role and permission descriptions run to several hundred characters a node. Ids, labels and
// every count stay whole — they are what a model, and the app's text fallback
// (bridge.ts parseFencedDelta, for hosts that strip structuredContent), act on.
const TEXT_FIELD_CLIP_CHARS = 160;

function clipText(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    out[key] = typeof value === 'string' && value.length > TEXT_FIELD_CLIP_CHARS ? `${value.slice(0, TEXT_FIELD_CLIP_CHARS)}…` : value;
  }
  return out;
}

/** Delta rendered for the text block: message plus compact node/edge JSON. */
export function deltaText(delta: Delta): string {
  const nodes = delta.nodes.map((n) => ({ id: n.id, kind: n.kind, label: n.label, ...clipText(n.data) }));
  const edges = delta.edges.map(({ source, kind, target, label }) => ({ source, kind, target, label }));
  return `${delta.message}\n\`\`\`json\n${JSON.stringify({ nodes, edges })}\n\`\`\``;
}

/**
 * A graph as a tool result that fits, by building a smaller graph when the first one does not.
 *
 * The graph travels twice: structuredContent for the app, and the text block for the model
 * and for hosts that drop structuredContent, where the app rebuilds the graph from the text
 * (bridge.ts parseFencedDelta). Both copies must therefore be the same graph. Cutting only
 * the text copy to save space would hand those hosts nodes with no edges, as a success: the
 * app would draw it, mark the node expanded and cache it, and no retry could bring the
 * relationships back. So the two are never trimmed apart — `build` is called again with a
 * lower node limit, and the builders rank what they keep and say so in the message
 * ("most-changed 29 of 61 neighbors shown").
 *
 * `build` receives undefined first (the builder's own default), then falling limits. A limit
 * that changes nothing is passed over, not adopted: some builders ignore it (a focused
 * permission or role — bounded by their own caps) and an overview counts roles or
 * permissions with it, not nodes. If nothing brings the result under the budget it is
 * returned as it is and guard() decides — an error the app shows, not a graph missing parts.
 */
export function fitGraph<T extends { nodes: unknown[] }>(
  build: (limit: number | undefined) => T | { error: string },
  toResult: (graph: T) => ToolResult,
  budget = GRAPH_RESULT_BUDGET_CHARS,
): ToolResult | { error: string } {
  const first = build(undefined);
  if ('error' in first) return first as { error: string };

  let nodes = (first as T).nodes.length;
  let best = toResult(first as T);
  let bestChars = resultChars(best);
  for (let limit = nodes; bestChars > budget && limit > MIN_GRAPH_NODES; ) {
    limit = Math.max(MIN_GRAPH_NODES, Math.floor(Math.min(limit, nodes) * 0.75));
    const next = build(limit);
    if ('error' in next) break;
    const result = toResult(next as T);
    const chars = resultChars(result);
    if (chars >= bestChars) continue;
    nodes = (next as T).nodes.length;
    best = result;
    bestChars = chars;
  }
  return best;
}
