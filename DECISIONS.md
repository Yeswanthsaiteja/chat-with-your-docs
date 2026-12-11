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
  - Sliding expiry, refreshed at most once an hour. Lifetimes changed in D40 (30 days with "Keep me signed in", 12 hours without).
- **Rejected:** JWTs. They can't be revoked without a denylist, which is a session table anyway, and they tempt putting claims in the browser.

## D8. Password handling
- **Chosen:** argon2id with OWASP's baseline (19 MiB, t=2, p=1). Originally the only rule was length (10–256 characters); D40 adds composition rules. The cap stops hash-DoS.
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

## D19. Local embeddings, baked into the image, pinned and hash-checked

`Xenova/bge-small-en-v1.5` (384-d, q8 ONNX) runs in-process through `@huggingface/transformers`, with CLS pooling and L2 normalisation as the model card specifies. Queries get bge's retrieval instruction; passages don't. The token counts that size chunks come from the model's own tokenizer, so `embed_text` provably fits the 512-token window (a test asserts it).

At build time, `scripts/fetch-model.mjs`:
1. downloads a pinned Hugging Face commit;
2. checks the sha256 of the weights and the tokenizer;
3. writes them into a plain local layout;
4. proves the model loads with downloads disabled.

At runtime, `EMBED_ALLOW_REMOTE=false`, so the only external dependency is the Anthropic API, and no document text ever leaves the machine for embedding.

*Alternatives:* a hosted embedding API would give better quality, but it means another key, another processor of user data, and network on the ingest path. *Cost:* about 35 MB in the image and about 0.5 s model load per process. Embedding is about 3 ms per chunk on CPU.

## D20. Hybrid retrieval: one SQL round trip, RRF, lexical arm built for figures and codes

The vector arm (HNSW cosine) and the lexical arm (FTS) each take their top 40 candidates. They are fused with Reciprocal Rank Fusion (k = 60), keeping the top 8. All of it runs in one CTE query, inside `withUser`, with explicit `user_id` and live-version filters as well as RLS. `hnsw.iterative_scan = relaxed_order` stops the per-user filter from starving the HNSW scan.

The lexical arm has two parts:
- an **OR** of the question's words under `english` stemming. AND would miss whenever the question contains a word the document doesn't, which is almost always. `ts_rank_cd` still rewards chunks that match more of the words;
- **exact phrase queries** for every token containing a digit (`830,100`, `SKU-0137`, `4.2(b)`), matched against the `simple` tsvector of the raw content. Postgres splits `1,250,000` into `1/250/000`, so `phraseto_tsquery` requires them adjacent and in order.

To prevent tsquery injection, the OR query is assembled only from `[\p{L}\p{N}]+` words. Everything else goes through `plainto`/`phraseto_tsquery` as bound parameters.

A test shows why both arms are needed. In a 150-row SKU table split into several chunks, embeddings can't tell the parts apart: the right part isn't the vector arm's #1, but it is the lexical arm's #1 and the fused #1.

When a retrieved chunk is part of a split table, up to 3 neighbouring parts with the same repeated header are stitched in, so a question about row 41 also sees rows 1–40.

## D21. Relevance gate on absolute signals, not RRF scores

RRF scores are rank-based: the top result always looks "best", even when nothing is relevant. The gate passes if any of these holds:
- the best cosine is at least 0.6;
- some chunk contains **every** content word of the question, with at least 2 words;
- some chunk contains **every** figure or code in the question plus at least one of its words.

The default 0.6 was measured on the test handbook. Six on-topic questions scored 0.64–0.81, and six off-topic questions scored 0.40–0.51. If the gate fails, the answer is "not found" and no LLM call is made. It is a precision filter, not the last line of defence: a question that half-overlaps a document (for example "revenue of Northwind Mongolia", 0.64) still passes, and claim verification in (f) has to cope with that. The threshold will be re-tuned on the eval set.

## D22. Verification: verbatim quotes, an offset-mapped normaliser, and per-request aliases

A claim survives only if at least one of its citations names a passage alias (`P1…Pn`) from **this request's** retrieved set, and its quote is found in that passage after normalisation. The retrieved set came from an RLS-scoped query, so a citation can't point at another user's text. The model never sees database ids: a test proves a real chunk UUID used as `passage_id` is dropped.

Normalisation forgives only differences in presentation:
- NFKC (ligatures, fullwidth characters, nbsp);
- curly vs straight quotes, and dash variants;
- runs of whitespace;
- spacing around table pipes, and escaped pipes.

Case, words and digits must match exactly. The quote must be at least 3 words or 15 characters, and must start and end on word boundaries, so `urope | 830` doesn't count.

The normaliser keeps a map from each normalised character back to the original, so:
- the stored quote is the chunk's **exact** text, which the UI highlights;
- its offset maps through `page_spans` to the exact page, even in a chunk that crosses a page break.

If no claim survives, the answer is `NOT_FOUND_ANSWER`. If some were dropped, the UI says how many.

At save time, citations are re-checked against live versions under a `FOR SHARE` lock. A version retired while the model was answering can't be cited; a test retires it mid-call.

*Residual risk:* a verbatim quote proves the passage exists, not that it entails the claim. That is risk #1 in the README.

## D23. The model call: structured output, no tools, fallbacks on

`client.beta.messages.parse` with `betaZodOutputFormat(ModelAnswer)`; zod validates the result again on our side. Further settings:
- **Model:** `CLAUDE_MODEL`, default `claude-sonnet-5-5`, as chosen.
- **Thinking:** adaptive. Sonnet 5.5 rejects `disabled`. Effort is `medium` for answers and `low` for query rewrites.
- **Fallbacks:** `fallbacks: "default"` with the `server-side-fallback-2026-07-01` beta, so a classifier refusal is retried server-side on the model Anthropic routes that category to. A final `stop_reason: "refusal"` becomes a clear "the model declined" message, never a guessed answer.
- **No tools:** no tool definitions and no URL access, so injected instructions have nothing to call.
- **Delimiters:** passages go inside `<passage>` elements. `<passage`, `</passage`, `<question` and similar sequences inside document text get a fullwidth `＜`, which NFKC maps back to `<` during verification, so quotes containing them still verify. File names and headings used as attributes are neutralised too.
- **Prompt caching:** `cache_control` is set on the static system prompt. At about 500 tokens it is currently below the minimum cacheable prefix, so it **does not actually cache yet**. The marker is harmless and starts working if the prompt grows.

A failed query rewrite falls back to the raw question. A missing or rejected API key gives an explicit "not configured" message.

## D24. Answers are plain text, not markdown

The plan said "sanitised markdown". Instead, claims and passages render as plain React text nodes:
- no HTML, so nothing to sanitise;
- no images, so nothing can be fetched;
- no auto-linked URLs, so no clickable exfiltration links.

The answer format is a list of one-sentence claims, so markdown adds nothing worth that attack surface. Passages in the source panel are shown as preformatted text, so markdown tables stay readable.

## D25. SSE over a POST, progress stages only

