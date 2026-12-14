# 📝 bland

**Collaborative block-based notes with live cursors, running entirely on Cloudflare's edge.** Nested pages, canvas pages, real-time multiplayer editing, publishing, and full-text search — no VMs, no sync servers, just Workers, Durable Objects, D1, R2, and Queues.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/zllovesuki/bland)

> **OIDC Upgrade Notice:** Password login, initial-user seeding, and Turnstile invite acceptance were replaced by tessera OIDC. If upgrading an existing deployment from before the OIDC cutover, follow [MIGRATION-OIDC.md](MIGRATION-OIDC.md) before deploying latest `main`.

---

## 🎯 What is bland?

bland is a tessera-backed workspace for writing and organizing notes together in real time. Pages nest up to 10 levels deep, live cursors and presence show who's editing where, and a custom Tiptap/ProseMirror editor handles rich blocks such as headings, lists, tables, code blocks, details blocks, images, and page mentions.

Human identity comes from tessera OIDC. bland owns local sessions, workspace memberships, roles, invites, shares, and product authorization.

---

## ✨ Features

- **Nested page tree** — up to 10 levels deep, with breadcrumbs and sidebar actions for Move…, Move up, Move down, Indent, and Outdent
- **Rich block editor** — paragraphs, headings, lists, to-dos, tables, code blocks with syntax highlighting, collapsible details, images, dividers, emoji, and page mentions
- **Canvas pages** — Excalidraw-backed full-page canvases that share the same DocSync session path
- **Real-time multiplayer** — live cursors, presence, and collaborative edits over WebSocket via Yjs + y-partyserver
- **Offline-first documents** — y-indexeddb caches each visited page locally; edits sync on reconnect
- **Page mentions** — reference other pages inline with live-updating titles
- **Workspaces with roles** — owner, admin, member, and guest, each with scoped permissions
- **tessera sign-in** — OIDC authorization code + PKCE with local JWT sessions and refresh cookies
- **Workspace invites** — time-bounded invite links, optionally pinned to a tessera-owned email
- **Page sharing** — share a page directly with users or via a secret `/s/:token` link, with `view` or `edit` permissions
- **Public Sites** — publish selected document pages to a workspace site on the configured Sites domain
- **Full-text search** — per-workspace FTS5 index driven by a queue consumer, rebuildable from document state
- **File & image uploads** — R2 uploads with authenticated proxying
- **Page covers + emoji icons** — per-page visual identity
- **"Shared with me" inbox** — one place to find every external page shared with you
- **AI writing assist** — selection rewrite, slash-menu generation, page summaries, and ask-this-page chat

---

## 🏗️ How it works

```text
React SPA (TanStack Router + Zustand + Yjs + y-indexeddb)
  | HTTPS                                  | WebSocket via PartyServer
  v                                        v
+-----------------------------+----RPC: getIndexPayload----> +------------------------+
| Worker                      |                               | DocSync DO             |
| Hono API + queue consumer   |                               | one per page           |
| auth, CRUD, shares, search, |                               | Yjs state + SQLite     |
| uploads, Sites, SPA shell   |                               | snapshots              |
+---+-------+------+----------+                               +------------------------+
    |       |      |  \
    |       |      |   \ RPC: search, indexPage, removePage, clear
    |       |      |    \
    |       |      |     v
    |       |      |  +------------------------+
    |       |      |  | WorkspaceIndexer DO    |
    |       |      |  | FTS5 per workspace     |
    |       |      |  +------------------------+
    |       |      |
    |       |      +--> +--------+
    |       |           | Queues |
    |       |           +--------+
    |       |
    |       +--> +----+
    |       |    | D1 |
    |       |    +----+
    |       |
    |       +--> +------------------+
    |            | R2 uploads/Sites |
    |            +------------------+
    |
    +--> Cache API for public Sites HTML
```

D1 holds relational metadata. Each page's `DocSync` Durable Object stores its document or canvas in SQLite. For queued search updates, the Worker reads indexable text from `DocSync.getIndexPayload()` and updates the workspace's `WorkspaceIndexer` FTS5 index.

The same queue also builds Sites page JSON and cover images in the `SITES` R2 bucket and cleans up those artifacts after workspace deletion. The Worker renders public HTML and caches it with the Cache API.

---

## 🧰 Tech stack

