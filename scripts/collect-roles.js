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
  // Maps role name -> include filename, in document order (each "## Role Name" heading is
  // immediately followed by its [!INCLUDE [slug](includes/slug.md)] directive).
  const map = new Map();
  const headingRe = /^## (.+)$/gm;
  let match;
  while ((match = headingRe.exec(markdown))) {
    const roleName = match[1].trim();
    if (roleName === 'All roles') continue;
    const rest = markdown.slice(match.index, match.index + 400);
    const includeMatch = rest.match(/\[!INCLUDE \[[^\]]+\]\(includes\/([^)]+)\)\]/);
    if (includeMatch) map.set(roleName, includeMatch[1]);
  }
  return map;
}

/**
 * The RBAC actions in a role's detail page: the first cells of its first actions table.
 *
 * The header's first cell is "Actions" on all but one page; Tenant Governance Administrator's
 * is "Actions and operations", and matching the header exactly stored that privileged role
 * with no actions at all. So the cell only has to start with "Actions", and spacing is free.
 *
 * Only cells that are one token are actions. The same table can carry operations described
 * in prose ("Create service principals (application-scoped)"), which are not RBAC actions and
 * have nothing to match against a permission.
 *
 * Only the first table is read, on purpose. Application Developer has a second, under "Owned
 * application registrations", listing what the role can do to app registrations the user
 * owns. A role's actions are stored with no scope, so adding those would say the role can
 * update and delete every application. (Virtual Visits Administrator's second table repeats
 * its first.)
 */
export function parseActionsTable(markdown) {
  const tableMatch = markdown
    .replace(/\r\n/g, '\n')
    .match(/^> *\| *Actions[^|\n]*\| *Description *\| *\n> *\|[ :-]+\|[ :-]+\| *\n([\s\S]*?)(?:\n[ \t]*\n|(?![\s\S]))/m);
  if (!tableMatch) return [];
  const actions = [];
  for (const line of tableMatch[1].split('\n')) {
    const m = line.match(/^> *\| *(\S+) *\|.*\| *$/);
    if (m) actions.push(m[1]);
  }
  return actions;
}

/**
 * Whether a detail page has a table at all. A page with a table and no parsed actions is a
 * page this parser has stopped understanding, which is different from a role that publishes
 * no actions (the Purview Workload Content roles have no table).
 */
export function hasTable(markdown) {
  return /^> *\|[ :-]+\|/m.test(markdown);
}

/**
 * Store one role. `actions` is the list read this run, or null when it could not be read
 * (the page failed to download, or has a table no actions were parsed from). Then everything
 * else is refreshed and the actions already stored are left alone: an empty list is a claim
 * that the role publishes none, and the server labels such a role "managed outside Entra".
 */
export function saveRole(db, role, actions, collectedAt) {
  db.prepare(`
    INSERT INTO roles (role_name, template_id, description, is_privileged, actions, collected_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(template_id) DO UPDATE SET
      role_name = excluded.role_name,
      description = excluded.description,
      is_privileged = excluded.is_privileged,
      ${actions === null ? '' : 'actions = excluded.actions,'}
      collected_at = excluded.collected_at
  `).run(role.role_name, role.template_id, role.description, role.is_privileged, JSON.stringify(actions ?? []), collectedAt);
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

  for (const role of summaryRows) {
    const includeFile = includeMap.get(role.role_name);
    let actions = [];
    let actionsKnown = true;
    if (includeFile) {
      try {
        const res = await fetchWithRetry(`${INCLUDE_BASE_URL}${includeFile}`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const detail = await res.text();
        actions = parseActionsTable(detail);
        if (actions.length === 0 && hasTable(detail)) {
          actionsKnown = false;
          unparsed.push(`${role.role_name} (${includeFile})`);
        }
      } catch (err) {
        console.error(`  ${role.role_name} action detail failed: ${err.message}`);
        actionsKnown = false;
        failed++;
      }
    }

    saveRole(db, role, actionsKnown ? actions : null, collectedAt);
    done++;
    if (done % 25 === 0) console.log(`  ${done}/${summaryRows.length}`);
    await sleep(RATE_LIMIT_MS);
  }

  console.log(`\nDone. Collected ${done} roles (${failed} action-detail fetches failed).`);
  db.close();

  if (unparsed.length > 0) {
    console.error(
      `\n${unparsed.length} role page(s) have a table that parseActionsTable() read no actions from. Their stored ` +
        `actions were left as they were. The page layout has probably changed:\n  ${unparsed.join('\n  ')}`,
    );
  }
  // Either way the database now holds roles whose actions are not from this run.
  if (unparsed.length > 0 || failed > 0) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
