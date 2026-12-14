# OPERATOR.md

Use this runbook to deploy `bland`, verify core flows, and diagnose production incidents.

## Production Topology

Current production runtime from `wrangler.jsonc`:

| Component       | Current value                                               |
| --------------- | ----------------------------------------------------------- |
| Worker name     | `bland`                                                     |
| App domains     | `bland.tools`, `docs.limic.dev`                             |
| Sites domains   | `bland.site`, `*.bland.site`                                |
| D1              | `bland-prod`                                                |
| R2              | `bland-uploads`, `bland-sites`                              |
| Queue           | `bland-tasks` (binding `TASKS_QUEUE`)                       |
| Images          | `IMAGES` for uploaded Sites covers                          |
| Durable Objects | `DocSync`, `WorkspaceIndexer`                               |
| Workers AI      | binding `AI`, default model `@cf/google/gemma-4-26b-a4b-it` |
| Rate limits     | `RL_AUTH`, `RL_API`, `RL_AI`                                |
| Assets binding  | `ASSETS`                                                    |

Request routing in the live Worker:

- Requests for the configured public Sites domain dispatch to the Sites router before `/api`, `/uploads`, assets, and the SPA shell.
- `/api/v1/*` and `/uploads/*` go through the Hono app.
- `/parties/*` goes through PartyServer / `DocSync`.
- AI requests under `POST /api/v1/workspaces/:wid/pages/:id/` require member entitlements and pass through `RL_AI`. `summarize` returns JSON. `rewrite`, `generate`, and `ask` stream server-sent events (SSE).
- Document navigations are Worker-first SPA shell responses from `ASSETS`.
- Direct asset requests are served from `ASSETS`.

## Data Authority

