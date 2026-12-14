# D1 vs Durable Object Storage for Page Content

## Decision implemented on 2026-04-09

- Each page's [DocSync](../src/worker/durable-objects/doc-sync.ts) stores its
  Yjs snapshot in Durable Object SQLite. `snapshot_meta` and `snapshot_chunks`
  allow snapshots to span multiple rows.
- Each workspace's [WorkspaceIndexer](../src/worker/durable-objects/workspace-indexer.ts)
  owns the derived `pages_fts` FTS5 index. The Worker filters search results
  against D1 for archive visibility and access.
- D1 owns relational metadata, including the `pages.title` projection updated
  on DocSync saves.

**Recovery scope.** D1 Time Travel covers relational metadata. Document snapshots
and search indexes have separate storage. See the [incident runbooks](../OPERATOR.md#incident-runbooks).

## Historical analysis from 2026-04-05

The [original design](./bland-production-spec.md) put both `doc_snapshots`
and `pages_fts` in D1. A single database would have simplified bulk export,
index rebuilds, and point-in-time recovery. Its capacity would also have
limited the total number of pages across all workspaces.

### Capacity estimates

At the time of the analysis, a 10 GB database could fit roughly 50,000
snapshots averaging 200 KB or 20,000 averaging 500 KB, before metadata and
index overhead. Storing extracted text and a trigram index alongside each
snapshot could roughly double its footprint. Both storage options had a
2 MB row limit, so larger snapshots required chunking in either design.

### Tradeoffs

Storing each snapshot with its DocSync object distributes storage across
pages and keeps the write local. Cold reads can pay the cost of reaching
the object instead of a nearby D1 replica. A bulk export or full search
rebuild would need to enumerate pages in D1 and read individual objects.

The original queue design also considered sending plaintext with every
indexing message. Large pages could exceed the 128 KB message limit. The
[queue consumer](../src/worker/queues/search-indexer.ts) receives a page ID
and reads indexable text from DocSync by RPC.

## Sources

- D1 limits: https://developers.cloudflare.com/d1/platform/limits/
- Durable Objects limits: https://developers.cloudflare.com/durable-objects/platform/limits/
- Queues limits: https://developers.cloudflare.com/queues/platform/limits/
- DO data location: https://developers.cloudflare.com/durable-objects/reference/data-location/
