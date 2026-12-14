# Page Archive Visibility Contract

**Implemented.** The original plan dates to 2026-05-25. The
[page routes](../src/worker/routes/pages.ts) and
[archive tests](../tests/worker/routes/page-archive-visibility.workers.test.ts)
define the current behavior.

## Decision

Archiving a page hides it and its active descendants while preserving
`parent_id` and `position`. Every affected page records the same
`archive_root_id`. Restoring that root brings back just those pages.
Descendants archived earlier stay archived until restored separately.

Shares, uploads, publication settings, DocSync snapshots, and Sites artifacts
survive archive. Restore can make previously published pages public again.
New DocSync connections are blocked during archive. Existing connections
can remain open, and [cached public HTML](./sites-cache-performance-research.md)
can remain visible until the entry expires.

## Data Contract

- `archived_at IS NULL` means the page is active.
- `archived_at IS NOT NULL` means the page is archived and hidden from active
  surfaces.
- `archive_root_id` is null for active rows.
- When an archive operation succeeds for page `R`, every active row in `R`'s
  descendant closure at mutation time gets:
  - `archived_at = operation timestamp`
  - `archive_root_id = R`
- Rows already archived before the operation are not changed.
- A restorable trash root is an archived page where `archive_root_id = id`.
- Restoring root `R` clears archive state for descendant rows whose
  `archive_root_id = R`.

Create and move require active parents. Restore rejects pages under an
archived ancestor.

New pages append after all siblings, including archived ones. For existing
ties the sidebar orders siblings by position, then page ID. If a move has
no room between positions, the client sends a zero-based insertion index.
The Worker renumbers the other active siblings and applies the move in one
D1 batch. Archived positions stay unchanged.

## Platform Constraints

