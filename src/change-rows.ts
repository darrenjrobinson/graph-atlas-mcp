import type { DatabaseSync, SQLInputValue } from 'node:sqlite';

/**
 * The shape change records take in tool responses.
 *
 * `changes.raw_diff` holds two complete copies of a type's CSDL ({current, previous}) for the
 * seed rows — 3KB on average, 50KB for a large enum — while the difference between the two
 * copies averages a few hundred characters. Returning it from list tools (they used to
 * SELECT *) is what produced 1.8MB responses. So lists carry summary rows, which never
 * include it, and get_change_detail is the one place a diff is served: as an actual diff by
 * default (elementDiff), or as the stored text in windows (rawWindow).
 */

/**
 * Every column a list row needs, and raw_diff's length in place of raw_diff — so a row still
 * says a diff exists and how big it is. detected_at is selected for ordering only; toSummary
 * drops it (snapshot_date is the date callers filter and reason by).
 */
export const CHANGE_SUMMARY_COLUMNS =
  'id, snapshot_date, detected_at, endpoint, object_type, object_name, property_name, change_kind, change_target, ' +
  'old_value, new_value, old_type, new_type, description, source, length(raw_diff) AS raw_diff_chars';

const SUMMARY_KEYS = [
  'id',
  'snapshot_date',
  'endpoint',
  'object_type',
  'object_name',
  'property_name',
  'change_kind',
  'change_target',
  'old_value',
  'new_value',
  'old_type',
  'new_type',
  'description',
  'source',
  'raw_diff_chars',
  'score',
] as const;

// Longest today: old/new values 826 chars, descriptions 4,399 (backfilled changelog prose).
const VALUE_CLIP_CHARS = 300;
const DESCRIPTION_CLIP_CHARS = 600;
const CLIPPED: Record<string, number> = { old_value: VALUE_CLIP_CHARS, new_value: VALUE_CLIP_CHARS, description: DESCRIPTION_CLIP_CHARS };
// "Whole" still has an end: ten times anything stored today, and short enough that the one
// record get_change_detail is about cannot by itself pass the response ceiling.
const FULL_CLIP_CHARS = 8_000;

export type ChangeSummary = Record<string, unknown>;

/**
 * One change as a list row: null fields dropped (most rows leave half their columns null),
 * long text clipped with a `<field>_truncated` flag. `full` is for the one record
 * get_change_detail is about: its text is kept whole, up to FULL_CLIP_CHARS.
 */
export function toSummary(row: Record<string, unknown>, opts: { full?: boolean } = {}): ChangeSummary {
  const out: ChangeSummary = {};
  for (const key of SUMMARY_KEYS) {
    const value = row[key];
    if (value === null || value === undefined) continue;
    if (key === 'raw_diff_chars' && value === 0) continue;
    const clip = CLIPPED[key] === undefined ? undefined : opts.full ? FULL_CLIP_CHARS : CLIPPED[key];
    if (clip !== undefined && typeof value === 'string' && value.length > clip) {
      out[key] = `${value.slice(0, clip)}…`;
      out[`${key}_truncated`] = true;
    } else {
      out[key] = value;
    }
  }
  return out;
}

/**
 * The shape of a whole result set — counts by change kind, the date range, and optionally the
 * busiest objects — for responses that return only part of it. A page of 50 from 450 says
 * little about the other 400; this does, for the price of three indexed GROUP BYs.
 */
export function changeOverview(db: DatabaseSync, where: string, params: SQLInputValue[], opts: { topObjects?: boolean } = {}) {
  const kinds = db.prepare(`SELECT change_kind AS kind, COUNT(*) AS c FROM changes WHERE ${where} GROUP BY change_kind ORDER BY c DESC`).all(...params) as Array<{
    kind: string;
    c: number;
  }>;
  const range = db.prepare(`SELECT MIN(snapshot_date) AS first, MAX(snapshot_date) AS last FROM changes WHERE ${where}`).get(...params) as {
    first: string | null;
    last: string | null;
  };
  const overview: Record<string, unknown> = {
    first_date: range.first,
    last_date: range.last,
    by_change_kind: Object.fromEntries(kinds.map((k) => [k.kind, k.c])),
  };
  if (opts.topObjects) {
    overview.top_objects = db
      .prepare(
        `SELECT MIN(object_name) AS object_name, COUNT(*) AS changes FROM changes
         WHERE ${where} AND object_name IS NOT NULL GROUP BY lower(object_name) ORDER BY changes DESC, object_name LIMIT 15`,
      )
      .all(...params);
  }
  return overview;
}

// ---------- raw_diff ----------

