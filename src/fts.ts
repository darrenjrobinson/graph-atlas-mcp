import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

/**
 * The keyword half of search_changes: a full-text index over the changes table, ranked by BM25.
 *
 * The index is an FTS5 table in a separate in-memory database, built from the change rows when
 * the server starts. It is deliberately not a table in graph-atlas.db: the server opens that
 * file read-only, and the released database — and everything that guards its release — stays
 * exactly as it was. Building takes about 150ms for 4,000 changes.
 *
 * Plain FTS5 would index `accessPackageAssignment` as one token, which no query for "access
 * package" matches, so three things are layered on top of it:
 *
 * - camelCase names are indexed whole and again as their words (expandIdentifiers), after a
 *   lowercased name gets its capitals back from the row's description (recoverCase);
 * - the Porter stemmer folds plurals and tenses, so "policies" finds `policy`;
 * - a query word is searched as itself and as a prefix (buildMatchQuery), so "auth" finds
 *   `authentication` and "accesspackage" finds the changelog rows, whose object names are
 *   stored lowercased with no word boundaries to split on — unless the stemmer shortens the
 *   word, when the prefix would be its stem and not what was typed (stemsToItself).
 *
 * FTS5 is compiled into the SQLite that Node 24 bundles. Where it is not, ftsSearch returns
 * null and keywordSearch (search.ts) uses its LIKE scan.
 */

export const STOPWORDS = new Set(['the', 'a', 'an', 'to', 'for', 'of', 'in', 'on', 'and', 'or', 'has', 'have', 'been', 'is', 'are']);

// A query is OR'd terms, so its cost and its noise both grow with every word.
const MAX_QUERY_WORDS = 32;
// "id*" or "ip*" would match half the schema; a prefix needs three characters to mean something.
const MIN_PREFIX_CHARS = 3;

/**
 * bm25() weights, in column order. A term in an object's name says more about a change than
 * the same term in its description, which for collected rows repeats the name anyway.
 */
const TOKENIZER = `tokenize = 'porter unicode61'`;
const COLUMNS = ['object_name', 'property_name', 'description', 'vals', 'meta'] as const;
const WEIGHTS = [10, 5, 2, 1, 0.5];
const BM25 = `bm25(change_fts, ${WEIGHTS.join(', ')})`;
// A score is read by a model, in every row of a response: 12.1074, not 12.107412709141796.
const SCORE_DIGITS = 6;

/**
 * The words of a camelCase identifier: `accessPackageAssignment` → access, Package, Assignment;
 * `cloudPCUserSetting` → cloud, PC, User, Setting; `fido2AuthenticationMethod` → fido2,
 * Authentication, Method. A lone letter is never a word — it joins its neighbour, so `eTag`,
 * `oAuth2PermissionGrant` and `b2BRegistration` keep `eTag`, `oAuth2` and `b2B` — and that also
 * keeps a mixed-case abbreviation in a query ("SoD") from being read as an identifier.
 */
export function splitIdentifier(word: string): string[] {
  const pieces = word
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(' ');
  const parts: string[] = [];
  let carry = '';
  for (const piece of pieces) {
    if (piece.length === 1 && parts.length > 0) parts[parts.length - 1] += piece;
    else if (piece.length === 1) carry += piece;
    else {
      parts.push(carry + piece);
      carry = '';
    }
  }
  if (carry) parts.push(carry);
  return parts;
}

/**
 * Text as it is indexed: every camelCase name followed by its words, in place, so the name
 * still matches whole and "access package" matches as a phrase right beside it.
 */
export function expandIdentifiers(text: string | null | undefined): string {
  if (!text) return '';
  return text.replace(/[A-Za-z0-9]+/g, (word) => {
    const parts = splitIdentifier(word);
    return parts.length > 1 ? `${word} ${parts.join(' ')}` : word;
  });
}

