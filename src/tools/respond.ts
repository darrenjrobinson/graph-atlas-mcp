/**
 * Response sizing, shared by every tool.
 *
 * One oversized tool result is enough to drop an MCP transport, and it has happened here
 * twice over: get_permission_context at 417KB, then — once the seed data's raw_diff column
 * filled up — get_object_history, search_changes and get_change_detail at 1.8MB each. Capping
 * one tool at a time left the next one free to do it again, so the budget lives here instead:
 *
 * - tools build their lists with fitRows(), which trims whole rows (never a string mid-JSON)
 *   until the response is under the TARGET, and says so through page();
 * - guard() wraps every registered handler and refuses anything over the CEILING, so a tool
 *   added later cannot ship an oversized result silently.
 *
 * Sizes are in characters, which is what the server can measure. JSON full of identifiers
 * runs at roughly 3-4 characters a token, so the ceiling sits under the 25k-token cap that
 * Claude Code applies to MCP tool output by default.
 */

export const RESPONSE_TARGET_CHARS = 24_000;
export const RESPONSE_CEILING_CHARS = 60_000;

// A type alias, not an interface: the SDK's result type carries an index signature, which an
// interface is not assignable to.
export type ToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

/** Compact JSON: two-space indentation alone was a quarter of every response. */
export function jsonResult(payload: unknown): ToolResult {
  return { content: [{ type: 'text' as const, text: JSON.stringify(payload) }] };
}

export function jsonError(message: string): ToolResult {
  return { content: [{ type: 'text' as const, text: JSON.stringify({ error: message }) }], isError: true };
}

/**
 * The paging envelope every list carries. next_offset is null (not absent) on the last page,
 * so "there is no more" is stated rather than inferred.
 */
export function page(total: number, offset: number, returned: number) {
  const next = offset + returned;
  return { total_count: total, returned, offset, next_offset: next < total ? next : null };
}

/**
 * The longest prefix of `rows` whose built payload serialises within `target`. `build` is
 * called with the rows that will actually be sent, so counts and next_offset derived from
 * its argument are always true of the response. At least one row is kept: a single row is
 * bounded by the projections that produce it, and an empty page would stall a caller paging
 * by next_offset.
 */
export function fitRows<T, P>(rows: T[], build: (kept: T[]) => P, target = RESPONSE_TARGET_CHARS): { payload: P; kept: number } {
  let kept = rows.length;
  let payload = build(rows);
  let size = JSON.stringify(payload).length;
  while (size > target && kept > 1) {
    // Jump by proportion, but always by at least one row so the loop terminates.
    kept = Math.max(1, Math.min(kept - 1, Math.floor((kept * target) / size)));
    payload = build(rows.slice(0, kept));
    size = JSON.stringify(payload).length;
  }
  return { payload, kept };
}

/** Evaluate `fn` at most once — for payload parts only a trimmed response needs. */
export function lazy<T>(fn: () => T): () => T {
  let done = false;
  let value: T;
  return () => {
    if (!done) {
      value = fn();
      done = true;
    }
    return value;
  };
}

/** What the transport will carry: every text block plus the serialised structuredContent. */
export function resultChars(result: ToolResult): number {
  const text = result.content.reduce((sum, block) => sum + (typeof block.text === 'string' ? block.text.length : 0), 0);
  return text + (result.structuredContent ? JSON.stringify(result.structuredContent).length : 0);
}

/**
 * Last line of defence, applied to every handler in index.ts. It should never fire — each
 * tool fits its own output — and tests/response-size.test.mjs holds the tools to that. When
 * it does fire, the caller gets a short error it can act on instead of a dead connection.
 */
export function guard(toolName: string, result: ToolResult): ToolResult {
  const chars = resultChars(result);
  if (chars <= RESPONSE_CEILING_CHARS) return result;
  console.error(`[graph-atlas-mcp] ${toolName} produced ${chars} chars (ceiling ${RESPONSE_CEILING_CHARS}) — response withheld`);
  return jsonError(
    `${toolName} produced a ${chars}-character response, over this server's ${RESPONSE_CEILING_CHARS}-character limit, so it was withheld. ` +
      'Narrow the request: lower limit, page with offset, or filter by object_name, endpoint or since.',
  );
}