// A tag, with quoted attribute values allowed to contain ">" (legal in XML, if rare).
const TAG = /<(\/?)([A-Za-z_][\w:.-]*)((?:"[^"]*"|'[^']*'|[^>"'/]|\/(?!>))*)(\/?)>/g;

/** The root start tag of an XML fragment and its direct child elements, each as source text. */
export function childElements(xml: string): { root: string; children: string[] } {
  TAG.lastIndex = 0;
  const rootMatch = TAG.exec(xml);
  if (!rootMatch || rootMatch[1] === '/') return { root: '', children: [] };
  const root = rootMatch[0];
  const children: string[] = [];
  if (rootMatch[4] === '/') return { root, children };

  let depth = 0;
  let start = -1;
  for (let m = TAG.exec(xml); m; m = TAG.exec(xml)) {
    const closing = m[1] === '/';
    const selfClosing = m[4] === '/';
    if (closing) {
      if (depth === 0) break; // the root's own end tag
      depth--;
      if (depth === 0) children.push(xml.slice(start, TAG.lastIndex));
    } else if (selfClosing) {
      if (depth === 0) children.push(m[0]);
    } else {
      if (depth === 0) start = m.index;
      depth++;
    }
  }
  return { root, children };
}

export interface ElementDiff {
  /** Present only when the root element's own attributes changed. */
  root_previous?: string;
  root_current?: string;
  added: string[];
  removed: string[];
  added_count: number;
  removed_count: number;
  unchanged_count: number;
  /** True when added/removed were cut to fit; the counts are always the full numbers. */
  truncated?: boolean;
}

// The largest element-level diff in today's data is 1,888 chars; this is headroom, not a
// working limit. Past it, raw_diff="full" pages the stored text.
const DIFF_BUDGET_CHARS = 12_000;
// One element larger than the budget allows (a Property carrying a long Annotation, say) is
// shown as this much of its start — enough to see which element it is.
const ELEMENT_CLIP_CHARS = 4_000;
const ROOT_TAG_CLIP_CHARS = 2_000;

const clipTo = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

/**
 * What changed between two versions of a type's CSDL, at the granularity the CSDL itself
 * uses: its direct child elements (Property, NavigationProperty, Member, Key, ...). A
 * changed child shows up as one removed and one added. Element order is not compared —
 * CSDL attaches no meaning to it.
 */
export function elementDiff(previous: string, current: string): ElementDiff {
  const p = childElements(previous);
  const c = childElements(current);
  const before = new Set(p.children);
  const after = new Set(c.children);
  const added = c.children.filter((el) => !before.has(el));
  const removed = p.children.filter((el) => !after.has(el));

  const diff: ElementDiff = {
    ...(p.root !== c.root ? { root_previous: clipTo(p.root, ROOT_TAG_CLIP_CHARS), root_current: clipTo(c.root, ROOT_TAG_CLIP_CHARS) } : {}),
    added: [],
    removed: [],
    added_count: added.length,
    removed_count: removed.length,
    unchanged_count: c.children.length - added.length,
  };

  // Interleave so a cut diff still shows both sides rather than all of one. The budget
  // applies from the first element: there is no free one, however large.
  let remaining = DIFF_BUDGET_CHARS;
  for (let i = 0; i < Math.max(added.length, removed.length); i++) {
    for (const [list, source] of [
      [diff.added, added],
      [diff.removed, removed],
    ] as const) {
      const el = source[i];
      if (el === undefined) continue;
      if (el.length <= remaining) {
        list.push(el);
        remaining -= el.length;
        continue;
      }
      diff.truncated = true;
      // Too large to show whole. A side with nothing on it yet gets the element's start,
      // so the diff never reads as "nothing added" when something was.
      const room = Math.min(remaining, ELEMENT_CLIP_CHARS);
      if (list.length === 0 && room > 0) {
        list.push(`${el.slice(0, room)}…`);
        remaining -= room;
      }
    }
  }
  return diff;
}

export const RAW_WINDOW_CHARS = 20_000;

/** One window of a stored text. Windows concatenated in next_offset order are the original. */
export function rawWindow(text: string, offset: number, size = RAW_WINDOW_CHARS) {
  const start = Math.min(Math.max(0, offset), text.length);
  const chunk = text.slice(start, start + size);
  const next = start + chunk.length;
  return { text: chunk, total_chars: text.length, offset: start, next_offset: next < text.length ? next : null };
}

/**
 * A change's raw_diff as a diff. Both versions present: the element-level difference. Only
 * one (a type that was added or removed whole): the first window of that version, since the
 * whole definition is the change. Anything that isn't the expected {current, previous} JSON
 * is served as a window of the stored text.
 */
export function describeRawDiff(rawDiff: string): Record<string, unknown> {
  let parsed: { current?: unknown; previous?: unknown } | null = null;
  try {
    parsed = JSON.parse(rawDiff);
  } catch {
    parsed = null;
  }
  const current = typeof parsed?.current === 'string' ? parsed.current : null;
  const previous = typeof parsed?.previous === 'string' ? parsed.previous : null;

  if (current !== null && previous !== null) {
    const diff = elementDiff(previous, current);
    return { kind: 'element_diff', ...diff, ...(diff.truncated ? { note: 'Diff cut to fit; added_count and removed_count are complete. raw_diff="full" returns the stored text.' } : {}) };
  }
  const only = current ?? previous;
  if (only !== null) {
    const window = rawWindow(only, 0, DIFF_BUDGET_CHARS);
    return {
      kind: current !== null ? 'added_whole' : 'removed_whole',
      xml: window.text,
      xml_total_chars: window.total_chars,
      ...(window.next_offset !== null ? { truncated: true } : {}),
    };
  }
  const window = rawWindow(rawDiff, 0, DIFF_BUDGET_CHARS);
  return { kind: 'unparsed', text: window.text, total_chars: window.total_chars, ...(window.next_offset !== null ? { truncated: true } : {}) };
}
