# Changelog

Notable changes to the graph-atlas-mcp **server** (the npm package). Daily data-only
releases — the calendar-tagged GitHub releases carrying a refreshed snapshot database —
are not listed here; each one's release notes summarise that day's detected schema changes.

Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[semver](https://semver.org/). `npm version` stamps the `[Unreleased]` section with the new
version (scripts/stamp-changelog.js), and the publish workflow turns that section into the
GitHub release notes (scripts/extract-changelog.js).

## [Unreleased]

## [1.2.0] - 2026-12-23

### Changed

- `search_changes` keyword search ranks by BM25 over a full-text index, where it used to
  scan with `LIKE` and count matching terms. A rare word now outweighs a common one, so
  "groups API nesting" leads with the one change that mentions nesting, not with whichever
  row says "group" most often. Hybrid mode fuses this ranking with the semantic one, so its
  order changes too. `score` in keyword mode is the BM25 score (higher is better), no longer
  a term count.
- Keyword search reads camelCase names as their words: "access package" finds
  `accessPackage` and every name containing it, ranked above `packageAccessEntity`, which
  merely has both words. A camelCase query word is searched as one name: `auditLogRecordType`
  returns that enum's 102 changes, not every change with a "type" in it.
- Plurals and tenses are folded ("policies" finds `policy`) and a word also finds the words
  it starts ("auth" finds `authentication`). A whole word is not stretched that way: "used"
  does not find `user`, nor "settings" `setup`. A fragment from the middle of a word is still
  found, by the old substring scan, when the index has no match for it.
- Lockfile: `@modelcontextprotocol/ext-apps` 2.1.0 (from 2.0.4). The published range is
  unchanged. This is the version the visualiser is bundled with, which grows by 4.6KB; the
  tools, the UI resource and their results are the same as under 2.0.4.

### Added

- The full-text index is built in memory when the server starts (about 0.15s for 4,000
  changes) and rebuilt if the database changes underneath it. Nothing is written to the
  database, and the data releases are unchanged. Where the bundled SQLite has no FTS5,
  keyword search stays on the `LIKE` scan and a line on stderr says so.

## [1.1.0] - 2026-12-16

### Changed

- Every tool response is now sized to fit one tool result: lists aim for 24,000 characters
  and nothing over 60,000 is sent. Before this, `get_object_history`, `search_changes` and
  `get_change_detail` could each return 1.8MB for a single large enum, because every change
  row carried two full copies of the type's CSDL. The limit is enforced in one place for all
  tools, so a tool added later is held to it too.
- `get_recent_changes`, `get_object_history` and `search_changes` return summary rows: every
  field of a change except the CSDL diff, with `raw_diff_chars` in its place and null fields
  left out. Long values are clipped and flagged. `count` is replaced by `total_count`,
  `returned`, `offset` and `next_offset`.
- `get_change_detail` returns the CSDL as a diff, the child elements added and removed
  between the two versions, where it used to return both versions whole. `raw_diff: "full"`
  returns the stored text, in 20,000-character windows.
- `get_object_history` returns 50 changes by default (up to 200), where it used to return
  all of them. `get_change_detail` returns 25 related changes a page.
- `get_permission_context` reports `total_count`, `returned`, `offset` and `next_offset` in
  place of `total_matching_count` and `permissions_shown`.
- `schema_change_report` edges no longer carry an `id` (it repeated the other four fields),
  and a `limit` too large to fit is reduced, with `truncated` and `limit_applied` saying so.
- `search_changes` ranks its best 500 matches for a query and serves every page from that one
  ranking, where each call used to rank only as many as it returned. Results past the first
  page are now reachable; hybrid order can differ slightly from 1.0.0, because rows are
  scored on their rank in both lists further down.
- Visualiser: a neighbourhood too dense to send is opened with fewer neighbours (the
  most-changed), and its message says how many of how many are shown. Nothing in today's
  schema is that dense.
- Responses are compact JSON, no longer indented.

### Added

- Paging on every list: `offset` on `get_recent_changes`, `get_object_history`,
  `search_changes` and `get_permission_context`, and `related_offset` on
  `get_change_detail`. Pass a response's `next_offset` back to get the next page.
- `get_change_detail`: `permission_context_total_count`, how many permissions touch the
  object in all. `permission_context` has always been the narrowest ten.
- `get_object_history`: `limit` and `order` (`asc` or `desc`).
- An `overview` on `get_recent_changes` and `get_object_history` whenever a page is only
  part of the result: counts by change kind, the date range and the busiest objects, for
  the whole result.
- `get_permission_context`: `endpoints_limit`, `endpoints_offset` and `endpoint_filter` to
  page and narrow a permission's endpoints, and `graph_endpoints_by_method` on every
  permission. An object's list says how to page one of its permissions
  (`graph_endpoints_paging`): add `permission_name` and keep `object_name`, because the
  offsets count only the endpoints that mention the object.
- `npm run measure` prints each tool's response size for the largest cases in a database.

### Fixed

- `get_permission_context` returned at most 10 endpoints for a permission however it was
  asked, although the README said that naming the permission returned all of them. Naming
  a permission now returns 100, and the rest can be paged.
- Visualiser: in a host that delivers only a tool's text and not its structured content,
  an expansion drew a single edge. The text form has no edge ids and the app keyed edges by
  id, so every edge after the first was discarded.
- Visualiser: the change timeline was sent every event's description whole, which for
  backfilled changelog entries is up to 4,400 characters each. They are now clipped to 400.
- Visualiser: the search box looked only in v1.0, whichever endpoint was selected, so a type
  that exists only in beta (`managedTenants.managedTenant`, for one) could not be found.
- Visualiser: *History* on a type with no changes in the chosen window looked like it did
  nothing. The answer was reported as an error, in red, in the status bar, and the panel
  the button sits in did not change. `get_node_timeline` now answers "no recorded changes"
  as a result, and the panel says so under a *Change history* heading that names the
  window. The button shows *Loading…* while it waits, stays as *Refresh history* so the
  timeline can be fetched again for a longer window, and a lookup that does fail is
  reported in the panel as well as the status bar.

## [1.0.0] - 2026-12-13

### Added

- CI on pull requests and pushes to `main` (`.github/workflows/ci.yml`): build, tests and
  `npm audit --audit-level=high`. Until now nothing ran on a pull request, so dependency
  updates arrived with no checks at all.
- A first test suite (`npm test`, Node's built-in runner, no database or network needed). It
  covers the three places a silent mistake has cost the most: `fetchLatestDataRelease()`
  choosing the newest calendar-tagged release over a newer semver one, `releaseBlockers()`
  refusing a gutted database, and the CSDL parser's output shape, which the nightly diff
  depends on.
- Visualiser: hovering an edge names the relationships between its two nodes, by direction
  (`group → directoryObject · members, owners, transitiveMembers`). Navigation-property names
  were on every edge and shown nowhere. The tooltip stays up while the pointer is on it, and
  **Esc** closes it.
- Visualiser: the detail panel lists the same relationships for the selected node, so they
  can be read without a pointer.
- Visualiser: hovering a node dims everything outside its immediate neighbourhood.
- Visualiser: a *Fit* button frames the whole graph, and an expansion that pushes the graph
  out of view is re-framed once the layout settles. Zoomed far out, only the focus, the
  selection and the hovered node keep their labels.
- Visualiser: a *Redistribute* button (or **R** with the graph focused) re-lays the graph out
  around the focus and releases every node pinned by dragging.
- Visualiser: nodes are keyboard tab stops, in the order they were loaded. **Enter** or
  **Space** selects, **F** makes the node the focus.
- Visualiser: an *Export* button saves the whole graph as a PNG and as JSON (view, endpoint,
  change window, focus, nodes and edges) in one download named after the focus, such as
  `graph-atlas-group-2026-12-13.png`. It appears only in hosts that advertise the
  `downloadFile` capability.

### Changed

- Visualiser: with a focus set, each hop from it sits on its own ring round it, where before
  the layout was a single force-directed cluster. A focus change re-rings the graph in place
  around the new focus; the no-focus overview is laid out as before.
- Visualiser: nodes and edges fade in and out, and a node's size and colour tween on a focus
  change, where they used to snap.
- Lockfile refreshed within the existing ranges: MCP SDK 2.5.0 (`@modelcontextprotocol/server`,
  `/client`, `/core`), `@modelcontextprotocol/ext-apps` 2.0.4, and dev-only d3 7.9.2,
  fast-xml-parser 5.12.1 and `@types/node` 26.6.12. The published ranges are unchanged, so an
  npm install already resolved these; this brings development, CI and the nightly collection
  onto the versions users run. fast-xml-parser parses the nightly `$metadata`, so it was
  checked against that day's v1.0 and beta documents: the parsed output is byte-identical
  before and after.

### Fixed

- The visualiser flipping to the dark theme on a light host whenever the display mode
  changed (opening a graph, *Expand*, *Minimise*). A host-context notification carries only
  the fields that changed, and the theme was read from the notification rather than from the
  merged context, so a display-mode-only change read as "no theme" and fell back to dark.
- An expansion still in flight when *Reset* was pressed landing its nodes on the cleared
  canvas, underneath the welcome card and with no focus. The late result is now kept in the
  session cache, so the next visit to that node costs no tool call, but is not drawn. A
  change-history request caught the same way no longer reopens the panel.
- The toolbar running off the edge of a narrow frame. The search box was a fixed 260px; it
  now gives way down to 140px, and the controls beside it wrap onto a second row when even
  that is too wide.
- The search results opening partly outside a narrow frame, with the start of every name
  cut off. The results list is wider than the search box and hung off its right edge, so
  once the box had shrunk and moved left, the list's left edge was outside the frame. It
  is now narrowed to what the frame holds and slid right as far as that takes.
- The search results opening underneath the detail panel and the legend wherever they
  overlapped, which in a wide frame was whenever the panel was open.
- Long names in the search results running out of the side of the list; they now wrap.

### Security

- The lockfile no longer pins cross-spawn 7.0.6 (GHSA-m6qr-m48x-3xhh, high, Windows only) or
  fast-xml-parser 5.11.2 (GHSA-474x-hrwr-fgx4, low). Neither was reachable here: the server
  never spawns a process through the MCP client package, and the parser only ever reads
  Microsoft's own `$metadata`.

## [0.4.0] - 2026-10-22

### Changed

- Moved to the MCP TypeScript SDK v2 (`@modelcontextprotocol/server` and
  `@modelcontextprotocol/client`, replacing `@modelcontextprotocol/sdk` 1.x) and to
  `@modelcontextprotocol/ext-apps` 2.x. The wire protocol is unchanged, so existing MCP
  clients and the visualiser behave as before. Calls to an unknown tool now fail with a
  JSON-RPC error (-32602) rather than an `isError` result.
- Tool input schemas are declared as `z.object(...)` rather than raw Zod shapes.
- Dependency updates: zod 4.6.7 (plus dev-only bumps to `@types/node`, esbuild and
  fast-xml-parser).

### Security

- Dropping the v1 SDK removes its bundled Express stack: `npm audit --omit=dev` goes from
  6 findings (1 critical, 2 high, 3 moderate) to none.

## [0.3.2] - 2026-08-16

### Added

- Attribution in the app's status bar: "Darren Robinson" (linking to darrenjrobinson.com)
  followed by the server version, bottom-right. The version comes from the
  `__ATLAS_VERSION__` value already injected at bundle time from `package.json`, so it
  tracks the package with no extra plumbing.
- A "Known gaps" table in `CLAUDE.md` recording nine open hazards on the release path found
  while auditing the two-release-channel rules — an assetless-release window in
  `create-release.js`, the empty-`$TAG` hole in `collect.yml`, the missing JS-side guard
  against collecting into an empty database, and missing startup timeouts among them. These
  are documented, not fixed.

### Fixed

- Role and permission lookups rejecting a name whose casing didn't match the database
  exactly. Role names are stored as Title Case display strings (`User Administrator`) and
  permission names mixed case (`User.Read.All`), but these names arrive from tool arguments
  — an LLM or a person typing a display name — and were compared with SQLite's
  case-sensitive `=`. So `user administrator` reported the role as not found. Entity ids
  were never affected (they are canonicalized to lowercase); roles and permissions were the
  kinds matched verbatim. The caller-facing lookups behind `expand_schema_node`,
  `visualize_schema_graph`, `schema_change_report` and `get_permission_context` now compare
  `COLLATE NOCASE`, and `focus_object` echoes the dataset's casing rather than the caller's
  so it always names a node present in the response. Lookups fed from the database itself
  are unchanged.
- Startup hanging when the database auto-download stalled. Neither the release lookup nor
  the asset download was bounded, and `openDatabase()` awaits both, so a dropped connection
  or a stalled CDN held server start well past any useful budget — while a perfectly usable
  cached database sat on disk. Discovery now gets an 8s whole-search budget and the download
  120s; both fail into the existing handler that keeps the local cache.
- `get_server_info` never returning `changelog_for_this_version` from an npm install.
  `CHANGELOG.md` was missing from the package `files` list, and npm does not include it
  automatically the way it does README and LICENSE, so `changelogSection()` hit its
  read-failure path and returned `null` on every installed copy — the field only ever
  populated in a source checkout. The file now ships with the package.
- `CLAUDE.md` describing database path resolution backwards. It claimed a working-directory
  `graph-atlas.db` takes precedence over the `~/.graph-atlas-mcp` cache; `resolveDbPath()`
  checks the cache first, and README.md already documented it correctly. The section now
  lists the real order and spells out that `GRAPH_ATLAS_DB` is the only reliable way to pin
  local development to a checkout's database.
- Publish workflow leaving a release half-done when a precondition failed. The tag check
  (`--verify-tag`) and changelog extraction both ran *after* `npm publish`, so publishing
  v0.3.1 without a pushed tag put the package on npm and then aborted, with no GitHub
  release and no MCP Registry entry — and no way to finish, since re-running failed on the
  already-published version. Preconditions now run before anything is published, and the
  npm and release steps are individually guarded so a partial run can be re-dispatched to
  complete the rest.

## [0.3.1] - 2026-08-12

### Fixed

- Database auto-download and the data-currency check selecting the wrong release. Both
  asked GitHub for `/releases/latest`, which returns whichever release published most
  recently — a semver server release whenever the npm publish lands after that day's data
  release. With v0.3.0 as "latest" the auto-downloader found no database asset and gave
  up, so a fresh install had no database at all and failed to start, while existing
  installs silently stopped updating. Release selection now scans the release list for the
  newest calendar-tagged (`v2026.08.11`) entry and ignores semver server releases.
- Daily collection restoring its database from the wrong release. The collect workflow ran
  a bare `gh release download`, which targets the same "latest" release and so found no
  database asset once a server release outranked the day's data release. It then started
  from an empty database — but the diff reads `snapshots/` from git, so changes were still
  detected and published, releasing a database stripped of all history, permissions, roles
  and embeddings over the good one. The workflow now resolves the newest calendar-tagged
  release explicitly, and fails loudly instead of starting fresh when a restore fails.
- `get_server_info` reporting a semver server tag as `latest_data_release`, normalised to
  a nonsensical date (`v0.3.0` → `0-3-0`). That date was still compared against real
  snapshot dates, so `local_data_current` reported `true` regardless of how stale the
  loaded database was.
- Visualiser height reports never clamping a host-provided bound upward — a 300px inline
  slot now gets a 300px report instead of 400px (the stage's CSS min-height covers visual
  degeneracy).
- The Expand toggle now starts hidden and appears only once the host advertises fullscreen
  in `availableDisplayModes`, with visibility re-derived on every sync so a capability
  arriving later still reveals it. Starting hidden also prevents `requestDisplayMode` calls
  before the connection handshake completes.

## [0.3.0] - 2026-08-10

### Added

- Expand/Minimise toggle in the visualiser toolbar. The automatic fullscreen claim is
  one-shot by design, so after minimising there was no way back to full canvas from
  inside the app; the toggle re-requests fullscreen (and can hand the surface back).
  Hidden on hosts without display-mode support.

### Fixed

- Widget height after a fullscreen → minimise → reopen cycle in Claude Desktop. The app
  echoed the host's container height back as its own desired height; host-context merges
  are partial, so a stale fullscreen height became the inline card height (an elongated
  widget). Inline now reports a fixed 600px preference capped by the host's constraint,
  size reports are deduplicated, and no re-reports are sent while fullscreen.
- Graph pinned to the top-left when the visualiser first rendered in a hidden or
  collapsed iframe, and focus drifting off-centre when the container changed shape. The
  canvas now defers centering until it has real dimensions and re-centres the focus on
  material container resizes — unless the user has panned or zoomed manually.
- Overlapping UI (legend, detail panel, welcome card stacked over the toolbar) when the
  host handed the app a very short frame: the toolbar and status bar now stack correctly
  and wrap instead of overflowing, the stage has a minimum height, and the legend scrolls
  instead of growing past the stage.

## [0.2.0] - 2026-08-10

### Added

- `get_server_info` tool — reports the running server version, its changelog entry, data
  freshness (latest snapshots and newest detected changes), and release-channel links, so
  MCP hosts can answer "what's new in Graph Atlas?" without guessing. Includes a
  best-effort data-currency check against the newest GitHub data release, with a hint when
  the loaded database is stale (e.g. a local-dev `graph-atlas.db` that never auto-updates).
- MCP server `instructions` describing what Graph Atlas is and the two release channels
  (daily calendar-tagged database releases vs semver npm server releases), injected into
  the host's context at connect time.
- Daily database releases now include a per-endpoint summary of the detected schema
  changes in the GitHub release notes (previously just a change count).
- Server releases now publish GitHub release notes from this changelog via the publish
  workflow.

## [0.1.0] - 2026-08-07

### Added

- Initial release: change search/history/detail tools, snapshot summaries, permission and
  role context, structured schema reports, and the interactive MCP Apps schema visualiser.
- Daily collection pipeline with calendar-tagged database releases and startup
  auto-download of the newest database.