/**
 * An object name with its capitals back, where the row's own description has them. Changelog
 * rows store the name lowercased (`accesspackagesubject`), which leaves nothing to split, but
 * their prose nearly always spells it out ("Added the Get and Update methods to the
 * accessPackageSubject resource type"). Without this those rows match "access package" only
 * in their description, and rank below a collected row that merely has both words.
 */
export function recoverCase(name: string | null | undefined, description: string | null | undefined): string {
  if (!name) return '';
  if (!description || name !== name.toLowerCase()) return name;
  for (const word of description.match(/[A-Za-z0-9]+/g) ?? []) {
    if (word.length === name.length && word !== name && word.toLowerCase() === name) return word;
  }
  return name;
}

/** Words that are never searched for on their own: stopwords and single characters. */
const isIgnored = (lower: string) => lower.length < 2 || STOPWORDS.has(lower);

/** A word's stem, as the index's tokenizer computes it. */
export type Stemmer = (lower: string) => string;

/**
 * Whether the stemmer leaves a word whole, so that its prefix is the prefix that was typed.
 *
 * FTS5 stems a prefix term before matching it, and the Porter stemmer cuts hard: "added" is
 * `ad`, "used" is `us`, "settings" is `set`, "identity" is `ident`. As prefixes those match
 * `admin`, `user`, `setup` and `identifier` — words nobody searched for. A word the stemmer
 * shortens was a whole word to begin with, not the start of one, and the exact term already
 * finds its other forms, so it gets no prefix term. A dropped final e is not shortening
 * (`package` → `packag`, which still completes to `packagemanifest`). A final y turned to i
 * is not either (`policy` → `polici`), but that stem is no longer how the word starts: as a
 * prefix it finds only `policies`, which the exact term has already, so it is left out too.
 */
function stemsToItself(lower: string, stem: string): boolean {
  return stem === lower || `${stem}e` === lower;
}

/**
 * The FTS5 MATCH expression for a query, or '' when the query has nothing to search for.
 *
 * Terms are OR'd and bm25() scores each one separately, so a row earns more for every term it
 * has, most for the rare ones, and the extra terms here work as boosts:
 *
 * - a plain word is searched exactly and, if the stemmer leaves it whole (stemsToItself),
 *   as a prefix — an exact hit scores on both;
 * - two plain words in a row are also searched as a phrase, which is what puts
 *   `accessPackage` above `packageAccessEntity` for "access package". A phrase is a term
 *   like any other — a row that has it is a match — so it needs one searchable word in it:
 *   "separation of" is a phrase, "of the" is not, or every query that happened to contain
 *   it would return the prose that does;
 * - a camelCase word is one name, not several words: it is searched whole, as a prefix, and
 *   as the phrase of its words (which finds it inside a longer name). Its words are not
 *   searched one by one — "auditLogRecordType" is not a search for everything with a "type".
 *   Its prefix is always searched: a name's stem is long enough to match only that name.
 *
 * `stem` is the index's stemmer (stemmerFor). Without one, every word is taken to be whole.
 */
export function buildMatchQuery(query: string, stem: Stemmer = (lower) => lower): string {
  const words = query.split(/[^A-Za-z0-9]+/).filter(Boolean).slice(0, MAX_QUERY_WORDS);
  const terms = new Set<string>();
  const phrases = new Set<string>();
  let previousPlain: string | null = null;

  for (const word of words) {
    const lower = word.toLowerCase();
    const parts = splitIdentifier(word);
    if (parts.length > 1) {
      terms.add(`"${lower}"`);
      terms.add(`"${lower}" *`);
      terms.add(`"${parts.join(' ').toLowerCase()}"`);
      previousPlain = null;
      continue;
    }
    const ignored = isIgnored(lower);
    if (previousPlain !== null && !(ignored && isIgnored(previousPlain))) phrases.add(`"${previousPlain} ${lower}"`);
    previousPlain = lower;
    if (ignored) continue;
    terms.add(`"${lower}"`);
    if (lower.length >= MIN_PREFIX_CHARS && stemsToItself(lower, stem(lower))) terms.add(`"${lower}" *`);
  }

  // A phrase needs a word to hang on: with no searchable word at all, the query is empty.
  if (terms.size === 0) return '';
  return [...terms, ...phrases].join(' OR ');
}

