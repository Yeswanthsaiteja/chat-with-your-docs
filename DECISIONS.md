# DECISIONS

Each trade-off, what was chosen, and the alternatives rejected. Newest last.

## D1. Monorepo with pnpm workspaces; one api package with three entrypoints
- **Chosen:** `apps/api` builds `server`, `worker` and `migrate` from one codebase and one Docker image. `packages/shared` holds zod contracts.
- **Rejected:**
  - A separate worker package: it would duplicate the db, parsing and embedding code.
  - Turborepo/Nx: not needed at this size.

## D2. Kysely + plain SQL migrations (no ORM)
- **Chosen:** hand-written `.sql` migrations (RLS policies, generated tsvector columns, HNSW indexes and SECURITY DEFINER functions are all easiest to express in SQL), a ~100-line runner with checksums and an advisory lock, and Kysely for typed queries.
- **Rejected:**
  - Prisma: weak support for RLS session variables, pgvector and generated columns.
  - Drizzle migrations: a fine option, but generated migrations hide the security-critical SQL I want reviewers to read.

## D3. Tenant isolation enforced by Postgres RLS, not only by handlers
- **Chosen:**
  - The runtime connects as `app_user` (not owner, no BYPASSRLS). Every tenant table has `ENABLE` + `FORCE ROW LEVEL SECURITY` and a policy `user_id = app_current_user_id()`.
  - `withUser()` sets `app.user_id` with `set_config(..., true)`, which is transaction-local, so it can't leak across pooled connections. A missing context means zero rows, not all rows.
  - Composite FKs `(parent_id, user_id)` stop a child row from referencing another tenant's parent.
- **Rejected:**
  - Handler-level `WHERE user_id` only: one forgotten clause is a breach.
  - Schema-per-tenant: heavy migrations and pooling for no added benefit here.
- **Cost:**
  - Login and session lookup must run before the user is known. They go through three narrow SECURITY DEFINER functions that return the minimum needed.
  - `ingestion_jobs` and `blob_deletions` have no RLS, because the worker claims jobs across users. They contain only ids, status and blob keys, never content.

## D4. One live version per document, enforced by a partial unique index
- **Chosen:**
  - `UNIQUE (document_id) WHERE retired_at IS NULL`, so two concurrent uploads can't both become current.
  - Duplicate detection is `UNIQUE (user_id, sha256) WHERE retired_at IS NULL`, so re-uploading an *old* version's bytes after a newer one is allowed and becomes a new version.
- **Rejected:** a `documents.current_version_id` pointer. It is a circular FK and easy to leave inconsistent.
- **Open choice (defaulted):** the old version is retired and purged **at upload time**, in the same transaction that queues the new one, rather than when the new one finishes processing. Stale answers are impossible. The cost is that the document is unanswerable while v2 processes, or if v2 fails.

## D5. The browser calls the API directly (CORS + credentials), not through a Next.js proxy
- **Chosen:** `NEXT_PUBLIC_API_URL` and CORS that allows exactly `WEB_ORIGIN`. localhost:3000 and :4000 are same-site, so `SameSite=Lax` cookies work.
- **Rejected:** Next rewrites/route-handler proxy. It is simpler for cookies, but it may buffer SSE, and it adds a hop that hides the strict-CORS requirement.

## D6. Dev-only DB passwords as compose defaults
- **Chosen:** compose falls back to obviously named dev passwords (`postgres_dev_password`), so `docker compose up` works with only `ANTHROPIC_API_KEY` set. Ports are bound to 127.0.0.1. `.env.example` says to override them anywhere else.
- **Rejected:** requiring the reviewer to invent DB passwords before first run.
