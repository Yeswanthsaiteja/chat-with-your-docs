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

## D11. Upload validation: our own sniffing, not a file-type library
- **Chosen:** a ~120-line `sniff.ts` for exactly four types. The extension must match the bytes, and the browser's MIME type is ignored.
  - PDF: needs `%PDF-` within the first 1 KB.
  - DOCX: must be a zip with `[Content_Types].xml` and `word/document.xml`, checked by reading **only the central directory** (yauzl), so nothing is inflated at upload time. Zip-bomb limits: entry count, total declared size, and the per-entry compression ratio for large entries. Encrypted archives are rejected.
  - TXT/MD: strict UTF-8 decode, no NUL bytes, no known binary signatures.
- **Rejected:** the `file-type` package. It detects hundreds of formats but can't say "is this a Word document and not some other zip", and it doesn't validate text encodings.
- **Known gap:** declared zip sizes can lie. The DOCX parser (milestone d) must also cap how much it actually inflates.

## D12. Streaming upload; blob first, rows second
- **Chosen:**
  - busboy streams to a temp file on the blob volume while hashing it. Memory stays flat, and a too-large upload is refused early from Content-Length and again while streaming.
  - The blob is then `rename`d into place, and only then are the document, version and job rows committed in one transaction. A worker can therefore never claim a job whose file is missing.
  - If the transaction fails, the blob is deleted right away.
- **Rejected:** rows first, blob after commit. A crash in between leaves a job pointing at nothing.
- **Accepted risk:** a crash between rename and commit leaves an orphan file with no rows (harmless, invisible). A sweeper could reconcile this; it's not built.

## D13. Duplicate detection is per user and only against live versions
- **Chosen:** the same bytes uploaded again by the same user return the existing document (200, `duplicate`) without creating rows or a job.
  - Another user uploading identical bytes is unaffected: cross-user dedup would leak "someone has this file". This is tested.
  - Re-uploading an *old*, retired version's bytes is allowed and becomes a new version.

## D14. Queue mechanics
- **Chosen:**
  - `FOR UPDATE SKIP LOCKED` claim, at most 3 attempts with quadratic backoff, and stale-lock reclaim (default 15 min), with a heartbeat on each progress update.
  - Processors throw `PermanentJobError` for things retrying can't fix (scanned or corrupt files). Its message is user-facing and goes to `status_detail`.
  - Every other error stores only its **class name** in `last_error`, because parser messages can quote document text.
  - Polling (1 s) instead of LISTEN/NOTIFY: simpler, and good enough for one worker.

## D15. Table detection from text geometry (no ruling lines, no ML)

pdfjs gives positioned text runs and no table structure. Lines are grouped by baseline and split into cells at gaps wider than 0.9 em. A **table** is a run of lines whose cells leave the same vertical strips of whitespace (gutters) empty in every line. With only two multi-cell lines, the gutter must be at least 2.5 em, because a narrow gap shared by two lines can occur by chance in loose prose. Supporting rules:
- Lines with text only in later columns continue the previous row (wrapped cells).
- Tables that continue on the next page with the same column count are merged, and a repeated header row is dropped.
- Two long segments either side of the page centre are read as two-column prose, not as a 2-column table.

*Alternatives:* Camelot/Tabula need Python or Java and ruling lines. ML layout models are heavy and slow on CPU. *Trade-off:* tables without clear gutters (very dense, or cells that touch) come out as prose. The cell text is still searchable and quotable; only the grid is lost.

## D16. Running headers/footers are removed by repetition

A line in the top or bottom 8% of the page is removed when its digit-normalised text repeats on at least half the pages (and at least 3). Bare page numbers in the margins are also removed. Lines with 3 or more cells are kept, because a table header repeated at the top of every page looks exactly like a running header. Without this exception it would be stripped, and the cross-page merge handles that header instead.

## D17. Chunks: content is verbatim, the prefix lives only in embed_text

`content` is exactly the document text, because quotes are verified against it. `embed_text` = `Document: name (vN)\nSection: A > B\n\n` + content, and it is what gets embedded and full-text indexed.
- **Packing:** about 350 tokens per chunk with about 50 tokens of overlap. No overlap across headings, and sections never share a chunk.
- **Tables:** a table is always its own chunk. A preceding "Table N: …" caption moves into it. A table that is too big is split by rows, and every part repeats the header row and the caption.
- **Pages:** `page_spans` maps character offsets to pages, so a quote can cite its exact page even in a chunk that crosses a page break.

The token count is an estimate until the embedding tokenizer lands in (e).

## D18. Parsing runs in a resource-limited worker thread

Untrusted files are parsed in a `worker_thread` with a heap cap (1 GB) and a wall-clock timeout (300 s). Hitting either limit marks the document failed, without a retry, and the worker process survives. Only `UnprocessableDocument` messages, which we write ourselves, cross back to the user. Other errors cross only as a class name, because parser messages may quote document text. pdfjs is run with XFA off and font loading disabled, and we never render.

*Not done:* a separate OS process with seccomp, or a container per job. That is stronger isolation, but too much for v1; it is in the README risks.
