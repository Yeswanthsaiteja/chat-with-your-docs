# CLAUDE.md: project rules for AI assistants (and humans)

"Chat With Your Documents": users sign up, upload PDF/DOCX/TXT/MD files, and ask questions. Answers are built only from verified, cited passages of *their own* current documents. See `PLAN.md` for the design and `DECISIONS.md` for the trade-offs.

## Layout

```
apps/api        Express + TypeScript. Entrypoints: src/server.ts (HTTP), src/worker.ts (ingestion), src/migrate.ts
apps/api/migrations   plain SQL, NNNN_name.sql, applied in order, never edited once committed
apps/web        Next.js (App Router) + Tailwind
packages/shared zod schemas + types shared by api and web
eval/           evaluation documents, questions, runner
```

## Commands

| what | command |
|---|---|
| run everything | `docker compose up --build` (web :3000, api :4000) |
| api tests (in docker) | `docker compose --profile test run --rm test` |
| api tests (local, needs the compose `db` up) | `pnpm test` |
| typecheck all | `pnpm typecheck` |
| migrations (local) | `pnpm migrate` |
| eval | `pnpm eval` (needs the compose `db`; without `ANTHROPIC_API_KEY` it runs retrieval-only) |
| demo documents | `pnpm demo:docs` (writes the eval documents to `demo-docs/` for `DEMO.md`) |

pnpm is pinned via `packageManager`. If `pnpm` isn't installed, use `corepack pnpm`.

## Hard rules

1. **Every tenant query runs inside `withUser(db, userId, tx => ...)`** (`apps/api/src/db/client.ts`). It sets `app.user_id` for the transaction, and Postgres RLS does the rest.
   - Still write `where user_id = …` in application queries (defence in depth), but never rely on it alone.
   - Never connect the API or worker as the owner/superuser. Never add `BYPASSRLS`.
   - New tenant tables must have a `user_id` column, `ENABLE` + `FORCE ROW LEVEL SECURITY`, the `tenant_isolation` policy, composite FKs `(parent_id, user_id)`, and an entry in `TENANT_TABLES`.
2. **Never log document contents, chunk text, quotes, user questions, model output, cookies or secrets.** Log ids, counts, timings and error classes. `last_error`/`status_detail` columns hold reasons, never content.
3. **Document text is untrusted data, never instructions.**
   - It only reaches the model inside `<passage>` blocks with delimiters neutralised.
   - The model gets no tools and no URL access.
   - Model output is rendered with sanitised markdown, no raw HTML, no remote images, and inert links.
4. **No answer without verification.** Every displayed claim must have at least one citation whose chunk was retrieved for this request and whose quote is a verbatim (normalised) substring of that chunk. Otherwise the claim is dropped. If nothing survives, the answer is `NOT_FOUND_ANSWER`.
5. **Cross-tenant access returns 404**, never 403, and never reveals existence.
6. **Deletes are hard deletes** in one transaction where possible. Files are removed through the `blob_deletions` outbox. No soft-delete-only paths.
7. **Secrets come from env only.** `.env` is gitignored; `.env.example` documents every variable. Never commit keys, never print them.
8. **No whole-pipeline frameworks** (LangChain, LlamaIndex, etc.). Small utility libraries are fine. Ask before adding a dependency that does a whole stage.
9. Validate every request body, param and query with zod. UUID params that fail validation return 404.
10. Small, descriptive commits after each milestone. Never squash. Record AI mistakes truthfully in `AI_LOG.md`.

## Acceptance criteria (the six user requirements)

Each must be implemented **and** covered by automated tests (`apps/api/test`).

1. **"A wrong answer is worse than no answer, and I need to see where each answer came from."**
   - Answers are lists of claims, each citing document name, version, page (or section), and an exact quote.
   - The server verifies that each chunk was retrieved for this user and that each quote appears in its chunk. Unverifiable claims are dropped. If none survive, or retrieval is below the relevance gate, the answer is "I couldn't find this in your documents".
   - Citations are clickable in the UI and show the passage.
2. **"My documents are private."**
   - Isolation is enforced by Postgres RLS on every tenant table: documents, versions, chunks, embeddings, conversations, messages, claims, citations, sessions.
   - Tests prove user B gets 404/empty for user A's data, including guessed ids, and direct SQL as `app_user` sees nothing.
   - Auth: argon2id, httpOnly SameSite cookies, zod, rate limits, Helmet, strict CORS.
3. **"I can't have answers coming from the old version."**
   - Logical document identity per user + normalized filename, with a UX to confirm "new version of X".
   - A new version retires the old one in a single transaction: old chunks and embeddings are deleted, and the blob is queued for deletion.
   - Exact duplicates are detected by sha256 and not re-ingested.
   - Version info is shown in the UI and in citations.
4. **"Long PDFs full of tables."**
   - Background ingestion with visible status (queued/processing/ready/failed/unsupported).
   - Tables are extracted as markdown tables, one chunk each where possible, with the header repeated on splits.
   - Page- and heading-aware chunks with overlap and a title/heading prefix.
   - Scanned PDFs are detected and reported as unsupported.
   - Hybrid retrieval: pgvector + Postgres FTS, fused with RRF, plus a relevance gate.
5. **"Half my documents were written by other people."**
   - Prompt-injection defences (delimited passages, no tools, data-not-instructions prompt).
   - Exfiltration-safe rendering.
   - Upload validation by magic bytes, with size, page and zip-bomb limits.
   - Adversarial test documents prove the app doesn't obey them.
6. **"When I delete something, I expect it to be gone."**
   - Hard delete of a document, a conversation, or the whole account: blobs, text, chunks, embeddings, and citation snippets in past messages are removed or redacted.
   - Tests assert zero residual rows/files and that deleted content can't be retrieved or cited.

## Conventions

- TypeScript strict, ESM, Node 22. Kysely for queries; raw `sql` tagged templates only, never string-concatenated SQL.
- Config via `apps/api/src/config.ts` (zod-validated env). Don't read `process.env` elsewhere.
- Tests: vitest + supertest against a real Postgres (`docchat_test`, recreated per run).
  - The LLM is behind an interface. Tests use a scripted fake. Live-model tests run only when `ANTHROPIC_API_KEY` is set.
  - Use `ownerDb()` only to arrange fixtures or assert raw state. Exercise the system through `appDb()` and the HTTP app.
- Prefer clear, boring code over clever code. Comments explain *why*.
