import type { Delta } from '../schema-graph.js';
import { RESPONSE_CEILING_CHARS } from './respond.js';

// Just under the ceiling guard() enforces, so a reduced result is never a withheld one. It is
// deliberately not the lower response target: the densest neighbourhoods in today's schema
// come to 53,000 characters, and abridging those would take the edges away from a model that
// only sees the text block. This is for the schema outgrowing that, not for trimming it now.
const APP_RESULT_BUDGET_CHARS = Math.floor(RESPONSE_CEILING_CHARS * 0.9);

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

type TextDetail = 'full' | 'bare-nodes' | 'no-edges';

/** Delta rendered for the text block: message plus compact node/edge JSON. */
export function deltaText(delta: Delta, detail: TextDetail = 'full'): string {
  const nodes = delta.nodes.map((n) => ({ id: n.id, kind: n.kind, label: n.label, ...(detail === 'full' ? clipText(n.data) : {}) }));
  const edges = detail === 'no-edges' ? [] : delta.edges.map(({ source, kind, target, label }) => ({ source, kind, target, label }));
  const note = detail === 'full' ? '' : ` (text abridged to fit — ${detail === 'no-edges' ? 'edges and node fields' : 'node fields'} are in structuredContent)`;
  return `${delta.message}${note}\n\`\`\`json\n${JSON.stringify({ nodes, edges })}\n\`\`\``;
}

/**
 * A delta as a tool result. The graph travels twice — structuredContent for the app, the text
 * block for the model and for hosts that drop structuredContent — so a dense neighbourhood
 * (deviceManagement, directoryObject: 150+ edges among 40 nodes) costs double. The app's copy
 * is never cut, since the canvas is drawn from it; the text copy gives up node fields, then
 * edges, when the pair would pass the budget.
 */
export function deltaResult(delta: Delta, structuredContent: Record<string, unknown>) {
  const structChars = JSON.stringify(structuredContent).length;
  let text = deltaText(delta, 'full');
  for (const detail of ['bare-nodes', 'no-edges'] as const) {
    if (structChars + text.length <= APP_RESULT_BUDGET_CHARS) break;
    text = deltaText(delta, detail);
  }
  return ok(text, structuredContent);
}
