// Collects Entra built-in roles and their microsoft.directory/* actions from the Microsoft
// Learn permissions reference (PRD §6.3 fallback path — no app registration available for the
// authenticated Graph API route, so this uses the public, server-side rendered doc source
// instead of GET /roleManagement/directory/roleDefinitions).
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { openDb } from './schema.js';
import { fetchWithRetry } from './http.js';

const REFERENCE_URL = 'https://raw.githubusercontent.com/MicrosoftDocs/entra-docs/main/docs/identity/role-based-access-control/permissions-reference.md';
const INCLUDE_BASE_URL = 'https://raw.githubusercontent.com/MicrosoftDocs/entra-docs/main/docs/identity/role-based-access-control/includes/';
const DB_PATH = fileURLToPath(new URL('../graph-atlas.db', import.meta.url));
const RATE_LIMIT_MS = 300;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function parseRoleSummaryTable(markdown) {
  const tableMatch = markdown.match(/## All roles[\s\S]*?> \| Role \| Description \| Template ID \|\n> \| --- \| --- \| --- \|\n([\s\S]*?)\n\n/);
  if (!tableMatch) throw new Error('Could not find the "All roles" summary table');

  const rows = [];
  for (const line of tableMatch[1].split('\n')) {
    const m = line.match(/^> \| \[([^\]]+)\]\(#[^)]+\) \| (.+) \| ([0-9a-f-]{36}) \|$/);
    if (!m) continue;
    const [, roleName, descriptionCell, templateId] = m;
    rows.push({
      role_name: roleName.trim(),
      template_id: templateId.trim(),
      is_privileged: /privileged-label\.png/.test(descriptionCell) ? 1 : 0,
      description: descriptionCell.replace(/<br\/>\[!\[Privileged label icon\.\]\([^)]+\)\]\([^)]+\)/g, '').trim(),
    });
  }
  return rows;
}

export function findRoleIncludes(markdown) {
  // Maps role name -> include filename. Each "## Role Name" heading is followed by its
  // [!INCLUDE [slug](includes/slug.md)] directive, and the directive is looked for in that
  // heading's own section only. Searching a fixed distance past the heading would hand a role
  // whose directive is missing the next role's page, and store that role's actions under it.
  // A section with several directives does not say which is the role's, and maps to none.
  const map = new Map();
  const headings = [...markdown.matchAll(/^## (.+)$/gm)];
  headings.forEach((match, i) => {
    const roleName = match[1].trim();
    if (roleName === 'All roles') return;
    const section = markdown.slice(match.index, i + 1 < headings.length ? headings[i + 1].index : markdown.length);
    const includes = [...section.matchAll(/\[!INCLUDE \[[^\]]+\]\(includes\/([^)]+)\)\]/g)];
    if (includes.length === 1) map.set(roleName, includes[0][1]);
  });
  return map;
}

/** A line with any block-quote markers and the space round it taken off. */
const unquoted = (line) => line.replace(/^\s*(?:>\s*)*/, '').trim();

/** The cells of one table line, with or without the outer pipes; null if it has no column separator. */
function tableCells(line) {
  let text = unquoted(line);
  if (!/(?<!\\)\|/.test(text)) return null;
  if (text.startsWith('|')) text = text.slice(1);
  if (/(?<!\\)\|$/.test(text)) text = text.slice(0, -1);
  return text.split(/(?<!\\)\|/).map((cell) => cell.trim());
}

function startsTable(lines, i) {
  if (i + 1 >= lines.length) return false;
  const header = tableCells(lines[i]);
  const delimiter = tableCells(lines[i + 1]);
  return Boolean(header && delimiter && header.length === delimiter.length && delimiter.every((cell) => /^:?-+:?$/.test(cell)));
}

/**
 * The first Markdown table in a page: its header cells, its rows' cells and whether it ended
 * cleanly, or null when the page has no table. A table is a header line followed by a
 * delimiter line (`--- | ---`) with as many cells, in a block quote or not: found by shape,
 * so a table Microsoft stops wrapping in a block quote is still a table.
 *
 * It ends at a blank line or the end of the page, which is how every table on the published
 * pages ends. `clean` is false when that cannot be told from the rows carrying on:
 *
 *   - A line of several words with no pipe in it, straight after a row. Markdown reads that
 *     as one more row; it is as likely a heading or a paragraph set against the table.
 *   - Rows that resume after the blank line with no header of their own: a table cut in two.
 *
 * Either way the rows read so far may be only some of the table, and a caller that stored
 * them would be storing a partial list as the whole. (A single word with no pipe is a row
 * with an empty second cell, and is returned as one.)
 */