function log(message: string): void {
  // stdout belongs to the MCP stdio transport.
  console.error(`[graph-atlas-mcp] ${message}`);
}

interface IndexState {
  /** What the changes table looked like when the index was built — see signature(). */
  signature: string;
  /** null: this database's index could not be built, and is not tried again. */
  index: DatabaseSync | null;
  stem: Stemmer;
  rows: number;
  buildMs: number;
}

const states = new WeakMap<DatabaseSync, IndexState>();

/**
 * Changes when the changes table may have. The server's own connection is read-only, but the
 * file is not frozen: a local database is in WAL mode so the collectors can write to it while
 * a server has it open, and the server then reads the new rows on its next query. data_version
 * moves on any commit from another connection; total_changes() counts the rows this connection
 * has itself written, which is how the tests use it.
 *
 * This runs before every search, so neither reads the table: counting its rows did, a scan as
 * long as the whole history to learn that nothing had changed. Both are counters SQLite keeps
 * anyway. They move for a write to any table, not just changes — a rebuild that was not needed
 * costs a fraction of a second, and only while something is writing.
 */
function signature(db: DatabaseSync): string {
  const { writes } = db.prepare('SELECT total_changes() AS writes').get() as { writes: number };
  const { data_version: version } = db.prepare('PRAGMA data_version').get() as { data_version: number };
  return `${writes}:${version}`;
}

// Stems are asked for once per distinct query word; this only stops the memo growing for ever.
const STEM_MEMO_MAX = 5_000;

/**
 * The stemmer the index uses, asked through SQLite so it can never disagree with it: a word
 * is indexed into a one-row table with the same tokenizer and its term read back from the
 * table's vocabulary. Anything unexpected leaves the word as it is, which costs nothing but
 * the prefix rule for that word.
 */
function stemmerFor(index: DatabaseSync): Stemmer {
  index.exec(`CREATE VIRTUAL TABLE stem_probe USING fts5(word, ${TOKENIZER})`);
  index.exec(`CREATE VIRTUAL TABLE stem_vocab USING fts5vocab(stem_probe, 'row')`);
  const clear = index.prepare('DELETE FROM stem_probe');
  const put = index.prepare('INSERT INTO stem_probe (word) VALUES (?)');
  const read = index.prepare('SELECT term FROM stem_vocab');
  const known = new Map<string, string>();

  return (lower) => {
    let stem = known.get(lower);
    if (stem === undefined) {
      clear.run();
      put.run(lower);
      const terms = read.all() as Array<{ term: string }>;
      stem = terms.length === 1 ? terms[0].term : lower;
      if (known.size >= STEM_MEMO_MAX) known.clear();
      known.set(lower, stem);
    }
    return stem;
  };
}