|     | Layer         | Technology                                                                 |
| --- | ------------- | -------------------------------------------------------------------------- |
| 🖥️  | Frontend      | React, TanStack Router, TanStack Query, Tailwind CSS, Vite, Zustand, Dexie |
| ✍️  | Editor        | Tiptap / ProseMirror with a custom extension set                           |
| 🎨  | Canvas        | Excalidraw + Yjs                                                           |
| 🔄  | Collaboration | Yjs, y-partyserver, y-indexeddb, y-protocols                               |
| ⚙️  | API runtime   | Cloudflare Workers + Hono                                                  |
| 💾  | Storage       | D1 (Drizzle ORM), Durable Objects with SQLite, R2, Cache API               |
| 📨  | Async work    | Cloudflare Queues — search indexing, Sites generation and cleanup          |
| 🔐  | Auth          | tessera OIDC identity with local JWT sessions via `jose`                   |
| 🔍  | Search        | SQLite FTS5 inside per-workspace Durable Objects                           |
| 🧠  | AI            | Workers AI by default, JSON summaries and SSE for interactive writing      |
| 🚦  | Rate limiting | Native Cloudflare rate-limit bindings (`RL_AUTH`, `RL_API`, `RL_AI`)       |
| ✅  | Validation    | Zod, strict TypeScript end-to-end                                          |

---

## ⚡ Quick start

Use the Node.js version in [`.nvmrc`](.nvmrc).

```bash
npm ci --ignore-scripts
npm run types:generate
cp .dev.vars.example .dev.vars
```

Configure the tessera issuer and client credentials in `.dev.vars` for local development.

```bash
npm run db:migrate:local
npm run dev
```

`npm run dev` generates emoji data and starts Vite with the Cloudflare integration. On first verified tessera sign-in, bland creates the user, default workspace, and owner membership from the stable tessera `sub`.

---

## 📜 Common scripts

| Command                    | What it does                                                     |
| -------------------------- | ---------------------------------------------------------------- |
| `npm run dev`              | Start the local Vite dev server with Cloudflare Vite integration |
| `npm run build`            | Production app, Worker, service worker, and Sites asset builds   |
| `npm run types:generate`   | Generate Worker binding types for TypeScript                     |
| `npm run typecheck`        | Full TypeScript check (app + tests)                              |
| `npm run lint`             | ESLint over source, tests, scripts, and Vite config              |
| `npm test`                 | Vitest unit, DOM, and Worker runtime tests                       |
| `npm run test:e2e`         | Playwright browser tests                                         |
| `npm run db:generate`      | Regenerate Drizzle migrations for D1 and both DOs                |
| `npm run db:migrate:local` | Apply D1 migrations against the local dev database               |
| `npm run deploy`           | Remote D1 migrate, production build, `wrangler deploy`           |
| `npm run format`           | Prettier formatting                                              |

---

## 📁 Project structure

```
src/
  client/           🖥️  React SPA (components, editor, canvas, stores, routes)
    sites/               Browser islands for published Sites
  worker/           ⚙️  Cloudflare Worker
    routes/              Hono HTTP handlers (auth, OIDC, pages, shares, uploads, Sites, ...)
    durable-objects/     DocSync (per-page) and WorkspaceIndexer (per-workspace)
    queues/              Search indexing, Sites page JSON, covers, and cleanup
    middleware/          Auth and rate limiting
    db/                  Drizzle schemas — D1 + both DO-local SQLite schemas
    lib/                 Reusable worker helpers (auth, origins, page access)
    sites/               Public Sites dispatch, rendering, caching, and asset gates
  shared/           📝  Client/worker contracts (types, doc messages)
    sites/               Published Sites schemas and entrypoint metadata
  sites/            🌐  Worker-safe static renderer for published Sites
  lib/              🔧  Shared utilities used across client and worker
drizzle/            📦  Generated migrations for D1, DocSync, WorkspaceIndexer
docs/               📖  ADRs, specs, and design notes
tests/              ⚡  Vitest + Playwright e2e
scripts/            🛠️  Repo utility scripts (emoji data generation, icon generation)
```

---

## 🚢 Deploying

```bash
npx wrangler login
npm run deploy
```

`npm run deploy` applies remote D1 migrations first, then builds and deploys the Worker.

First time deploying to a fresh Cloudflare account? See [OPERATOR.md](OPERATOR.md) for the full first-time setup (creating bindings, setting secrets, registering tessera redirect URIs, attaching custom domains, and bootstrapping the first tessera user) and the runbook for incidents and rollback.

Upgrading a password-era deployment? Read [MIGRATION-OIDC.md](MIGRATION-OIDC.md) before deploying latest `main`.

---

## 🤝 Contributing

The codebase is strict TypeScript throughout, with a clear `client` / `worker` / `shared` / `lib` split. Before you dive in:

- [AGENTS.md](AGENTS.md) — change guidelines, naming rules, invariants, and existing helpers to reuse
- [docs/bland-production-spec.md](docs/bland-production-spec.md) — historical product and architecture reference
- [OPERATOR.md](OPERATOR.md) — deployment, observability, and incident runbooks

```bash
npm run types:generate
npm run typecheck
npm run lint
npm test
```

---

## 📄 License

[MIT](LICENSE) — Rachel Chen, 2026