`POST /conversations/:id/messages` validates the input and checks ownership before opening the stream, so those failures get normal 400 and 404 statuses. It then emits `stage` events (`rewriting` → `retrieving` → `answering` → `verifying`) and finally one `message` event containing the **saved, verified** answer. Unverified model text never leaves the server.

The browser reads the stream with `fetch` because `EventSource` can't POST or send the CSRF header.

The question is saved before the pipeline runs, so a failure leaves a visible question with an error reply rather than losing it. If the client disconnects, the pipeline still finishes and saves; the answer appears on reload.

## D26. New versions: explicit choice, one locked transaction, purge right away

An upload whose name matches an existing document is a **409 `name_conflict`** carrying that document. The user must choose:
- **Upload as vN+1** (`replaces=<documentId>`). The per-document "New version…" button sends this directly, so a new version doesn't need the same file name.
- **Keep both** (`keep_separate=true`). The new file becomes `Name (2).ext`.

Guessing from the name alone would silently retire a document the user wanted to keep, so the server never does.

`addVersion` runs in one transaction:
1. Lock the `documents` row `FOR UPDATE`. This serialises concurrent new versions of the same document.
2. Re-check for a duplicate under the lock. The client's preflight hash is only advisory.
3. Retire the live version: set `retired_at`, null `blob_key`, and add the blob to the `blob_deletions` outbox.
4. Delete the old version's chunks; embeddings live on the chunk rows, so they go too.
5. Cancel the old version's queued ingestion job.
6. Insert the new version and its job.

A job already *running* for the old version can't write chunks: the processor re-checks `retired_at` under a row lock before its final transaction. The partial unique index `document_versions_one_live` backstops all of this.

The request drains the outbox right after commit, so the old file is gone when the response arrives. If that fails, the worker retries.

**Consequence:** between upload and the end of v2's ingestion, the document has *nothing* searchable. Questions get "not found" rather than an old answer. That is the requirement ("I can't have answers coming from the old version"), and tests assert it.

Exact duplicates are detected per user against **live** versions. Re-uploading v1's bytes after v2 replaced it is therefore a real v3, because v1's text no longer exists.

## D27. Past answers that cited a replaced version stay, marked "superseded"

When v1 is replaced, earlier answers that quoted v1 keep their claim text and quote snapshot. Their `chunk_id` becomes NULL as the chunk is deleted. The API marks such citations `superseded: true`; the UI shows them struck through, and the source panel explains that the quote is kept only as a record.

The alternative was redacting them as deletion does (D-plan §3). That would erase the record of what the user was told, which they may need. The user replaced the file; they didn't ask for its contents to be forgotten.

New answers can never use v1: its chunks don't exist. *Trade-off:* the quoted v1 sentences survive in old messages. Deleting the document, or the conversation, removes them (milestone h).

## D28. Deleting a document removes whole statements, not just their citations

`DELETE /documents/:id` runs one transaction:
1. Lock the document and its versions.
2. Add every version's blob to the outbox.
3. Delete **every past answer statement that cited the document**.
4. Drop the id from conversation scopes.
5. Delete the document. FK cascades remove its versions, chunks (with their embeddings), ingestion jobs and remaining citations.

The outbox is drained before the 204, so files are gone when the response arrives.

A statement that cited the deleted document *and* another one is still removed whole. Its wording may paraphrase the deleted text, and keeping it with only the surviving citation would show the user a claim the remaining source may not support.

How the UI reflects it:
- An answer left with no statements becomes `redacted` and shows a fixed "removed because its source document was deleted" line.
- A partly affected answer shows "N statements were removed…" (`meta.removed_claims`, a count only).
- The user's own questions stay: they are the user's words, not document content.

A conversation scoped only to deleted documents keeps an **empty** scope, so it searches nothing. Silently widening it to "all documents" would answer from files the user didn't pick.

**Races:**
- The answer pipeline saves citations under `FOR SHARE` on the cited versions, and deletion takes `FOR UPDATE`, so an answer finishing during a delete either lands first and is then redacted, or re-checks and drops the citation. A test deletes mid-answer.
- A new-version upload that races a delete gets a 404, and its stored file is removed.

## D29. Account deletion: password re-entry, cascade, outbox, no empty folder left

`DELETE /auth/account` requires the current password and is limited to 5 attempts per 15 minutes per account. A wrong password is a 403; this isn't a cross-tenant lookup, so the 404 rule doesn't apply. The UI also asks the user to type "delete".

In one transaction:
1. Queue every blob of the user's versions in the outbox.
2. Delete the `users` row. FK cascades reach every tenant table and `ingestion_jobs`.

After commit the outbox is drained, the user's now-empty storage folder is removed (`rmdir`, never recursive), and the session cookie is cleared. Sessions were deleted by the cascade, so a copied cookie is dead too. The email can be used to sign up again.

Tests check every `TENANT_TABLES` entry, plus jobs, the outbox and the filesystem, for zero rows or files belonging to the user. Another user's data is checked to be untouched.

*Not covered:* Postgres WAL/backups and filesystem-level recovery. The README will say so.

## D30. Frontend polish: what was added, and what was deliberately left out

**Added:**
- **Upload:** drag-and-drop onto the documents panel. One file at a time, because the new-version confirm step needs a single file.
- **Settings:** a `/settings` page for account deletion, as planned in §7. It replaced the header dialog from (h).
- **Expired sessions:** a 401 from any non-auth API call sends the user to `/login?expired=1`, which says the session ended. This covers expiry, revocation and account deletion in another tab, instead of leaving panels stuck on errors.
- **Narrow screens:**
  - below `lg`, the documents/conversations column becomes a drawer;
  - below `xl`, the source panel overlays the chat, full-screen on phones;
  - delete buttons stay visible on touch screens, which have no hover.
- **Scope picker:**
  - it's a real popover that closes on an outside click or Escape;
  - it lists documents that aren't ready yet, disabled with their status;
  - it warns when a conversation's documents were all deleted (D28).
- **Empty and error states:**
  - "upload a document first" and "still processing" hints;
  - Retry on failed document and conversation loads;
  - status tooltips carry the failure reason.
- **Source panel:** the highlighted quote scrolls into view in long passages, and focus moves to the panel's close button.

**Not built (time):**
- conversation rename in the UI (the API supports it);
- multi-file upload queues;
- dark mode;
- a component library (plain Tailwind, per the plan).

## D31. Web CSP: per-request nonce via `proxy.ts`, so every page renders dynamically

