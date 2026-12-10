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

## D7. Opaque server-side sessions, not JWTs
- **Chosen:** a 256-bit random token in an `HttpOnly; SameSite=Lax` cookie. Only its sha256 is stored in `sessions`.
  - Logout deletes the row, so a copied cookie stops working immediately. This is tested.
  - Sliding expiry: 7 days, refreshed at most once an hour.
- **Rejected:** JWTs. They can't be revoked without a denylist, which is a session table anyway, and they tempt putting claims in the browser.

## D8. Password handling
- **Chosen:** argon2id with OWASP's baseline (19 MiB, t=2, p=1). The only rule is length: 10–256 characters. The cap stops hash-DoS.
- **Unknown emails:** login still runs a dummy argon2 verify and returns the same 401 body, so neither timing nor message reveals whether an account exists.
- **Accepted trade-off:** signup returns 409 "email already exists". That does reveal account existence, but hiding it requires an email-verification flow, which is out of scope. Signup is rate-limited per IP.

## D9. CSRF and CORS
- **Chosen:**
  - `SameSite=Lax` cookies.
  - A required `X-Requested-With` header on every non-GET request. A custom header forces a CORS preflight, which only `WEB_ORIGIN` passes.
  - An `Origin` check: a foreign Origin gets 403.
- **Rejected:** a synchronizer-token CSRF scheme. It adds state and a round trip for no extra protection given the three layers above.

## D10. Rate limits use an in-memory store
- **Chosen:** `express-rate-limit` with in-memory counters.
  - Login is limited per IP (50/15 min) **and per email** (10/15 min), which slows guessing against one account even from many IPs.
  - Signup is limited per IP (20/hour). All limits are configurable via env.
- **Known limitation:**
  - Counters reset on restart and aren't shared between instances. Fine for a single API container; a multi-instance deploy needs a Redis or Postgres store.
  - Under Docker Desktop, every request appears to come from the Docker gateway IP, so per-IP limits act as global limits locally. That's why the defaults are generous.