- D1 is authoritative for users, workspaces, memberships, page metadata, invites, shares, and upload metadata.
- `DocSync` DO-local SQLite is authoritative for persisted Yjs document snapshots.
- `WorkspaceIndexer` DO-local SQLite is authoritative for the derived FTS index.
- R2 stores upload blobs and derived public Sites artifacts. It is not an authorization store.
- [Queue delivery](#queue-delivery-incident) updates search and Sites artifacts. D1 metadata and DocSync snapshots persist independently.
- D1 read-after-write across requests depends on bookmark propagation via `x-bland-d1-bookmark`.

## Required Runtime Config

Production requires these runtime values:

- `LOG_LEVEL`
- `ALLOWED_ORIGINS`
- `PUBLISHED_SITE_DOMAIN`
- `JWT_SECRET`
- `TESSERA_OIDC_ISSUER`
- `TESSERA_OIDC_CLIENT_ID`
- `TESSERA_OIDC_CLIENT_SECRET`

Notes:

- `JWT_SECRET`, `TESSERA_OIDC_CLIENT_ID`, and `TESSERA_OIDC_CLIENT_SECRET` are secrets.
- `SENTRY_DSN` is optional and used for client-side Sentry only. Worker-side Sentry is not implemented.
- `ALLOWED_ORIGINS` controls both HTTP CORS and WebSocket origin checks. Keep it exact.
- `PUBLISHED_SITE_DOMAIN` controls public Sites host dispatch. Empty disables Sites.
- Register one tessera redirect URI per allowed app origin, ending in `/api/v1/oidc/callback`.

Optional AI backend selection (defaults to Workers AI in production):

- `BLAND_AI_MODE` — `workers-ai` (default), `openai-compat`, or `mock`. Production uses `workers-ai`; `mock` is for E2E only and must not be set in production.
- `BLAND_AI_WORKERS_CHAT_MODEL`, `BLAND_AI_WORKERS_SUMMARIZE_MODEL` — override the default Workers AI model (`@cf/google/gemma-4-26b-a4b-it` for both). Leave unset to use defaults.
- `BLAND_AI_OPENAI_ENDPOINT`, `BLAND_AI_OPENAI_API_KEY`, `BLAND_AI_OPENAI_CHAT_MODEL`, `BLAND_AI_OPENAI_SUMMARIZE_MODEL` — only needed when `BLAND_AI_MODE=openai-compat`. Treat the API key as a secret if used.

## First-Time Setup

Use this section when standing up `bland` in a fresh Cloudflare account. Skip it for subsequent deploys — those use the [Deploy Runbook](#deploy-runbook) below.

### 1. Cloudflare account prerequisites

- A Cloudflare account with Workers, Durable Objects, D1, R2, and Queues enabled.
- `npx wrangler login` completed locally against that account.
- A zone for the production domain (`bland.tools` in the live repo; adjust `wrangler.jsonc` `routes` and `ALLOWED_ORIGINS` if deploying under a different hostname).

### 2. Create the bindings

Before the first deploy, create the D1 database, both R2 buckets, and the queue named in `wrangler.jsonc`.

D1:

```bash
npx wrangler d1 create bland-prod
```

Copy the returned `database_id` into `wrangler.jsonc` under `d1_databases[0].database_id`.

R2:

```bash
npx wrangler r2 bucket create bland-uploads
npx wrangler r2 bucket create bland-sites
```

Queue:

```bash
npx wrangler queues create bland-tasks
```

Durable Objects (`DocSync`, `WorkspaceIndexer`), rate-limit bindings (`RL_AUTH`, `RL_API`, `RL_AI`), and the Workers AI binding (`AI`) are created implicitly on the first `wrangler deploy` from the classes and config already in the repo. Workers AI is enabled per-account in the Cloudflare dashboard; no secret or extra binding setup is required to use the default model.

### 3. Register tessera OIDC client

Register bland as an OIDC relying party with tessera:

- Redirect URI: `https://bland.tools/api/v1/oidc/callback`
- Redirect URI for every other app origin in `ALLOWED_ORIGINS`, such as `https://docs.limic.dev/api/v1/oidc/callback`
- Scopes: `openid email profile`
- Flow: authorization code with PKCE

### 4. Set runtime config

Public vars live in `wrangler.jsonc` → `vars`. Secrets are set per-environment with `wrangler secret put`.

Secrets (prompts for the value):

```bash
npx wrangler secret put JWT_SECRET       # 32+ random bytes, e.g. `openssl rand -base64 48`
npx wrangler secret put TESSERA_OIDC_CLIENT_ID
npx wrangler secret put TESSERA_OIDC_CLIENT_SECRET
npx wrangler secret put SENTRY_DSN       # optional; leave unset to disable client Sentry
```

Notes:

- `LOG_LEVEL`, `ALLOWED_ORIGINS`, `PUBLISHED_SITE_DOMAIN`, and `TESSERA_OIDC_ISSUER` are already in `wrangler.jsonc` vars. Change them there if needed and redeploy.
- Keep `JWT_SECRET` out of logs and source control. Rotating it invalidates both access and refresh tokens signed with the previous key. Users must sign in through tessera again.
- If upgrading a password-era deployment, follow [MIGRATION-OIDC.md](MIGRATION-OIDC.md) before applying the password-column closure migration.

### 5. Attach the custom domain

Review all `routes` in `wrangler.jsonc`. Replace or remove app and Sites hostnames for zones you don't control. Match app domains to `ALLOWED_ORIGINS` and registered tessera redirects. Set `PUBLISHED_SITE_DOMAIN` to the Sites apex, or leave it empty to disable Sites.

### 6. First deploy

Follow the [Deploy Runbook](#deploy-runbook). The deploy script applies remote D1 migrations before building and deploying the Worker.

### 7. Bootstrap the first user

`bland` authenticates through tessera. After the first deploy, sign in through tessera with a verified account:

1. Confirm tessera has the bland redirect URI registered.
2. Open `https://bland.tools/login`.
3. Complete tessera sign-in.

bland will create the user, default workspace, and owner membership from the valid tessera `sub`. Then issue invites to everyone else from workspace settings.

### 8. Post-setup smoke check

Run the [Post-Deploy Smoke Checks](#post-deploy-smoke-checks) below to confirm auth, collaboration, sharing, uploads, and search are all live.

## Deploy Runbook

The default Wrangler config targets production. For a password-era deployment, follow [MIGRATION-OIDC.md](MIGRATION-OIDC.md) before applying remote migrations.

### Preflight

Run these from repo root before deployment:

```bash
npm ci --ignore-scripts
npm run types:generate
npm run typecheck
npm test
npm run build
```

### Standard production deploy

```bash
npm run deploy
```

### Manual split deploy

To run the same steps separately, use the following sequence.

```bash
npm run db:migrate:remote
npm run build
npx wrangler deploy
```

## Post-Deploy Smoke Checks

Run these checks immediately after production deploy:

1. `GET https://bland.tools/api/v1/health`
2. Load `https://bland.tools/login` and confirm the tessera sign-in action starts `/api/v1/oidc/start`.
3. Complete tessera sign-in with a verified account and confirm session refresh works after reload.
4. Open a page, edit content, reload, and confirm content persists.
5. Open the same page in a second client and confirm collaboration still connects.
6. Create or open a share link and verify the expected view/edit behavior.
7. Upload an allowed file and confirm the resulting `/uploads/:id` URL serves correctly for an authorized viewer.
8. Edit page text, wait for queue-driven indexing, and verify the page appears in workspace search.
9. On a page with content, select text and run an AI rewrite (e.g. Proofread) from the formatting toolbar; confirm the suggestion streams in and accept/reject works.
10. Trigger a slash-menu AI generation (e.g. `/continue`) and confirm streaming insertion at the cursor.
11. Open the page summary sheet and confirm the summary appears. Ask one follow-up question and confirm the answer streams.
12. Confirm AI actions are not exposed on the share-link surface (`/s/:token`).

Important:

- `/api/v1/health` is only a liveness check. It currently returns `status` and `timestamp` only.
- A passing health check does not prove D1, R2, Queue, or Durable Object correctness.

## Observability

### Primary tools

- Worker logs:

```bash
npx wrangler tail bland --format pretty
```

- Deployment status:

```bash
npx wrangler deployments status
npx wrangler deployments list
```

- Queue metadata:

```bash
npx wrangler queues info bland-tasks
```

### Backend signals to watch first

High-signal Worker and DO events in the live source tree:

- `unhandled_error`
- `message_failed`
- `queue_send_failed`
- `snapshot_save_failed`
- `page_save_sync_failed`
- `index_page_failed`
- `search_failed`
- `workspace_indexer_clear_failed`
- `rate_limit_exceeded`
- `origin_rejected`
- `auth_failed`
- `oidc_start`, `oidc_callback_success`
- `discovery_failed`, `oidc_token_exchange_failed`
- `access_denied`
- `ai_request`, `ai_response` — inspect the action, surface, and page access on requests, then duration and outcome on responses
- `ai_denied` — entitlement gate refused an AI call (e.g. share-surface user attempting rewrite)
- `summarize_failed`, `ai_chat_failed`, `ai_chat_stream_failed`, `ai_client_misconfigured` — backend-side AI failures

### Client-side signals

Client-side Sentry is enabled through SPA shell bootstrap when `SENTRY_DSN` is set.

High-signal client capture sources:

- `client-config.bootstrap`
- `window.error`
- `window.unhandledrejection`
- `react.root-uncaught`
- `page.load`
- `shared-page.resolve`
- `shared-page.load`

## Incident Runbooks

### Roll back the Worker deployment

Rollback changes Worker code and leaves D1, Durable Object SQLite, and R2 data in place. Choose a version compatible with the deployed schema. After D1 migration `0005`, see [OIDC rollback constraints](MIGRATION-OIDC.md#rollback-posture) before considering password-era code.

List recent deployments and select a compatible version.

```bash
npx wrangler deployments list
```

Rollback:

```bash
npx wrangler rollback <version-id> --name bland --message "rollback reason"
```

### Restore D1 metadata with Time Travel

Inspect the recovery point:

```bash
npx wrangler d1 time-travel info bland-prod
```

Restore to a timestamp:

```bash
npx wrangler d1 time-travel restore bland-prod --timestamp <RFC3339 timestamp>
```

Notes:

- This acts on the remote D1 database.
- D1 restore only covers relational metadata stored in D1.
- It does not restore `DocSync` document snapshots or `WorkspaceIndexer` FTS data, because those live in Durable Object local SQLite.

### Search is stale or missing results

Check [queue delivery](#queue-delivery-incident) and look for `index_page_failed` or `search_failed`. Once delivery is healthy, re-save an affected page to enqueue `index-page` and confirm `fts_indexed`. There is no bulk rebuild script.

### Document content incident

Check for `snapshot_save_failed`. When a snapshot write fails, DocSync leaves the previous snapshot in place and skips the D1 update and both queue jobs for that save. There is no automatic retry. The next successful save writes the full live document.

For missing persisted content, use Cloudflare Durable Object SQLite recovery tooling or support. The repo has no bulk export, restore, or replay script for DocSync snapshots.

### Upload or R2 incident

Current state:

- R2 has no time-travel restore path in this repo.
- Missing R2 objects are gone unless recovered outside normal repo tooling.
- The D1 `uploads` row can remain as an audit trail even if the blob is missing.

Useful object commands:

```bash
npx wrangler r2 object get <bucket>/<key>
npx wrangler r2 object delete <bucket>/<key>
```

### AI request incident

Current state:

- AI is a Worker-side feature backed by the Workers AI binding by default. There is no D1 or DO state for AI; failures are request-scoped.
- Per-user rate limit is `RL_AI` at 30/min.
- AI is member-only. An entitlement denial logs `ai_denied` and returns HTTP 403 with `ai_not_entitled`.

Triage steps:

- Look for `ai_response` with `outcome=error` and inspect `errorCode`. A chat stream can carry an SSE error even when the HTTP status is 200.
- If `ai_client_misconfigured` appears, confirm `BLAND_AI_MODE` is `workers-ai` in production and that the `AI` binding is present in `wrangler.jsonc`.
- For HTTP 429, check `rate_limit_exceeded` events with `binding=RL_AI`. The rate limiter runs before the AI handler.
- There is no runtime switch to disable AI. Use a forward fix or a schema-compatible rollback. Pre-AI builds require the dropped password column. Reserve `mock` for tests.

### Queue delivery incident

The Worker handles four jobs on `bland-tasks`. Check the message `type` on `message_failed` events to identify the affected work.

| Job                       | Impact of delayed or lost delivery                                                                   | Signals                                                   |
| ------------------------- | ---------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `index-page`              | Search results can be stale or missing.                                                              | `fts_indexed`, `fts_removed`, `fts_retry`                 |
| `page-projection`         | Public pages may show an older body. A missing page JSON artifact returns 503 on an HTML cache miss. | `sites_projected`, `sites_projection_retry`               |
| `site-cover`              | Requests for missing or outdated generated cover images can return 503.                              | `site_cover_written`, `site_cover_transform_retry`        |
| `workspace-sites-cleanup` | Deleted workspaces' artifacts can remain in the `SITES` bucket.                                      | `sites_cleanup_completed`, `sites_cleanup_enqueue_failed` |

Pausing delivery affects all four jobs. Purging discards pending work. Requests for missing Sites artifacts attempt to enqueue a rebuild and return `Retry-After: 5`. After delivery resumes, retry the affected page or cover and check the corresponding job logs.

Useful commands:

```bash
npx wrangler queues info bland-tasks
npx wrangler queues pause-delivery bland-tasks
npx wrangler queues resume-delivery bland-tasks
```

## Known Gaps

- No worker-side Sentry integration.
- No staging Wrangler environment in the repo.
- `/api/v1/health` does not verify D1, R2, Queue, or DO dependencies.
- No DLQ configured for `bland-tasks`.
- No repo-supported bulk search rebuild script.
- No repo-supported bulk restore/export path for `DocSync` DO-local document storage.
- Workspace deletion removes D1 rows, attempts to clear `WorkspaceIndexer`, and queues Sites cleanup. Upload blobs and DocSync snapshots remain in storage.
- Uploads are Worker-proxied through `PUT /uploads/:id/data`, not direct presigned browser-to-R2 uploads.
- PWA installability/offline shell work is separate from v1 operator responsibilities.
- AI first wave (rewrite, generate, summarize, ask-page) is shipped. Second-wave items remain deferred: semantic search / ask-workspace (no Vectorize binding configured), reusable prompt presets, persistent writing instructions, and edge inference. AI rewrite/generate output is text-parsed (paragraphs and bullet lists only); see `AGENTS.md` "Deferred Work" for details.