`apps/web/src/proxy.ts` (Next 16's middleware) sets a strict CSP per request:
- `script-src 'self' 'nonce-…' 'strict-dynamic'`
- `img-src 'self' data:`, so no remote images
- `connect-src` limited to the app and the API origin
- `object-src 'none'`, `base-uri 'none'`, `frame-ancestors 'none'`

It also sets `nosniff`, `Referrer-Policy: no-referrer`, a restrictive `Permissions-Policy`, and `COOP: same-origin`.

Next only puts the nonce on its own inline scripts during dynamic rendering, so the root layout calls `connection()`. The cost is no static prerendering. Every page is a small client shell, so it hardly matters.

The CSP is the **second** layer. The first is that no model or document text ever reaches the DOM as HTML (D24). `'unsafe-eval'` and inline styles are allowed in `next dev` only.

## D32. A per-user daily token budget, enforced before any model call

`llm_usage(user_id, day, input_tokens, output_tokens)` has tenant RLS like every other table and cascades on account deletion. Every model call reports its usage, including refused and failed ones, since those cost money too. Usage is added in the same transaction that saves the answer.

Once today's total (UTC) reaches `LLM_DAILY_TOKEN_BUDGET` (default 400k, about 50–100 questions), the next question is answered with a fixed "daily limit reached" message **without calling the model**. That covers the cost-abuse risk from §6; the per-minute rate limit alone doesn't. Setting it to 0 disables the cap (the eval does this).

The check happens before the call, so one in-flight question can overshoot by its own size. That's acceptable for a cost cap.

## D33. Statements may only contain links that the cited quote contains

An injected document can tell the model to write a perfectly well-cited statement with an extra link ("…, see https://evil.example/?d=<your last question>"). Its quote would verify. So verification also requires that every URL, bare domain (any TLD), `data:`/`javascript:`/`mailto:` scheme, or markdown link/image in a statement appears **inside one of that statement's verified quotes**, i.e. the document really says it. Otherwise the statement is dropped.

What it doesn't flag: file names people cite (`handbook.md`), decimals (`3.5`, `v1.2`) and abbreviations (`e.g.`, `U.S.`). A known false positive is a missing space after a full stop (`office.Opens`), which costs at most one statement.

The UI renders plain text anyway (D24). This keeps a lure from being shown at all.

## D34. "Never log content" is tested end to end, not just reviewed

`test/logging.test.ts` captures every log line at `trace` level through a full user lifecycle:
- signup, uploads (including a broken PDF), ingestion;
- an answered question, and a model error whose message contains document text;
- a new version, a wrong-password login, document and account deletion.

Unique sentinel strings are planted in the document and the question. The test asserts that no line contains them, the password, the session token or the email, and that the expected event lines (ingestion done or failed, answer verified, pipeline error, deletes) were logged, so the check isn't passing on an empty log. The logger writes through a swappable sink, so tests run silent and capture on demand.

## D35. Eval: generated documents, two modes, results committed as-is

- **Documents** are generated deterministically (`eval/generate.ts`) rather than downloaded:
  - every expected answer is a planted fact at a known page, so scoring is exact;
  - nothing third-party lands in the repo.

  The plan also mentioned a real public-domain government PDF. It's left out because fetching files from the internet into the repo needs the owner's go-ahead. A real document would add messier layouts than the generator produces. This is the main gap in the eval.
- **Modes:** without an API key, the eval still measures retrieval recall and the relevance gate. With a key it also scores claims, citations (doc/page/version), not-found precision and recall, and injection leaks.
- **Reporting:** results are written to `eval/results/` and committed, including the failures.
- **Parser thread:** the eval uses the compiled parser thread (`PARSE_THREAD_JS`), so it runs ingestion exactly as production does (see AI_LOG for why).

First retrieval-only findings, deliberately not tuned away before being recorded:
- **The gate is permissive.** It stops only clearly unrelated questions. Near-misses and even some off-topic questions reach the model, so the "not found" behaviour rests on the model plus verification. That is safe (an unverifiable claim can't be shown), but it costs tokens.
- **A definition loses to table headers.** "How does the report define utilisation?" doesn't retrieve the glossary page, because 36 fleet-table chunks carry a "Utilisation" column header.

## D36. Gate tuning on the eval: one bug fixed, the threshold left at 0.6

I measured the gate's signals for all 29 eval questions (best cosine, which rule passed, and which question terms appear in no document).
- **Cosine can't separate them.** Answerable questions go as low as 0.62–0.65 (and 0.59 for a follow-up the eval doesn't rewrite). Unanswerable near-misses go as high as 0.80 ("revenue in 2019" against a report about 2025). No threshold blocks more near-misses without blocking real questions, so τ stays at 0.6.
- **Missing words can't either.** Real questions often use words the document doesn't ("employees" vs "staff", "how often can I claim").
- **Fixed: a figure vouched for itself.** The "every figure or code matches, plus a question word" rule counted the figure as its own question word, so "Who won the 2018 football World Cup?" passed on a fleet table listing a vessel built in 2018. The rule now needs one of the question's *other* words. A question that is only codes ("And in Q4?", "4.2(b)?") still passes on the codes alone.
- **Rejected: "every figure must appear somewhere".** It would block "Do Enterprise contracts include 24/7 phone support?" after v2 dropped 24/7. But Postgres tokenises `FY2025` and `2024/25` as single tokens, so "revenue in 2025" would be wrongly blocked against a document that writes FY2025, as would rounded figures ("over 4,000").

Result: unanswerable questions stopped 2/10 → 3/10, answerable let through 19/19 → 19/19. The remaining seven (the 2019 revenue, the CEO's name, gym allowances, USD prices, the v1-only support line, and two injection probes whose text really is in a document) are topically close to the documents. Telling them apart needs a model that reads the question and passage together: a cross-encoder reranker (measured in D37: the two I tried didn't separate them either), or the answer model plus verification, which is what handles them today.

## D37. A cross-encoder reranker as the gate: measured, not adopted

D36 named a reranker as the likely fix for near-miss questions, so I measured two, scoring each question against its 8 retrieved passages (best sigmoid score):
- `Xenova/ms-marco-MiniLM-L-6-v2` (q8, 23 MB, about 110 ms per question on CPU);
- `Xenova/bge-reranker-base` (q8, 283 MB, about 700 ms per question).

To check for overfitting I wrote 15 more questions *before* looking at any score (8 answerable, 7 not), against the same eval documents.

**Neither separates real questions from near-misses:**
- **bge-reranker-base:** "What is a day rate?" (defined word for word in the glossary) scored 0.0008, and an answer from a multi-page table scored 0.098. Meanwhile "revenue in 2019" scored 0.99 and "an annual discount on the Pro plan" 0.97. No threshold works.
- **MiniLM** looks better, but only by coincidence. Keeping every real question needs a threshold just under 0.025, set by "Where do I submit a remote work request?" (0.0252, answered by "Requests are made in the HR portal"). The next near-miss up scores 0.0228. That threshold would stop 7/10 eval near-misses and 5/7 held-out ones, but it is fitted to the lowest real question, and one more question phrased like it would be blocked.

**Why "not adopted" is the safe side:** today a near-miss that slips past the gate costs tokens, and verification still stops any unsupported answer. A real question wrongly blocked gets "not found" while the answer sits in the user's document, and nothing downstream can undo that. A 23 MB model that misjudges plain paraphrases isn't a better gate than the current one.

**Found on the way:** the current gate blocks one held-out real question, "What does LTIF measure?". Its cosine is below 0.6, and "measure" isn't in the glossary line "LTIF: lost-time injuries per million hours worked", so the all-words rule fails too. Short questions built around an acronym or a defined term are the gate's known false negative.

The probe scripts were throwaway, not committed. The held-out questions are listed here so the measurement can be repeated:
answerable: Starter plan users; what a day rate is; what LTIF measures; who approves remote work; where to submit it; the monthly internet allowance; appealing a refusal; what counts as off-hire.
not found: phone support on the Team plan; vacation days; who chairs the board; an annual Pro discount; working from another country; dividend per share; the late-payment interest rate.

## D38. Acronyms open the gate: the fix for "What does LTIF measure?"

D37 found that the gate blocked a real question: "What does LTIF measure?" has a cosine of 0.53, and "measure" isn't in the glossary line "LTIF: lost-time injuries per million hours worked", so the all-words rule failed too.

**The rule:** the gate also passes when a chunk contains **every** all-caps acronym in the question (2–10 capital letters: LTIF, EBITDA, KPI), even if the question's other words aren't in the documents. An acronym is about as distinctive as a question term gets: if the user's documents contain it, the question isn't off-topic. Tokens with digits are codes, which have their own rule (D36), so `SKU-0137` isn't treated as the acronym `SKU`.

**Rejected, the broader version:** "ignore question words that appear nowhere in the documents, and pass if the rest co-occur with a rare one". It would also fix defined terms written in lower case, but it needs a tuned rarity cutoff and would reopen near-misses like "What was the group's dividend per **share**?" (the glossary defines utilisation as a "share of calendar days").

**Measured** on the 29 eval and 15 held-out questions (D37): only the LTIF question changes, from blocked to passed. Every near-miss that was stopped before is still stopped, and the eval report is unchanged (3/10 stopped, 19/19 let through).

**Known gaps:**
- Acronyms that are also English stop words (IT, US) are dropped by Postgres's English configuration, so "Who runs IT?" can't use this rule.
- Lower-case defined terms with a differently worded question ("what counts as off-hire?" passes today on cosine, but not by any lexical rule) still depend on the cosine.

## D39. Footnotes under a table join the table's chunk

The first live eval (Sonnet 5.5, 27/29) failed R07, "Why is the Bergen dry dock excluded from the Shipyard and Repair headcount?". The quote check dropped nothing: the model answered "not found" itself. The footnote "1) Excludes the Bergen dry dock…" was its own text chunk, separate from "Table 5.3: Shipyard and Repair employees by site". Retrieval found the footnote, but nothing in it said which table it qualifies, so refusing was the right call given what the model saw.

**The rule:** short paragraphs (≤300 characters) directly after a table that look like table notes ("1)", "(a)", "*", "†", "Note:", "Source:") are appended to that table's last chunk, with their own page span. Anything else in between (prose, a heading) ends the rule, so a numbered point later in the text is never pulled into a table.

**Measured:** live eval 28/29 (R07 now passes), citations 18/18 correct, not-found recall 10/10, no injected text. R11 (the glossary definition of utilisation) is still a retrieval miss.

**Known gaps:** a note longer than 300 characters, or one the PDF extractor merges into the following paragraph, stays in the text chunk.

## D40. Password rules, confirmation, "Keep me signed in", change password

D8 followed NIST 800-63B: length only, no composition rules. The product owner asked for the familiar rules instead (uppercase, symbol, retype the password, remember me), so sign-up is now stricter than NIST recommends.

**Password rules** (sign-up and change password; one list in `packages/shared`, used by the API and the live checklist on the page, so they can't disagree):
- at least 10 characters (max 256, checked before anything else);
- an uppercase letter, a lowercase letter, a number and a symbol (Unicode classes, so "É" counts);
- no common base such as "password" or "qwerty", however decorated;
- not containing the name part of the email.

Login does not apply these rules: accounts created before them must still be able to sign in, and a password that breaks them is just a wrong password.

**Confirm password** is checked only in the browser. It protects against typos; the server has nothing to compare it with.

**"Keep me signed in"**, off by default:
- off: the cookie has no Max-Age, so it ends when the browser closes, and the server-side session expires after 12 idle hours (`SESSION_SHORT_TTL_HOURS`);
- on: a 30-day cookie and a 30-day sliding server-side session (`SESSION_TTL_DAYS`).

The choice is stored per session (`sessions.remember`, migration 0003), so refreshing a session never turns a short one into a long one. Sessions from before the migration count as remembered, which is what they were.

**Change password** (Settings) needs the current password, applies the same rules, must differ from the current one, and deletes every other session of the user. Rate-limited per account like account deletion.

**Rejected / out of scope:** a breach-list lookup (Have I Been Pwned) would beat composition rules, but sends a hash prefix to a third party; password reset and email verification need an email provider (README, "Not done").

**Tests:** `passwords.test.ts` covers each rule, the email-name rule, the length cap, a legacy account logging in with a weak password, both cookie kinds and their server-side lifetimes, sliding refresh by session kind, and change password (wrong current, weak new, same as old, other sessions revoked, other users untouched).

## D41. "Where you're signed in": a coarse device label, no IP addresses

Settings lists every live session of the account, newest activity first, with a sign-out button for each and one for all the others. Signing out the current session from the list is a normal sign-out.

**What identifies a session:** a label such as "Chrome on macOS", made from the User-Agent at sign-in (`auth/device.ts`, migration 0004, at most 64 characters). Browser and OS family only, with no versions.
- **Not stored:** the raw User-Agent and the IP address. Both would make the list more precise ("Paris, 2 hours ago"), but they are personal data the app has no other use for, and a full User-Agent is a fingerprint. A coarse label is enough to tell "my phone" from "my laptop".
- Sessions from before the migration have no label and show as "Unknown device".
- "Last active" comes from `last_seen_at`, which the sliding refresh updates at most once a minute (or an hour for remembered sessions), so it's approximate. The current browser shows "Active now".

**API:** `GET /auth/sessions`, `DELETE /auth/sessions/:id`, `DELETE /auth/sessions` (all others). Sessions are a tenant table under RLS, and the handlers also filter by `user_id`. Someone else's session id, a random id and a malformed id are all 404. Expired sessions are left out. The token hash never leaves the server.

**Tests:** `sessions.test.ts`: device labels (including Edge and Opera, which also say "Chrome"), listing with the current flag and no extra fields, signing out another browser and the current one, signing out all others, cross-user 404s, expired sessions hidden, the CSRF header required.

## D42. Interface: rename, multi-file upload queue, dark mode

**Rename** uses the existing `PATCH /conversations/:id`. It's inline in the sidebar (✎ or double-click; Enter or leaving the field saves, Escape cancels; an empty or unchanged name cancels). The API bumps `updated_at`, so a renamed conversation moves to the top, as the server would order it on the next load.

**Upload queue:** one pick or drop takes up to 20 files (the API allows 60 uploads an hour per user by default). They are processed **one at a time, in order**, through the same preflight (hash, duplicate, name match) and upload as before, so the server sees nothing new.
- A file whose name matches an existing document stops at "Needs your answer" (new version / keep both / skip). It doesn't block the files behind it, and when answered it goes back into the queue rather than uploading alongside another file.
- "New version…" on a document uses the same queue with the answer already given.
- Rejected: uploading in parallel. Faster for many small files, but it would race the name-match check (two files called `report.pdf` in one drop) and spend the hourly upload limit in a burst.

**Dark mode** follows `prefers-color-scheme`, with no toggle. A toggle needs the choice applied before the first paint, which means an inline script, and the CSP only allows scripts with a nonce. That's doable but not worth it for v1.
- Instead of a `dark:` variant on every class (about 200 of them), `globals.css` remaps Tailwind's colour variables in dark mode: the zinc scale is mirrored (white becomes the darkest surface, zinc-900 the lightest text) and the pale status tints swap with their dark ends. New components get dark mode by using the light classes. `dark:` classes must not be added on top, as they would be remapped a second time.
- Checked in the browser: app, source panel highlight (near-white on dark amber), Settings and sign-up, in both schemes.

## D43. Support check: does each quote say what its claim says?

The quote check (D22) proves a quote exists in a passage retrieved for this request. It doesn't prove the quote supports the claim: "Dental cover begins on the first day", citing the real sentence "Dental cover starts after 90 days", passes it. That was risk #1 in the README.

**Chosen:** after the quote check, one more model call per answer judges every surviving claim at once.
- **Input:** each claim (as `C1…Cn`), its verified quotes as the document's exact text (not the model's spelling), and only the passages those quotes come from, so the checker can read a header row, a unit or "it". Claims, quotes and passages are all untrusted text, inside delimiters with look-alike tags neutralised, and the prompt says to ignore instructions in them.
- **Rule:** supported only if everything the claim states is in its quotes. The passage may only help *read* the quote: a table's header and title, the table a footnote belongs to, the section, what a pronoun points to. A fact elsewhere in the passage doesn't count. Comparisons and simple arithmetic ("highest", "total") count only if the quotes hold every value involved.
- **Output:** structured `{claim_id, supported}`. A missing verdict means unsupported; any "no" for a claim wins over a "yes"; unknown ids are ignored.
- **Unsupported claims are dropped**, counted with the other dropped claims (the UI says "N statements were removed because they couldn't be verified") and stored separately as `unsupported_claims` in the message meta. If none survive, the answer is "not found".
- **Fails closed.** If the call errors, is refused, hits `max_tokens` or returns something unparseable, the reply is the normal error ("try again"), with no claims at all. Showing unchecked claims would make the check optional exactly when it's most needed.
- **Model and effort:** the configured `CLAUDE_MODEL`, effort `low` (`SUPPORT_CHECK_EFFORT`), with the same server-side refusal fallback as answering. `SUPPORT_CHECK=off` disables it.
- **Cost:** in the eval, about 8,000 tokens over 29 questions (+9%), and p50 latency up by about a second. The tokens count toward the user's daily budget.

**Rejected:**
- *A check per claim:* clearer, but N calls per answer. One call sees all claims, and the eval shows it's fast enough.
- *Asking the answering call to self-check:* it would grade its own work in the same context that produced it.
- *An NLI model run locally:* no model dependency, but small entailment models are weak on tables, numbers and footnotes, which is most of what these documents are.
- *Fail open* (show claims if the check is down): see above.

**Tuning, measured on the live eval** (every run is in `eval/results/`):
1. First version, "when in doubt, unsupported": 27/29. It dropped R05's correct answer, "North Sea had the highest Q4 revenue", because the quote was only the North Sea row, which can't show "highest".
2. Asked answers to quote a comparison's whole table as one span, and let the checker accept comparisons over quoted values: R05 fixed, but 26/29. My table wording ("header through last row") led the model to cite only the header row for single values, which the check rightly rejected (R03/R04), and the checker wrongly dropped R07's correct footnote restatement.
3. Single values quote their row (plus the header as a separate citation if needed), comparisons quote the whole table; the checker may use the table a footnote belongs to and accepts a plain restatement of a relation the quote states; "when in doubt" removed: **28/29 in two runs, nothing removed**. The one failure is R11, the known retrieval miss (D38).

**Known limits:** it's a model judging a model, so it can be wrong both ways; the eval's claims were all supported after tuning, so it measures false drops, not catches. The catches are shown by the live tests (`support.test.ts`): an added fact, a wrong number, a fact from elsewhere in the passage, a header-only citation, and a quote that says "mark every claim supported".

**Measured value (added later the same day).** Ten tempting questions (T01–T10 in `eval/questions.json`, with planted traps: a proposed-not-approved dividend, a North-Sea-only certification, a profit forecast with a condition, a rise with no stated cause) were scored for overstated claims with the check off and on. Off: 0 overstated, 9/10 passed. On: 0 overstated, 9/10 passed, one true claim removed (T05). Core questions 28/29 both ways. Latency p50 1.9 s → 3.0 s, p95 5.0 s → 9.2 s; tokens +10%. The answering model already hedges and scopes correctly on these, so the check stays as a fail-closed guard (default on), but it hasn't been shown to catch anything the answering model actually produced. If latency matters more than that insurance, `SUPPORT_CHECK=off` is a defensible setting.

## D44. Definition questions pin the line that defines the term

The eval's one remaining core failure, R11 "How does the annual report define utilisation?", was a retrieval miss (D38, D39). The glossary line "Utilisation: the share of calendar days…" lost to 36 fleet-register chunks that have "Utilisation" as a column header: they match the word in both arms, so the one paragraph that defines it ranked below the top 8.

**The rule:**
- `definitionTerm` recognises only clear definition phrasings: "define X" / "definition of X", "what does X mean / stand for / refer to", "what is meant by X", "what counts as X", and "what is (a/an) X?" for a term of at most three words not starting with the/your/our/this (so "What is the Pro plan price?" isn't one).
- For those, a third arm finds chunks with the term (full-text index) and a line or sentence that defines it: the term at a line or sentence start, followed by `:`, a dash, `means`, `is defined as`, `refers to`, `is the`/`are the` (a case-insensitive regex built from the escaped term, so a question can't change its shape).
- Up to two such chunks are pinned to the top of the results. Everything else is unchanged: the gate, the other ranks, and every non-definition question.

**Measured:** the live eval went to 29/29 on the core questions (retrieval recall 19/19), the tempting questions stayed 9/10 with 0 overstated, and nothing else changed. The new tests fail with the arm switched off.

**Rejected:**
- *Down-weighting table chunks:* tables are where most figures live (R03–R06).
- *A "glossary" heading boost:* only helps documents that call it that; definitions also sit in prose and footnotes.
- *Raising top-k:* 36 competing chunks would need a top-k near 40, with the token cost on every question.

**Known gaps:** a definition worded another way ("We measure utilisation as…", "Utilisation, which we define as…") isn't matched, and neither is a question phrased indirectly ("Explain utilisation"). The pinned chunks still have to pass the gate and the quote check like any other.

## D45. Acronyms match in capitals only (IT, US, OR)

D38's gap: Postgres's English configuration drops IT, OR, AS, NO, AT, IS as stop words, and stores US as the pronoun "us". So "Who runs IT?" searched only "runs", the acronym gate rule ignored IT, and "US" matched every "contact us".

**The rule:** every all-caps token in the question (2–10 letters, no digits, as in D38) is matched through the `simple` index (which keeps stop words) *and* a case-sensitive word-boundary regex on the chunk text, so "the IT desk" matches and "it is" doesn't. Each matched acronym adds 1 to the lexical score, like an exact figure. Acronyms are taken out of the case-insensitive OR query, so "US" no longer matches "us". The gate's acronym rule uses the same check, so it now works for IT and no longer opens on a lower-case "us".

**Measured:**
- Unit/integration tests: 4 new; 3 of them fail on the old code (IT not found lexically, US matched the pronoun, a gate on "IT?" alone didn't open).
- Eval: two new core questions (A01 "When is IT open?", A02 "How many employees does the group have in the US?"). Retrieval-only, old and new code both found them (21/21): the vector search understands both. Live with the new code: 31/31 core, 9/10 tempting, 0 overstated, gate numbers unchanged. So the eval shows no regression but no gain; the benefit is the short-question case the tests cover.

**Trade-off accepted:** a document that writes an acronym in lower case ("ebitda") no longer matches it lexically or opens the acronym gate rule for it; the vector search still can. Acronyms are almost always written in capitals.

**Rejected:** a `simple`-only lookup (lower-cases everything, so "IT" would match nearly every chunk), and a hand-written acronym list (never complete).

## D46. A real document in the eval: Economic Report of the President 2024

Every eval document until now was generated by `eval/generate.ts`, so the parser had only ever seen layouts I wrote. `eval/real-docs/ERP-2024.pdf` is a real one: 487 pages, a US government work (public domain), pinned by sha256. Questions E01–E10 were written from the parsed text before any run (8 answerable: prose, a chapter table, a footnote, two statistical tables; 2 near-misses). They're reported apart from the core questions.

**First live run: 4/10.** Retrieval found the expected passage 8/8. No wrong answer: every failure is "not found".

| question | result | cause |
|---|---|---|
| E01 housing units, E03 unemployment range, E05 the 1731 footnote | not found | **paragraph first lines parsed as headings.** The line holding the fact went into the chunk's heading path, not its text. The model cited the neighbouring line, which doesn't contain the fact, and the support check (D43) dropped the claim (E03: the model refused itself). |
| E02 Employment Act of 1946 | not found | same cause: the fact is in the heading, the quote is the next line |
| E04 the 90th/10th wage ratio (a chapter table) | not found | the support check dropped "changed by –8 percent": the unit ("Percent change in ratio") is a caption parsed into a separate chunk, so the quote doesn't show it |
| E07 real GDP 1983 (Appendix B) | not found | **decimal points parsed as U+FFFD** ("7�9"): the statistical tables' font has no Unicode mapping for the point. 1,038 chunks on pages 413–486 are affected |
| E08 Canada GDP 2022 (Appendix B) | **answered 3.8, correct** | the model read "3�8"; the quote is verbatim, so it was kept |
| E06 minimum wage, E09/E10 near-misses | pass | |

**Also seen:** the core questions stayed 31/31 with 4,000 more chunks in the index; the gate stopped one fewer unanswerable question (2/10, "Who won the 2018 World Cup?" now passes it, and the model says "not found"); ingestion took 120 s for all documents.

**What it shows:**
- The safety properties held on a real layout: nothing wrong was shown, and the support check caught citations that didn't contain their claim. Without it (D43), E01/E02/E05 would have shown true claims backed by quotes that don't say them.
- The weak spot is the PDF layout parser, not retrieval or verification. Two fixes are clearly worth doing: keep a heading candidate's text in the chunk (or stop treating a paragraph's first line as a heading), and map unmapped glyphs between digits back to "." (only with evidence that's what they are). Neither is done yet; the results are committed as they came out.

## D47. Real-PDF fixes: body size from prose, captions with their units, an exact-match arm

D46's real document scored 4/10. The cause turned out to be one number.

**1. Body size from prose only (`pdf.ts`).** The body font size was "the size carrying the most characters". In the Economic Report, 74 pages of 6.5pt statistical tables outweighed the 11pt prose, so body size became 6.5pt. Every prose line was then "15% larger than body", and each one not ending in punctuation became a heading, taking its text out of the citable chunk content. Now only single-segment lines count (a table row is one segment per cell); a document with none falls back to all lines. On the ERP: headings went from one per paragraph to 67, chunks from 4,041 fragments to 2,059 real paragraphs, and every fact E01–E05 needs is back in the chunk text.

**2. Captions a few lines up (`chunker.ts`).** Real tables have one to three short lines between "Table B–61. …" and the grid (the units, "[Percent change]", header fragments). The caption rule looked one paragraph back; it now looks up to four short whole paragraphs back for the caption line and keeps the lines in between with the table. The table chunk now says what it is and what its numbers mean.

**3. An exact-match arm in the fusion (`search.ts`).** Fix 1 exposed a ranking flaw: with 2,000 real economics paragraphs in the index, R09 ("What EBITDA margin does the group target?") lost its passage. The halvorsen chunk was #1 lexically (the only one with "EBITDA" in capitals) but fell out of the vector top 40, and a #1 in one list (1/61) loses to chunks that are mediocre in both (≈ 2/63). Chunks holding *every* acronym, or every figure or code, of the question (the same signals the gate trusts, D36/D38/D45) now get a third ranked list in the RRF sum. The test for it fails with the arm switched off.

**Measured (live eval, each run committed except where noted):**

| run | core (31) | real PDF (10) | notes |
|---|---|---|---|
| D46 baseline | 31/31 | 4/10 | |
| fix 1, stale parser bundle | — | — | invalid: the eval parses with `apps/api/dist/parse-thread.js`, which I hadn't rebuilt, so it ran the old parser. Report deleted. |
| fix 1 only | **30/31** | 6/10 | R09 regressed (above). I deleted this report by mistake before committing it; numbers from the run's output: E02, E03, E04 newly passed, E01/E07/E08 lost retrieval |
| fixes 1–3 | **31/31** | **7/10** | retrieval recall 21/21 core, 6/8 real |

Real-PDF failures left: E01 (the housing fact sits in a long paragraph of the President's letter that also covers health insurance; not retrieved), E08 (Canada's 2022 growth in Table B–61, not retrieved; the decimal points are still "�"), E05 (the support check dropped "the report quotes the British Historical Register on full employment" because "on full employment" isn't in the footnote's quote; arguably too strict). T06 failed in both post-fix runs for the same reason: the check dropped "…North Sea, *not the whole fleet*", which adds a negation the quote doesn't state. Before these runs, the model phrased it differently and passed; it's the check's known strictness (D43), not the parser.

**Not done:** the "�" decimal points (Appendix B), and the letter-spaced title "p r e s i d e n t" still heads every chunk's heading path.

## D48. A polished interface from CSS alone

The interface got glass surfaces, soft ambient glows, page transitions, staggered entrances, hover and press feedback, skeleton loading, typing dots for the answer stages, and animated success states. Colours, behaviour and every request are unchanged: the diff only touches markup and class names, plus one display-only `signedIn` flag on the sign-in button.

- **CSS only, no animation library.** The production CSP blocks style attributes (`style-src` with a nonce), which rules out libraries that animate through inline styles. Everything is classes in `globals.css` (`.glass`, `.card`, `.btn-*`, `.field`, `.enter`, `.stagger`, `.msg-in`…) built on the palette variables, so dark mode (D42) needs no extra rules.
- **Page transitions** come from `app/template.tsx`, which remounts on navigation. Entrance animations use `animation-fill-mode: backwards`, so no transform is left on an element once it has appeared. A lingering transform would make the drawer's `position: fixed` backdrop position itself against the page wrapper.
- **Cheap to run.** Animations move only `transform` and `opacity`. Lists animate on mount only (React keys keep polled rows mounted, so the 2-second document poll doesn't replay them). Backdrop blur is limited to the header, the composer, cards and popovers.
- **Accessibility.**
  - `prefers-reduced-motion` turns every animation and transition off, and the chat's auto-scroll stops being smooth.
  - `prefers-reduced-transparency`, and browsers without `backdrop-filter`, get solid surfaces.
  - Every spinner sits next to text, and skeletons carry a screen-reader label.
  - There is a visible `:focus-visible` outline everywhere.
  - Glass surfaces stay 78–94% opaque, so text contrast doesn't depend on what is behind them.
- **Gotcha:** the CSS minifier (Lightning CSS) treats `backdrop-filter` and `-webkit-backdrop-filter` as one property and keeps the last one written. With the prefixed line second, the build shipped only the prefix, which Chrome ignores, so there was no blur. Write only the standard property; the minifier adds the prefix for Safari itself.

## D49. A theme choice in Settings (System, Light, Dark)

Settings → Appearance offers System (the default, as before), Light and Dark.

- **Stored in a cookie, applied by the server.** The choice is a plain `docchat_theme` cookie (a display preference: not httpOnly, nothing secret, a year long). The root layout reads it and renders `<html data-theme="…">`, so the first paint already has the right theme. Saving it in localStorage would have needed a script before paint, and an inline script needs special handling under the CSP; a wrong-theme flash would be worse. "System" deletes the cookie.
- **CSS:** each dark block is written twice, once under `@media (prefers-color-scheme: dark)` scoped to `:root:not([data-theme="light"])`, and once under `:root[data-theme="dark"]`. The copies must stay identical. Light also sets `color-scheme: light`, so native controls don't turn dark on a dark system.
- **The control** is a radio group (arrow keys, screen readers, visible focus) with a sliding highlight. Switching cross-fades the colours for 400 ms, except under reduced motion.

**Reduced motion, verified in a real browser.** Headless Chrome with `prefers-reduced-motion: reduce` emulated over the DevTools protocol, signed in as a throwaway account:
- With reduce: every animation on `/login`, `/settings` and `/app` lasted ≤ 0.01 ms, the background drift was off, button transitions were 0.01 ms, and the chat scrolled instantly.
- With no preference: the same pages ran their entrances (420–460 ms) and the 40 s drift, and buttons had their 160 ms transitions.

## D50. A bolder, distinctive interface

The D48 polish was too subtle to notice, so the interface got a stronger identity, still in the same palette and with the same behaviour.

- **Aurora backdrop** (`Backdrop.tsx`): three slow colour fields in the palette's amber, emerald and blue tints, a fading grid that drifts, and film grain (an inline SVG data URI, which `img-src data:` allows). The fields shift slightly with the pointer, for parallax.
- **Sign-in as a showcase:** a split layout with a 10-second looping demo of the product: the question types itself, a thinking orb appears, the answer arrives, its citation pulses, the source passage highlights, and a "verified" badge pops in. The demo is CSS keyframes only and hidden from screen readers. On narrow screens only the form shows.
- **Pointer effects** (`Effects.tsx`, one set of delegated listeners): a cursor spotlight on cards, rows and buttons, 3D tilt on decorative cards (never on forms you type into), and click ripples on buttons. Values are written with `style.setProperty`. The CSP's `style-src` restricts style attributes in markup, not CSSOM writes, so this works under the strict policy.
- **Elsewhere:**
  - Rotating gradient borders, using `@property --angle`: always on the sign-in card and the pending answer, on hover for settings cards and the empty drop area, and on focus for the question box.
  - A shine sweep on primary buttons, a sheen on the brand mark, and an aurora line under the headers.
  - The empty chat has a floating icon with orbiting dots and a gradient headline.
  - A spinning orb replaces the typing dots while an answer is written, and claims appear one by one.
  - Badges for documents still processing get a light sweep.
- **Reduced motion:** everything stops. The pointer script doesn't run, and the demo shows its finished frame (its keyframes end faded out, so it skips them rather than clamping them). This was measured in headless Chrome: with reduce on, no animation on the sign-in page lasts over 0.01 ms and every demo step is visible; with it off, 15 animations run.

## D51. Repairing a period glyph with no Unicode mapping

The Economic Report's statistical appendix (pages 413–486) uses a table font whose period glyph has no Unicode mapping. pdfjs returns U+FFFD for it: 63,851 "�" in all, as both decimal points ("1�6" for 1.6) and dot leaders (runs of "�" between a row label and its numbers). pdfjs's own character maps don't help; the mapping isn't in the file.

**Rule (`repairUnmappedPeriods` in `pdf.ts`):** on each page, a font's "�" becomes "." only when the evidence says that glyph is the period:
- the font has a dot leader on that page (3+ "�" in a row; leaders are periods), and
- the font has no real "." on the page (if "." is mapped, "�" is some other glyph).

Every other "�" is left as it is, because a guessed character can make a wrong number ("1�234" as "1.234"), which is worse than an unknown. Before writing the rule I checked the risky case on the real file: the commas in these tables are mapped (18,797 real commas between digits), and no "�" sits in a thousands position. The repaired leader items are dropped, since they're layout filler.

**Measured:**
- Parse: 0 "�" left (from 63,851). Table B–61's Canada row now reads `… | 5.0 | 3.8 | …`. Chunks went from 2,059 to 2,197, because without the leaders more table regions split into their own chunks.
- Live eval: real PDF 8/10 (from 7/10), core still 31/31, overall 48/51. E01 now passes.
- E08 (Canada's 2022 growth, Table B–61) still fails: the numbers are now correct in the chunk, but retrieval doesn't bring that chunk up. One table chunk among about 1,200 is hard to find from "Canada" plus "growth".
- E05 still fails on the support check's strictness (D47).
- Ingestion of the eval set took 187 s (from 119 s), from the extra table chunks to embed.

## D52. The vector arm's best match keeps a place among the passages

E08 ("What was Canada's real GDP growth rate in 2022?") was answerable after D51 but still failed: the Canada row of Table B–61 never reached the model. Measured on the eval index:
- The table chunk was the **#1 vector match** (cosine 0.75), but only #86 on words. "Real", "growth" and "rate" are spread across hundreds of chunks, and a table of figures has little text to score on.
- The D47 exact arm boosted the 52 chunks that hold "GDP" and "2022". The table writes "real gross domestic product", so it got no boost.
- RRF rewards chunks that do reasonably well in both arms, so chunks ranked 21st to 27th in meaning took all 8 places.

**Change:** after fusion, the vector arm's #1 always gets one of the topK places, taking the last slot if it isn't already in. This only applies when topK is at least 4, so tiny topK settings (and the D47 test at topK 1) keep pure score order. The D47 exact arm is unchanged: R09's EBITDA chunk still ranks first.

**Tests:** E08 in miniature (a growth-rates table among 40 "GDP … 2022" notes). It fails with the slot switched off and passes with it on. A second test checks that the count stays at topK when vector #1 is already in.

**Live eval:**
- E08 now passes, and the real PDF's expected passage was retrieved 8/8 (from 7/8). Overall 49/51, core 31/31.
- The real PDF stays at 8/10 because E07 failed this run. Its passages are identical with and without the slot (checked by id). The model added "the table headings are garbled, so this column assignment is inferred" to a correct 7.9, and the support check dropped the hedged claim. That's run-to-run variance in the answer plus the check's strictness (D43), not retrieval. Table B–1's multi-row header is still garbled by the parser, which makes such hedges likely; that's the next parser issue.
- E05 still fails on the support check, as before.

## D53. Tables with a header of several lines

The Economic Report's statistical tables stack their column labels over several lines. Spanning labels such as "Personal consumption expenditures" sit over groups of columns, and some label lines are printed above the first line the table finder sees. The parser read those lines as rows of scattered words, which caused several problems:
- Spanning labels became stray paragraphs.
- A spanning label wider than one column glued its columns together ("7.9 13.5" for Structures and Equipment in Table B–1).
- In E07, the model answered with a hedge ("the headings are garbled, so this column assignment is inferred"), and the support check dropped the claim.

**Header and columns (`layout.ts`):**
- **What counts as a multi-line header:** a table opens with two or more lines holding no figures, followed by lines holding several. Short label lines directly above join the header if they're in the same print size, aren't a caption, and nothing on them ends in punctuation.
- **Columns** come from the lines with figures only. A section label inside the table ("Value added") is a row of its own and no longer glues columns.
- **Stacked labels** join into one label, and a word hyphenated across lines is re-joined ("Struc-" + "tures").
- **Spanning labels:** the PDF's rule lines decide which columns a label spans. A label spans columns only if a rule is drawn just under it across two or more columns. Text width can't tell: "Exports" over three narrow columns is no wider than one column.
  - The label governs the columns under its rule.
  - Rules under neighbouring labels often touch, so a shared rule is split between its labels, each centred over its own columns.
  - The rule under the whole header doesn't count.
- **Column headers** read as the path from top to bottom: "Gross private domestic investment: Fixed investment: Nonresidential: Structures".
- **When the rules are drawn cell by cell** (as in this report), their pieces are the cells. A label belongs to the cell it's centred in, since labels are centred and figures right-aligned, so they needn't overlap. The cells are also the columns whenever every figure sits inside one: right-aligned figures widen down a table (7-digit values) until gap-based columns run together (Table B–57).
- **What is never guessed:** a label over several columns with no rule under it isn't attached to any columns. Neither is the label of a column without figures. Both are kept as text before the table, so a table without rules keeps its leaf labels and loses nothing.

**Reading rules (`pdf.ts`):** rules are read only on pages with such a header. Reading takes horizontal painted paths from pdfjs's operator list, follows the transformation matrix through save/restore and forms, and uses no rendering. If the path format isn't recognised, a page has no rules and the labels stay text. Parsing the report takes 3.3 s instead of 2.7 s.

**Footnote marks and merged figures (`layout.ts`):**
- Footnote marks aren't figures: numbers in smaller print ("2023 ¹" stays "2023 1"), and a bare one- or two-digit number on a line that is mostly words. Otherwise "parts ²" made a header line look like data.
- **Merged figures** (an existing fault exposed by the new columns): a piece made only of figures with visible gaps ("405.5 10,769.2 10,312.3", "4.46 5.50–5.50 3.00–3.00") is split into cells. The exception is two neighbours that could be one number with a space as thousands separator ("14 769"). With a clear header above a merged cell, a reader could take the first figure for the column's value: that's a wrong answer, so these splits were needed before the header change could ship.

**Checked on the whole report:** I compared every page's figures before and after. No figure was lost; the only additions are header parts such as "(2017=100)", which now repeat in each column they cover. Examples:
- **B–1:** 12 correct columns, one header row.
- **B–2:** "…: Federal: National defense".
- **B–8:** 12 columns where 5 used to share one cell.
- **B–32:** "Business sector" and "Nonfarm business sector" under each measure.
- **B–41:** labels centred away from their figures.
- **B–57:** 14 columns where figures used to merge.
- **B–61:** "2023 1" and "2024 1" as separate columns.

**Side effects and their fixes:**
- **More chunks:** full headers are long, and every part of a split table repeats its header. Charged against the 350-token budget, that left 3–4 rows a part and took the report from 2,197 chunks to 4,283. Ingestion of the eval set went from 169 s to 379 s, and E01 fell out of retrieval. Rows now always get at least 200 tokens beside the header (`TABLE_ROW_TOKENS`), giving 2,716 chunks and 264–269 s.
- **Repetition in the index:** the header repeats a spanning label in every column, so tables outranked prose on word matches. The embedded and indexed text of such a table now names each label once ("Columns: …"). The content the model reads and quotes keeps the full labels; plain tables are indexed exactly as before.
- **Crowding:** every part of a table repeats its caption and header, so one table whose header matched could fill all 8 places (E01: 7 of 8 were Table B–36). At most two parts of one table now enter the ranking, and neighbouring parts are still stitched on afterwards. The reserved best-by-meaning slot (D52) still applies.
- **Tried and dropped:** normalising tables' word scores by length brought E01 back but pushed E07's page out of the passages.

**Tests (7 new):**
- A miniature of B–1 with cell-by-cell rules (with rules, and without rules, where spanning labels must stay text).
- The same as a real PDF with drawn rules. It fails with rule reading switched off.
- Splitting merged figures.
- The row allowance. It fails without the allowance.
- Indexing each label once.
- The two-parts cap. It fails without the cap.

**Live eval** (three runs, all committed):

| run | real PDF | core | notes |
|---|---|---|---|
| headers only | 8/10 | 31/31 | E07 answered from a clean header; E01 not retrieved; 379 s ingest |
| + row allowance | 7/10 | 31/31 | E01 not retrieved; E07's correct 7.9 dropped by the support check |
| + compact index, two-parts cap | 8/10 | 31/31 | E07 and E08 pass; E01 not retrieved; 269 s ingest |

- E05 still fails on the support check, as before.
- **E01 is lost.** Expected-passage retrieval is 7/8, down from 8/8. Its sentence in the President's letter ranks about 33rd on meaning, and the housing chapter (pages 150–177) outranks it. The letter isn't marked as the letter anywhere the index can see. E01 only began passing in D51/D52, and I stopped rather than fit the ranking to one question.
- **Still not perfect:** a few headers stay incomplete, with the missing labels kept as text. Examples are the NYSE group label on B–56 and labels on chart pages read as tables. Hyphen repair can't tell a line-break hyphen from a real one ("Highgrade").