A wide subtree can exceed [D1's bound parameter limit](https://developers.cloudflare.com/d1/platform/limits/)
even with a depth cap. The [page-tree helpers](../src/worker/lib/page-tree.ts)
use recursive CTEs bounded by `MAX_TREE_DEPTH - 1` so the number of
parameters stays constant as the subtree grows.

## Migration

[Migration 0006](../drizzle/d1/0006_public_katie_power.sql) added nullable
`pages.archive_root_id` and indexes for archive operations and archived
roots. It left previously archived rows unchanged.

- Existing archived pages were archived under the old contract, so their direct
  children may already have been promoted to roots.
- Treat legacy rows that have `archived_at IS NOT NULL` and a null
  `archive_root_id` as an operator concern. Operators may choose to make those
  pages restorable as single-page archive roots with a one-off SQL runbook:

  ```sql
  UPDATE pages
  SET archive_root_id = id
  WHERE archived_at IS NOT NULL
    AND archive_root_id IS NULL;
  ```

- Until backfilled, these rows stay out of the archive listing. Restore
  returns 409 `not_archive_root`.

## Historical implementation plan

The following proposal records the reasoning and examples behind the
implementation. The SQL is illustrative.

### Shared page-tree helpers

Extend `src/worker/lib/page-tree.ts` with helpers that can see archived rows:

- `getPageSubtreeRows(db, pageId, workspaceId)`
  - recursive CTE from `pageId`
  - walks descendants by `parent_id`
  - bounds recursion with `MAX_TREE_DEPTH - 1`
  - returns id, parent_id, created_by, archived_at, archive_root_id, kind
- `getArchivedAncestorRows(db, pageId, workspaceId)`
  - walks ancestors and returns archived ancestors

Keep the existing active-only helpers for active page reads where appropriate,
but update move validation as described below.

### Archive route

Update `DELETE /workspaces/:wid/pages/:id` in `src/worker/routes/pages.ts`.

Algorithm:

1. Require membership as today.
2. Load the root with `getPage`; archived roots still return 404.
3. Load the full descendant closure.
4. Build `rowsToArchive = subtreeRows.filter(row => row.archived_at === null)`.
5. Authorization:
   - owner/admin can archive the whole active subtree
   - member can archive only if every active row in `rowsToArchive` was created
     by that user
   - guest/non-member cannot archive
6. Run one visibility update with a recursive CTE. Do not bind archived ids in
   an `IN (...)` parameter list:

   ```sql
   WITH RECURSIVE descendants(id, depth) AS (
     SELECT id, 0
     FROM pages
     WHERE id = ? AND workspace_id = ?

     UNION ALL

     SELECT child.id, d.depth + 1
     FROM pages child
     JOIN descendants d ON child.parent_id = d.id
     WHERE child.workspace_id = ?
       AND d.depth < ?
   )
   UPDATE pages
   SET archived_at = ?, archive_root_id = ?, updated_at = ?
   WHERE workspace_id = ?
     AND archived_at IS NULL
     AND id IN (SELECT id FROM descendants)
   ```

7. Do not update `parent_id`.
8. Bump the public site revision once for the workspace.
9. Enqueue `index-page` for every archived page id so FTS removes all archived
   descendants, not only the selected root.
10. Send queue messages in bounded batches and keep failure non-fatal, matching
    current derived-index behavior.
11. Return:

```ts
{ ok: true, archived_page_ids: string[] }
```

The route should be idempotent from the caller perspective only for active
pages. Re-archiving an already archived page should keep returning 404 through
`getPage`, matching current archived-as-missing behavior.

### Restore route

Add:

```http
POST /workspaces/:wid/pages/:id/restore
```

Algorithm:

1. Require membership.
2. Load the page including archived rows.
3. If missing, return 404.
4. If not archived, return 409 `not_archived`.
5. If `archive_root_id !== id`, return 409 `not_archive_root`.
6. Check archived ancestors outside this restore operation:
   - if any ancestor is archived, return 409 `archived_ancestor`
   - this prevents restoring a child into a still-archived parent
7. Load descendant rows.
8. Build `rowsToRestore = rows.filter(row => row.archive_root_id === id)`.
9. Authorization:
   - owner/admin can restore
   - member can restore only if every row in `rowsToRestore` was created by
     that user
   - this prevents a member from restoring a mixed-ownership subtree that an
     owner/admin archived
10. Clear archive state with a recursive CTE. Do not bind restored ids in an
    `IN (...)` parameter list:

    ```sql
    WITH RECURSIVE descendants(id, depth) AS (
      SELECT id, 0
      FROM pages
      WHERE id = ? AND workspace_id = ?

      UNION ALL

      SELECT child.id, d.depth + 1
      FROM pages child
      JOIN descendants d ON child.parent_id = d.id
      WHERE child.workspace_id = ?
        AND d.depth < ?
    )
    UPDATE pages
    SET archived_at = NULL, archive_root_id = NULL, updated_at = ?
    WHERE workspace_id = ?
      AND archive_root_id = ?
      AND id IN (SELECT id FROM descendants)
    ```

11. Bump public site revision once.
12. Enqueue `index-page` for every restored page id so FTS re-indexes them.
13. Send queue messages in bounded batches and keep failure non-fatal, matching
    current derived-index behavior.
14. Do not enqueue `page-projection` solely for restore. Sites JSON artifacts
    self-heal on request, and archive/restore does not change document body
    content.
15. Return:

    ```ts
    { ok: true, pages: Page[] }
    ```

The returned pages let the client upsert restored rows into the workspace
replica without waiting for a full workspace reload.

### Trash listing route

For the initial trash bin, add:

```http
GET /workspaces/:wid/pages/archived
```

Register this route before `GET /workspaces/:wid/pages/:id` so `archived`
cannot be parsed as a page id.

Return only archive roots:

```ts
{
  pages: Array<
    Page & {
      archived_descendant_count: number;
    }
  >;
}
```

This keeps the first UI simple. The restore route is authoritative for whether
the row can actually be restored. The trash-root query should be shaped to use
the partial trash-root index:

```sql
WHERE workspace_id = ?
  AND archived_at IS NOT NULL
  AND archive_root_id = id
ORDER BY archived_at DESC
```

Access:

- owner/admin can see every archive root in the workspace
- member can see archive roots whose root page they created; restore can still
  be rejected if the archived operation includes rows created by someone else
- guest/non-member gets 403 or an empty list; prefer 403 for member-only trash
  management

Do not include full descendant trees or precomputed restore eligibility in v1. A
restore operates by root id and surfaces route errors such as
`archived_ancestor`, `not_archive_root`, or `forbidden`.

### Move validation

Because archived descendants keep their `parent_id`, moving an active ancestor
also moves the future restore location of archived descendants.

Keep the existing move validation path, but make `getPageSubtreeMaxDepth`
consider all descendants, including archived descendants. Do not add a new move
state machine or client-side hidden-descendant model. The client move model can
remain active-only; the worker may reject the rare move that would exceed
`MAX_TREE_DEPTH` after restore.

### Client implementation

#### API client

Update `src/client/lib/api.ts`:

- `api.pages.delete` returns `{ ok: boolean; archived_page_ids: string[] }`
- add `api.pages.restore(workspaceId, pageId)`
- add `api.pages.archived(workspaceId)` for the trash bin route

#### Local replica

- add `replicaCommands.removePages(workspaceId, pageIds)`
- after archive succeeds, remove every returned archived id from
  `workspacePages` and `pageAccess`
- after restore succeeds, upsert returned pages

This keeps archived pages out of canonical offline page loading. Trash should
come from the dedicated archived-pages API, not from the normal workspace
replica.

#### Sidebar archive action

Update `src/client/components/sidebar/page-tree-item.tsx`:

- compute active descendant ids from the current tree index, not just direct
  child count
- show how many subpages will be archived in the confirmation
- call `api.pages.delete`
- remove all returned ids from the local replica
- navigate away if the current route page id is one of the archived ids

Update `src/client/lib/page-archive.ts` accordingly.

#### Archive restore UI

When adding the minimal trash bin UI:

- fetch archive roots from `GET /workspaces/:wid/pages/archived`
- call `api.pages.restore`
- upsert returned pages into the replica
- show the restore route error message if restore fails
- if restoring the last visited page, normal root redirect behavior can pick it
  up after replica hydration

### Subsystem impact

#### Active workspace tree

Normal workspace page list already filters archived rows. After this change,
archiving a parent removes the parent and all active descendants from the
sidebar because all those rows become archived.

Normal create and move routes continue to require active parents. This v1 does
not add a repair pass for rare concurrent races that could leave an active row
under an archived parent.

#### Permissions and shares

Share rows are preserved.

Archived pages remain inaccessible because `resolvePageAccessLevels` walks only
unarchived pages and starts from an unarchived target. Restore makes preserved
shares effective again.

Member-only archive requires a new subtree ownership check. Without it, a member
who owns a parent could hide child pages created by someone else.

#### Uploads

Page-scoped uploads are preserved. `GET /uploads/:id` already calls `getPage`,
so uploads linked to archived pages remain concealed until restore.

Workspace-scoped uploads are unaffected.

#### Search

The archive route must enqueue every archived page id, not only the root.

The restore route must enqueue every restored page id so the
`WorkspaceIndexer` repopulates FTS.

Search route post-filtering remains correct because it filters D1 rows with
`archived_at`.

#### Sites

Published-page rows and site settings are preserved.

Archived pages and archived descendants under published roots are not public
because Sites resolution filters `archived_at IS NULL` at the target and every
ancestor.

Restore can make previously published rows public again. This is consistent
with archive as visibility, not unpublish. Product copy should treat restore as
restoring public reachability too.

Archive and restore should bump the workspace site revision once. Existing
request-keyed Cache API entries may remain public until their bounded TTL, which
is already the documented Sites behavior for archive/unpublish-like changes.

#### Page mentions

Archived mentioned pages collapse to restricted entries today. Restore makes
mention metadata resolvable again. No schema change is needed beyond the shared
`Page` type.

#### AI

AI gates through `getPage` and page access. Archived pages remain unavailable.
No separate AI change is required.

#### DocSync

New DocSync connections are rejected for archived pages by WebSocket admission
and snapshot routes.

Already-open sessions can stay connected. Admission tests must use new
requests after archive.

#### D1 and Durable Objects

D1 remains authoritative for page metadata, archive visibility, and tree shape.
DocSync Durable Objects remain authoritative for document content snapshots.

Archive and restore should not call Durable Objects directly except through
existing derived queue work. Keep Worker orchestration one-hop.

## Edge Cases

### Already archived descendant

Setup:

- child `C` is archived first with `archive_root_id = C`
- later parent `P` is archived

Expected:

- parent archive updates active rows under `P`
- `C` keeps its original `archived_at` and `archive_root_id`
- restoring `P` does not restore `C`
- after `P` is restored, `C` can be restored separately

### Restore while parent is still archived

Setup:

- `C` is an archive root
- an ancestor `P` is also archived

Expected:

- restoring `C` returns 409 `archived_ancestor`
- user must restore `P` first

### Member owns parent but not child

Setup:

- member owns parent `P`
- another user owns active child `C`

Expected:

- member archive of `P` returns 403
- owner/admin archive of `P` succeeds

### Move active page with hidden archived descendants

Setup:

- active page `P` has archived descendant `C`
- user moves `P` deeper

Expected:

- server validates max depth using all descendants, including `C`
- move is rejected if restoring `C` later would exceed `MAX_TREE_DEPTH`

### Legacy archived page

Setup:

- page was archived before this migration

Expected:

- live code does not backfill or infer `archive_root_id`
- trash listing ignores the row while `archive_root_id` is null
- restore returns 409 `not_archive_root`
- an operator can run the optional backfill to make it restorable as a
  single-page archive root
- old child promotion is not reversible

### Concurrent archive and restore

Expected:

- archived-as-missing behavior prevents normal re-archive of already archived
  roots
- restore updates only rows whose `archive_root_id` matches the root
- no repair pass is added for concurrent create, move, archive, or restore races
- if a route precondition is no longer true, return the normal 404, 403, or 409
  response for that state

## Test cases

Worker tests:

- archive parent archives active child and grandchild, preserves `parent_id`
- archive and restore work for subtrees larger than 100 pages without exceeding
  D1 bound-parameter limits
- archive response includes all archived ids
- member cannot archive a subtree containing another user's active page
- archive skips already archived descendants
- restore clears only rows with matching `archive_root_id`
- restore rejects non-root archived descendants
- restore rejects while an ancestor is still archived
- legacy archived rows with null `archive_root_id` are ignored by trash listing
- `validatePageMove` counts archived descendants for depth
- search index queue removes every archived subtree page and reindexes restored
  pages
- Sites still 404 archived descendants under a published root and serves them
  again after restore
- upload access remains 404 while archived and works after restore

Client tests:

- replica archive removes all returned ids and does not reparent children
- sidebar confirmation counts all active descendants
- active route navigates away when the current page is any archived descendant
- restore upserts returned pages
- page tree and move dialog continue to ignore archived rows

## Non-goals

- Do not hard-delete archived pages.
- Do not delete shares, uploads, DocSync snapshots, Sites artifacts, or
  published-page rows during archive.
- Do not add a full archive-generations table in this change.
- Do not implement DocSync session revocation as part of this simple contract
  change.
- Do not attempt to reconstruct parent links for pages archived before this
  migration.