export function firstTable(markdown) {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!startsTable(lines, i)) continue;
    const rows = [];
    let clean = true;
    let j = i + 2;
    for (; j < lines.length && unquoted(lines[j]) !== ''; j++) {
      const cells = tableCells(lines[j]);
      if (cells) rows.push(cells);
      else if (/\s/.test(unquoted(lines[j]))) clean = false;
      else rows.push([unquoted(lines[j])]);
    }
    while (j < lines.length && unquoted(lines[j]) === '') j++;
    if (j < lines.length && tableCells(lines[j]) && !startsTable(lines, j)) clean = false;
    return { header: tableCells(lines[i]), rows, clean };
  }
  return null;
}

// microsoft.directory/users/create, microsoft.azure.serviceHealth/allEntities/allTasks
const ACTION_SHAPE = /^[A-Za-z][\w.-]*\/\S+$/;

// Every role page is hand-written text, then this marker, then what Microsoft generates from
// the role definition: the actions table, or nothing for a role that publishes no actions.
const GENERATED_MARKER = '<!-- autogenerated content starts here -->';

/**
 * The RBAC actions in a role's detail page.
 *
 *   - [] when the generated part of the page is empty: the role publishes no actions (the
 *     Purview Workload Content roles, whose permissions are managed in Microsoft Purview).
 *   - null when the page could not be read: it has no generated part, that part holds
 *     something other than an actions table, or the table does not end cleanly (see
 *     firstTable). That is not "no actions", and the caller must not store it as such.
 *
 * What is read is the first table after the marker, and only if it is the actions table:
 * its first header cell starts with "Actions". ("Actions" on all but one page; Tenant
 * Governance Administrator's is "Actions and operations", and matching the header exactly
 * stored that privileged role with no actions at all.)
 *
 * Tables before the marker are hand-written summaries ("In | Can do" on Security Reader)
 * and are not looked at. Tables after the first are not looked at either, whatever their
 * header: Application Developer has one under "Owned application registrations", listing
 * what the role can do to app registrations the user owns. Actions are stored with no scope,
 * so reading those in, as would happen if the first table's header changed and the search
 * moved on to the next, would say the role can update and delete every application.
 *
 * Within the table, a cell of several words is an operation described in prose ("Create
 * service principals (application-scoped)"): not an RBAC action, nothing to match against a
 * permission, and left out. A one-word cell that is not shaped like an action is a layout
 * this does not know, and the whole table is refused.
 */
export function parseActionsTable(markdown) {
  const at = markdown.indexOf(GENERATED_MARKER);
  if (at < 0) return null;
  const generated = markdown.slice(at + GENERATED_MARKER.length);
  if (generated.trim() === '') return [];

  const table = firstTable(generated);
  if (!table || !table.clean || !/^actions\b/i.test(table.header[0])) return null;

  const actions = [];
  for (const [cell] of table.rows) {
    if (/\s/.test(cell)) continue;
    if (!ACTION_SHAPE.test(cell)) return null;
    actions.push(cell);
  }
  return actions.length > 0 ? actions : null;
}

/**
 * One role's actions for this run: `actions` as parseActionsTable gives them, or null with
 * the `problem` that kept them from being read. null is where a role starts, and only a page
 * that was fetched and understood changes it:
 *
 *   - 'unlinked': the reference links no detail page for the role. Nothing was read about
 *     its actions, which is not the same as reading that it has none.
 *   - 'failed': the page could not be fetched (`error` says why).
 *   - 'unparsed': the page is not laid out as parseActionsTable expects.
 */
export async function readRoleActions(includeFile, fetchPage) {
  if (!includeFile) return { actions: null, problem: 'unlinked' };
  try {
    const actions = parseActionsTable(await fetchPage(includeFile));
    return actions === null ? { actions, problem: 'unparsed' } : { actions };
  } catch (err) {
    return { actions: null, problem: 'failed', error: err.message };
  }
}