function build(db: DatabaseSync): { index: DatabaseSync; rows: number; stem: Stemmer } {
  const index = new DatabaseSync(':memory:');
  try {
    // endpoint and detected_at are carried so the filter and the tie-break run before the LIMIT.
    index.exec(`CREATE VIRTUAL TABLE change_fts USING fts5(${COLUMNS.join(', ')}, endpoint UNINDEXED, detected_at UNINDEXED, ${TOKENIZER})`);
    const insert = index.prepare(`INSERT INTO change_fts (rowid, ${COLUMNS.join(', ')}, endpoint, detected_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    const rows = db
      .prepare('SELECT id, endpoint, detected_at, object_type, object_name, property_name, change_kind, old_value, new_value, description FROM changes')
      .all() as Array<Record<string, string | number | null>>;

    index.exec('BEGIN');
    for (const row of rows) {
      insert.run(
        row.id,
        expandIdentifiers(recoverCase(row.object_name as string | null, row.description as string | null)),
        expandIdentifiers(row.property_name as string | null),
        expandIdentifiers(row.description as string | null),
        expandIdentifiers(`${row.old_value ?? ''} ${row.new_value ?? ''}`),
        // Left whole: "EnumType" should find enum changes, but every row has a "type".
        `${row.object_type ?? ''} ${row.change_kind ?? ''}`,
        row.endpoint,
        row.detected_at,
      );
    }
    index.exec('COMMIT');
    return { index, rows: rows.length, stem: stemmerFor(index) };
  } catch (err) {
    index.close();
    throw err;
  }
}

function stateFor(db: DatabaseSync): IndexState {
  const current = states.get(db);
  if (current && current.index === null) return current;

  const sig = signature(db);
  if (current && current.signature === sig) return current;

  current?.index?.close();
  const started = performance.now();
  let next: IndexState;
  try {
    const built = build(db);
    next = { signature: sig, index: built.index, stem: built.stem, rows: built.rows, buildMs: performance.now() - started };
  } catch (err) {
    log(`full-text index unavailable (${(err as Error).message}) — keyword search uses LIKE matching instead of BM25`);
    next = { signature: sig, index: null, stem: (lower) => lower, rows: 0, buildMs: 0 };
  }
  states.set(db, next);
  return next;
}

/**
 * Builds the index now, so the first search does not pay for it, and says which keyword engine
 * this process ended up with. Never throws: without an index, search falls back to LIKE.
 */
export function warmKeywordIndex(db: DatabaseSync): { engine: 'fts5' | 'like'; rows: number; buildMs: number } {
  try {
    const state = stateFor(db);
    return { engine: state.index ? 'fts5' : 'like', rows: state.rows, buildMs: state.buildMs };
  } catch (err) {
    log(`full-text index unavailable (${(err as Error).message}) — keyword search uses LIKE matching instead of BM25`);
    return { engine: 'like', rows: 0, buildMs: 0 };
  }
}

export interface FtsHit {
  id: number;
  /**
   * BM25, turned positive: higher is a better match. Rounded to SCORE_DIGITS significant
   * digits, never to decimal places: a word that is in nearly every row ("added") scores
   * around 0.000003, which a fixed number of decimals turns into 0 for every row.
   */
  score: number;
}

/**
 * The best matches for a query, best first, as change ids. Returns null when there is no index
 * to ask — FTS5 is missing from this SQLite build, or the query failed — which is the caller's
 * signal to fall back, and [] when the index has no match.
 */
export function ftsSearch(db: DatabaseSync, query: string, opts: { endpoint?: string; limit: number }): FtsHit[] | null {
  try {
    const { index, stem } = stateFor(db);
    if (!index) return null;
    const match = buildMatchQuery(query, stem);
    if (!match) return [];

    const params: SQLInputValue[] = [match];
    let sql = `SELECT rowid AS id, ${BM25} AS bm FROM change_fts WHERE change_fts MATCH ?`;
    if (opts.endpoint) {
      sql += ' AND endpoint = ?';
      params.push(opts.endpoint);
    }
    // bm25() is negative, best first. Many changes to one object score identically; newest
    // first, then id, keeps their order fixed, which paging by offset depends on.
    sql += ' ORDER BY bm, detected_at DESC, rowid DESC LIMIT ?';
    params.push(opts.limit);

    const hits = index.prepare(sql).all(...params) as Array<{ id: number; bm: number }>;
    return hits.map((hit) => ({ id: hit.id, score: Number((-hit.bm).toPrecision(SCORE_DIGITS)) }));
  } catch (err) {
    log(`full-text search failed (${(err as Error).message}) — falling back to LIKE matching`);
    return null;
  }
}
