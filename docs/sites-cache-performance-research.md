# Sites cache performance research

## Decision implemented on 2026-05-19

For public page HTML, the [Sites router](../src/worker/sites/router.ts)
checks the named `sites:v1` cache before querying D1. The
[cache key](../src/worker/sites/cache.ts) uses the scheme, host, and pathname
and drops visitor query parameters. The middleware may create a D1 session
on a hit, but the hit requires no D1 queries.

- Only successful page HTML enters this cache. Redirects and 404s stay uncached.
- The internal TTL is **300 seconds**. After an archive or unpublish, a
  cached page can remain public until its entry expires. Visitors receive
  `Cache-Control: public, max-age=0, must-revalidate`.
- Internal responses carry `sites-html`, `site:<workspaceId>`,
  `page:<pageId>`, and `root:<publishedRootId>` cache tags. The Worker
  does not issue purge-by-tag calls.
- Public assets follow a separate path. The Worker checks publication and
  page reachability in D1, plus ownership for uploads, before reading R2.

The [dispatch tests](../tests/worker/sites/dispatch.workers.test.ts) cover
cached HTML after unpublish. The [asset tests](../tests/worker/sites/asset-gate.workers.test.ts)
cover access checks on asset requests.

## Historical research from 2026-05-19

The previous cache key depended on a revision computed from D1 metadata.
Even a warm hit required site and page lookups. Changing the key allowed
the Worker to skip those queries. Switching from `caches.open("sites:v1")`
to `caches.default` would have left that cost in place.

### Production measurements before the change

Target checked: `https://hi.bland.site/`.

Lighthouse was run read-only with local Lighthouse 13.3.0 and Playwright
Chromium.

Scores and metrics:

- Performance: 96
- Accessibility: 96
- Best Practices: 96
- SEO: 100
- Agentic Browsing: 99
- FCP: 1.3 s
- LCP: 2.4 s
- Speed Index: 3.0 s
- TBT: 0 ms reported, 2.5 ms numeric
- CLS: 0.054
- Root document server response audit: about 893 ms

The Lighthouse result showed a small total page transfer, about 204 KiB. It
flagged only a small jsDelivr emoji PNG cache opportunity, render-blocking
CSS/fonts, and about 34 KiB of unused JS.

Repeated header checks on `https://hi.bland.site/` showed the same ETag and no
`cf-cache-status` on the HTML response. The `server-timing` values showed the
previous D1-before-cache path:

```text
cache-control: public, max-age=0, must-revalidate
etag: "sites-html:flGJcuw1B_y-94B4KxQuEpLw76nI8Lk_EYHuRjRbOgU"
last-modified: Sun, 17 May 2026 10:52:26 GMT
server-timing: site_page_lookup;dur=778.0,cache_read;dur=10.0,r2_document;dur=26.0,asset_manifest;dur=7.0,mention_resolution;dur=135.0,render_stream;dur=0.0,cache_write;desc="scheduled",total;dur=956.0;desc="Total Response Time"

server-timing: site_page_lookup;dur=241.0,cache_read;dur=4.0,cache_write;desc="skipped_hit",total;dur=245.0;desc="Total Response Time"
server-timing: site_page_lookup;dur=55.0,cache_read;dur=14.0,cache_write;desc="skipped_hit",total;dur=69.0;desc="Total Response Time"
server-timing: site_page_lookup;dur=38.0,cache_read;dur=7.0,cache_write;desc="skipped_hit",total;dur=45.0;desc="Total Response Time"
server-timing: site_page_lookup;dur=48.0,cache_read;dur=3.0,cache_write;desc="skipped_hit",total;dur=51.0;desc="Total Response Time"
```

Interpretation:

- A warm HTML body cache hit still paid `site_page_lookup`.
- The cache hit itself is cheap, commonly single-digit milliseconds in this
  sample.
- The first sampled request missed the HTML cache in that data center and paid
  D1, R2 document read, asset manifest resolution, mention resolution, render,
  and cache write.
- The visible issue is initial document latency. Payload size is not the main
  problem.

### Cloudflare findings at the time

The following points were verified against Cloudflare documentation on
2026-05-19.

- Workers run before cache. Worker Cache API can cache generated Worker
  responses, but a Worker must explicitly call `cache.match()` or `cache.put()`.
- `caches.default` is synchronous and points at the default cache namespace.
  `caches.open(name)` is asynchronous and opens a named namespace.
- Within the previous D1-first Sites path, switching from
  `caches.open("sites:v1")` to `caches.default` would only avoid opening the
  named namespace. It would not remove `site_page_lookup`, which is the visible
  warm-hit cost in the production sample.
- Worker Cache API entries are local to the data center that handled the
  request. `cache.match()`, `cache.put()`, and `cache.delete()` do not replicate
  entries globally and do not use Tiered Cache.
- `cache.delete()` only deletes in the current data center. Global invalidation
  requires Cloudflare purge APIs.
- Cache API respects `Cache-Control`, `Cache-Tag`, `ETag`, `Expires`, and
  `Last-Modified` headers on responses passed to `cache.put()`.
- `stale-while-revalidate` and `stale-if-error` are not supported by Cache API
  methods `cache.match()` and `cache.put()`.
- CDN/fetch caching can use `stale-while-revalidate`, and Cloudflare now serves
  that revalidation asynchronously for Free, Pro, and Business zones. This does
  not apply to the Worker Cache API path.
- Cache-tag purge is the best fit for generated Sites HTML. Cloudflare strips
  `Cache-Tag` before responses reach visitors.
- Purge by URL is not reliable for Cache API entries that use a Worker-created
  custom cache key. Purge by tag, host, prefix, or purge everything are the
  relevant global options.
- D1 read replication can lower read latency if the database has replicas
  enabled and code uses the Sessions API. bland Sites used
  `first-unconstrained`, which is the appropriate relaxed read constraint if
  the public Sites path tolerates replica lag.

Useful source URLs:

- https://developers.cloudflare.com/workers/runtime-apis/cache/
- https://developers.cloudflare.com/workers/reference/how-the-cache-works/
- https://developers.cloudflare.com/cache/how-to/purge-cache/purge-by-tags/
- https://developers.cloudflare.com/cache/how-to/purge-cache/purge-cache-key/
- https://developers.cloudflare.com/cache/how-to/purge-cache/
- https://developers.cloudflare.com/cache/concepts/cache-control/
- https://developers.cloudflare.com/cache/concepts/revalidation/
- https://developers.cloudflare.com/d1/best-practices/read-replication/

### Alternatives considered

**Keep D1 first for every request.** This let publication, archive, slug,
and home page changes take effect on the next lookup. It also kept
`site_page_lookup` on every warm HTML hit. In the sample above that
lookup took roughly 40–250 ms, versus 3–14 ms for the cache read.

**Check HTML before D1.** A URL-based key avoids the lookup on warm hits.
The tradeoff is a window in which visitors can still see old content,
including page titles, covers, and mention metadata. Each data center
still pays for its first cache miss.

**Purge by tag on changes.** Cache tags allow invalidation across URLs
without enumerating pages. The implementation kept the tags and chose
a fixed expiry to bound the lifetime of each HTML entry. Publication
changes therefore need no global purge request.

**Switch to `caches.default`.** Both namespaces use the same per-data-center
Cache API. Keeping `sites:v1` isolates Sites entries and supports versioning.
The named cache also works with both the Worker and DOM TypeScript declarations.
Cloudflare's `default` property is absent from the DOM `CacheStorage` type.