/**
 * Store one role, and say whether a row was written. `actions` is the list read this run, or
 * null when it could not be read (see readRoleActions).
 *
 * With null, nothing is claimed about the role's actions. A role already stored keeps its
 * actions and their `collected_at`, and takes the name, description and privileged flag just
 * read from the summary table. A role not yet stored is not added: there is no list to give
 * it, and an empty one is a claim that it publishes none, which the server would repeat as
 * "no published actions — managed outside Entra" and the role map would build on. It is
 * added by the first run that can read its page.
 */
export function saveRole(db, role, actions, collectedAt) {
  if (actions === null) {
    const { changes } = db
      .prepare('UPDATE roles SET role_name = ?, description = ?, is_privileged = ? WHERE template_id = ?')
      .run(role.role_name, role.description, role.is_privileged, role.template_id);
    return Number(changes) > 0;
  }
  db.prepare(`
    INSERT INTO roles (role_name, template_id, description, is_privileged, actions, collected_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(template_id) DO UPDATE SET
      role_name = excluded.role_name,
      description = excluded.description,
      is_privileged = excluded.is_privileged,
      actions = excluded.actions,
      collected_at = excluded.collected_at
  `).run(role.role_name, role.template_id, role.description, role.is_privileged, JSON.stringify(actions), collectedAt);
  return true;
}

async function main() {
  console.log('Fetching Entra built-in roles reference...');
  const referenceRes = await fetchWithRetry(REFERENCE_URL);
  if (!referenceRes.ok) throw new Error(`Reference fetch failed: HTTP ${referenceRes.status}`);
  const referenceMd = await referenceRes.text();

  const summaryRows = parseRoleSummaryTable(referenceMd);
  const includeMap = findRoleIncludes(referenceMd);
  console.log(`Found ${summaryRows.length} roles, ${includeMap.size} with linked action detail pages.`);

  const db = openDb(DatabaseSync, DB_PATH);
  const collectedAt = new Date().toISOString();
  let done = 0;
  let failed = 0;
  const unparsed = [];
  const unlinked = [];
  const notAdded = [];

  const fetchPage = async (includeFile) => {
    const res = await fetchWithRetry(`${INCLUDE_BASE_URL}${includeFile}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.text();
  };

  for (const role of summaryRows) {
    const includeFile = includeMap.get(role.role_name);
    const { actions, problem, error } = await readRoleActions(includeFile, fetchPage);
    if (problem === 'unlinked') unlinked.push(role.role_name);
    if (problem === 'unparsed') unparsed.push(`${role.role_name} (${includeFile})`);
    if (problem === 'failed') {
      console.error(`  ${role.role_name} action detail failed: ${error}`);
      failed++;
    }

    // null actions: not read this run. A stored role keeps the ones it has; a new one waits.
    if (saveRole(db, role, actions, collectedAt)) done++;
    else notAdded.push(role.role_name);
    const seen = done + notAdded.length;
    if (seen % 25 === 0) console.log(`  ${seen}/${summaryRows.length}`);
    await sleep(RATE_LIMIT_MS);
  }

  console.log(`\nDone. Stored ${done} of ${summaryRows.length} roles (${failed} action-detail fetches failed).`);
  db.close();

  if (unparsed.length > 0) {
    console.error(
      `\n${unparsed.length} role page(s) are not laid out as parseActionsTable() expects, so their actions were not read ` +
        `and the stored ones were left as they were:\n  ${unparsed.join('\n  ')}`,
    );
  }
  if (unlinked.length > 0) {
    console.error(
      `\n${unlinked.length} role(s) in the summary table have no detail page of their own linked under a heading of ` +
        `the same name, so their actions were not read and the stored ones were left as they were:\n  ${unlinked.join('\n  ')}`,
    );
  }
  if (notAdded.length > 0) {
    console.error(
      `\n${notAdded.length} role(s) the database does not have yet were not added. Their actions could not be read, ` +
        `and a role stored with no actions reads as one that publishes none:\n  ${notAdded.join('\n  ')}`,
    );
  }
  // In each case the database now holds roles whose actions are not from this run, or lacks
  // a role outright.
  if (unparsed.length > 0 || unlinked.length > 0 || failed > 0) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
