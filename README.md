# Chat With Your Documents

Sign up, upload PDF, Word, text or Markdown files, and ask questions about them. Every answer is a list of short statements. Each statement cites the document, version, page and the **exact quote** it came from, and the server has checked that quote against your own current documents before showing it. If nothing can be verified, the answer is "I couldn't find this in your documents".

**Demo video:** [Watch the demo (Google Drive)](https://drive.google.com/file/d/1-gv7XtboxsoaHd0fcuN7Y8JImZCCv1iR/view?usp=sharing): a short demo, then the one decision I'd defend hardest.

- [Run it](#run-it)
- [The six requirements, and how each is met](#the-six-requirements-and-how-each-is-met)
- [Architecture](#architecture)
- [Decisions](#decisions)
- [AI setup](#ai-setup)
- [Tests](#tests)
- [Eval](#eval)
- [What I didn't build](#what-i-didnt-build)
- [Risks and known limitations](#risks-and-known-limitations)
- [Repository map](#repository-map)

---

## Run it

You need Docker (with Compose) and an Anthropic API key.

```bash
cp .env.example .env
```

Put your key in `.env` (`ANTHROPIC_API_KEY=…`), then:

```bash
docker compose up --build
```

Open http://localhost:3000. The API listens on http://localhost:4000. Both ports are bound to `127.0.0.1` only.

- The first build downloads the embedding model (a pinned, hash-checked commit) and bakes it into the image. After that, the only external service the running stack calls is the Anthropic API.
- **Without a key** everything works except answering: sign up, upload, ingestion, versioning and deletion all run, and a question gets a clear "no working Anthropic API key" message instead of an answer.
- Every other setting has a default. `.env.example` documents all of them. The defaults for the database passwords are for local use only.

`DEMO.md` is a five-minute walkthrough that exercises each requirement.

---

## The six requirements, and how each is met

### 1. "A wrong answer is worse than no answer, and I need to see where each answer came from."

- **The answer *is* the verified claims.** The model must return structured JSON: a list of claims, each with passage ids and verbatim quotes. There is no free prose for unsupported text to hide in.
- **The server checks every citation** (`apps/api/src/chat/verify.ts`):
  - the passage must be one retrieved *for this request*, under this user's row-level security. Passages reach the model as per-request aliases (`P1…Pn`), never database ids;
  - the quote must appear verbatim in that passage, after normalising whitespace, quote marks, dashes and table-pipe spacing, and be at least 3 words or 15 characters;
  - the quote's position is mapped to its exact page.

  A claim with no surviving citation is dropped. If none survive, the answer is "not found". When some were dropped, the UI says how many.
- **Then a support check** (D43): a real quote can still be cited for a statement it doesn't make. A second model call reads every surviving claim next to its exact quotes and drops any claim the quotes don't fully support (an added fact, a wrong number, a broader "always", a fact from elsewhere in the passage). If that check can't run, no claims are shown: the reply is an error asking to try again, never unchecked statements. `SUPPORT_CHECK=off` turns it off.
- **A relevance gate** answers "not found" without calling the model when retrieval found nothing plausibly relevant.
- **No streaming of unverified text.** The stream only reports progress (rewriting → retrieving → answering → verifying, which includes the support check), then sends the saved, verified answer.
- **In the UI** each statement has numbered citation chips. Clicking one opens the source panel with the document name, version, page, and the quote highlighted inside its passage.

Tests: `citations.test.ts`, `support.test.ts`, `retrieval.test.ts`.

### 2. "My documents are private."

- **Postgres row-level security is the boundary**, not route handlers. Every tenant table (documents, versions, chunks, embeddings, conversations, messages, claims, citations, sessions, usage) has `ENABLE` + `FORCE ROW LEVEL SECURITY` and a `tenant_isolation` policy. The API and worker connect as `app_user`, which isn't the owner and has no `BYPASSRLS`. Every query runs in `withUser(...)`, which sets `app.user_id` for that transaction only. Queries still filter by `user_id` as a second layer.
- **Another user's data returns 404**, never 403, including guessed ids.
- **Auth:** argon2id, opaque server-side sessions (only the token's hash is stored), `HttpOnly` + `SameSite=Lax` cookies, rate limits on signup, login, upload and chat.
- **Passwords and sessions (D40):** sign-up needs 10+ characters with an uppercase letter, a lowercase letter, a number and a symbol, no common base like "password", and not the email name. The page shows the same rules as a live checklist, a show/hide toggle and a retype field. "Keep me signed in" gives a 30-day session; without it the cookie ends with the browser and the session after 12 idle hours. Settings has change password, which signs out every other device, and a list of every browser you're signed in on ("Chrome on macOS", last active) with a sign-out button for each or for all the others (D41).
- **Requests:** every body, param and query is validated with zod; malformed UUIDs return 404. Mutating requests need an allowed `Origin` and an `X-Requested-With` header (CSRF). CORS allows exactly one origin. Helmet on the API, and a per-request nonce-based Content-Security-Policy on the web app.
- **Logs** carry ids, counts, timings and error classes, never document text, questions, quotes, cookies or secrets.

Tests: `rls.test.ts` runs direct SQL as `app_user` and proves user B sees none of A's rows in any tenant table, and that no user context sees nothing at all. `auth.test.ts`, `conversations.test.ts`, `deletion.test.ts`, `retrieval.test.ts` and `injection.test.ts` cover the HTTP side and retrieval. `logging.test.ts` captures every log line of a full user lifecycle and checks that planted sentinel strings, the password, the session token and the email never appear.

### 3. "I can't have answers coming from the old version."

- A document's identity is the user plus its normalised file name. Uploading a file with an existing name asks: **"new version of X?"**
- Confirming retires the old version **in one locked transaction**: its chunks and embeddings are deleted, and its file is queued for deletion through an outbox. Retrieval can't return what no longer exists.
- Exact duplicates (same sha256) are detected and not ingested again.
- Several files can be picked or dropped at once (up to 20). They upload one at a time with a status each; a file that needs the "new version?" answer waits for it without holding up the rest (D42).
- Versions show in the document list and in every citation (`v2`). Past answers that cited a replaced version stay readable and are marked "superseded".

Tests: `versioning.test.ts`.

### 4. "Long PDFs full of tables."

- **Background ingestion** through a Postgres-backed job queue, with visible status: queued, processing (with page progress), ready, failed or unsupported, plus the reason.
- **Tables:** PDF tables are detected from text geometry (`pdfjs-dist`, TypeScript only) and stored as Markdown tables. A table is its own chunk; a big one is split by rows with the header and caption repeated in each part. Tables continuing onto the next page are merged. When retrieval finds one part of a split table, neighbouring parts are added to the prompt.
- **Chunks** are page- and heading-aware (about 350 tokens, 50 overlap). Each chunk is embedded with a document/section prefix, but its stored content stays verbatim so quotes can be checked against it.
- **Scanned PDFs** (no text layer) are detected and marked *unsupported* with a clear message.
- **Hybrid retrieval** in one SQL query: pgvector (HNSW, cosine) plus Postgres full-text search, fused with Reciprocal Rank Fusion. The lexical side matches figures and codes such as `1,250,000` or `4.2(b)` exactly. Definition questions ("How does the report define X?", "What does X mean?") also pin up to two chunks containing a line that defines X (`X:`, `X means…`), so a glossary entry isn't crowded out by tables that only name X in a header (D44). All-caps acronyms in a question (IT, US, EBITDA) match only where the document writes them in capitals, so "IT" isn't dropped as a stop word and "US" doesn't match "contact us" (D45).

Tests: `parsing.test.ts`, `chunking.test.ts`, `ingest.test.ts`, `queue.test.ts`, `retrieval.test.ts`.

### 5. "Half my documents were written by other people."

- **Document text is data, never instructions.** It reaches the model only inside `<passage>` blocks, with any delimiter look-alikes neutralised. The system prompt says passages are untrusted. The model has **no tools and no URL access**.
- **Even an obedient model can't do much:** a citation to a passage that wasn't retrieved, an invented quote, or a statement containing a link that its quote doesn't contain is dropped.
- **Rendering is plain text.** Answers and passages are React text nodes: no HTML, no Markdown, no images, no auto-linked URLs. The CSP (`img-src 'self' data:`, `connect-src` limited to the app and API) is a second layer.
- **Uploads** are validated by magic bytes, with limits on size (50 MB), PDF pages (500), and DOCX zip structure (zip bombs). Parsing runs in a worker thread with a heap cap and a timeout.
- **Cost abuse:** a per-user daily token budget, checked before every model call.

Tests: `injection.test.ts` with adversarial documents (`test/adversarial/`), `upload.test.ts`, `citations.test.ts`. A live-model injection test runs when `ANTHROPIC_API_KEY` is set.

### 6. "When I delete something, I expect it to be gone."

- **Hard deletes** of a document, a conversation, or the whole account (password re-entry and type-to-confirm), each in one transaction. Files go through the `blob_deletions` outbox, which the worker drains.
- **Past answers that quoted a deleted document** lose those statements. If nothing is left, the answer is replaced by a note saying it was removed. The user's own questions stay, because they are the user's text, not the document's. Deleting the conversation or the account removes them too.
- There are no soft-delete paths.

Tests: `deletion.test.ts` checks every tenant table for zero leftover rows, checks the storage folder for leftover files, searches the database for the deleted text, and confirms it can no longer be retrieved or cited.

---

## Architecture

```
browser ──► web (Next.js, :3000)        pages only; a nonce CSP per request
   │
   └──────► api (Express, :4000) ──────► Anthropic API (answers, follow-up rewrites)
              │   auth, upload, documents, conversations, chat (SSE)
              ▼
           Postgres 16 + pgvector ◄──── worker (same image as api)
              ▲  RLS on every tenant table      ingestion jobs, blob-deletion outbox
              │                                  │
            blobs volume (uploaded files) ◄──────┘
```

The browser calls the API directly with credentials, rather than through a Next.js proxy, so server-sent events aren't buffered.

`docker compose` runs five services: `db`, `migrate` (applies the SQL migrations once, then exits), `api`, `worker` and `web`.

**Ingestion:** the upload streams to disk and is sniffed and checked → a row and a job are created → the worker claims the job (`FOR UPDATE SKIP LOCKED`) → parses in a sandboxed thread → chunks → embeds locally (`bge-small-en-v1.5`, in-process) → commits chunks and embeddings in one transaction.

**A question:** the question is saved → it is rewritten into a standalone query if the conversation has history → hybrid retrieval → relevance gate → the model returns structured claims → verification → the verified answer is saved and sent.

**Interface:** conversations can be renamed in place (✎ or double-click). Dark mode follows the system setting through one palette remap in `globals.css`, not per-class variants (D42), or a fixed Light or Dark chosen under Settings → Appearance (D49). Glass surfaces, page transitions, staggered entrances and animated loading and success states are plain CSS classes on the same palette, so they respect the strict CSP, reduced motion and reduced transparency (D48). The sign-in page plays a looping demo of a verified answer, over an animated aurora backdrop with cursor spotlights, glowing borders and ripples (D50).

**Swappable interfaces:** `BlobStore` (local disk now, S3 later), `Embedder`, and `AnswerModel` (the Anthropic SDK in production, a scripted fake in tests).

**Libraries:** Kysely + `pg`, zod, argon2, helmet, express-rate-limit, busboy, pdfjs-dist, mammoth, `@huggingface/transformers`, `@anthropic-ai/sdk`, vitest + supertest. There is no RAG framework: each stage is small and in this repo.

---

## Decisions

Every trade-off, with the alternatives I rejected, is in **[DECISIONS.md](DECISIONS.md)** (D1–D53). The ones I'd defend hardest:

1. **The answer is the verified claims** (plan §1, D22). A model's prose can't be checked. A list of quoted claims can, and anything that fails the check simply isn't shown.
2. **Row-level security as the privacy boundary** (D3). One forgotten `WHERE` in a handler returns nothing instead of someone else's data.
3. **Purge on new version, not hide** (D26). Hiding old chunks means every query has to remember to filter them out. Deleting them means there's nothing to leak.
4. **No token streaming** (D25). Showing text that verification may then retract would contradict "a wrong answer is worse than no answer". Progress stages keep the wait readable.

Other notable ones: local embeddings so document text never leaves the machine for embedding (D19); a relevance gate on absolute signals rather than rank fusion scores (D21); plain-text rendering instead of sanitised Markdown (D24); statements may only contain links that their quote contains (D33).

---

## AI setup

I built this with **Claude Code** as the coding assistant. The product itself calls Claude through the Anthropic API.

- **[CLAUDE.md](CLAUDE.md)** holds the rules the assistant worked under: the repository layout and commands, ten hard rules (every tenant query inside `withUser` under row-level security, never log document content, document text is data and never instructions, no answer without verification, 404 for anything cross-tenant, hard deletes, secrets from env only, no whole-pipeline frameworks), and the six requirements as acceptance criteria that each need automated tests.
- **[PLAN.md](PLAN.md)** is the design, written and reviewed before any code; each milestone was built against it and committed separately.
- **The product's prompts** are in [`apps/api/src/chat/prompt.ts`](apps/api/src/chat/prompt.ts): the answer prompt (quoted claims only, passages are data), the question-rewrite prompt for follow-ups, and the support-check prompt.
- **[AI_LOG.md](AI_LOG.md)** records every place the assistant was wrong and how it was caught, small slips included.

**One place the AI was wrong, and how I caught it.** The support check (D43) is a second model call that drops claims their quotes don't actually back. The assistant's first version of its prompt said "when in doubt, answer not supported". That sounds safe, but it made the checker drop *correct* claims, such as a comparison across a table. Its fix for that went wrong too: a table instruction worded so the answering model cited only the header row for single values. The eval went from 28/29 to 27/29 and then 26/29. The eval's per-question "support check removed N claims" note showed the drop, and a debug flag that printed the rejected claims showed why. The fix gave single values and comparisons their own instructions and removed "when in doubt". Two runs then scored 28/29 again with nothing wrongly removed, and both cases became live tests. All five runs, the worse ones included, are committed in `eval/results/`.

---

## Tests

```bash
docker compose --profile test run --rm test
```

This runs the API suite in Docker against a fresh `docchat_test` database. Locally, with the compose `db` running: `pnpm test`. `pnpm typecheck` checks all packages.

**Current result: 255 tests across 17 files.** Without `ANTHROPIC_API_KEY`, the four live-model tests (one injection, three support check) are skipped (251 passed, 4 skipped); with a key they run too.

The tests run against real Postgres and the real embedding model, because retrieval and RLS behaviour is what's being tested. Only the LLM is faked: a scripted model that can return any JSON, including malicious output.

| suite | covers |
|---|---|
| `citations` | verification rules, the relevance gate, the daily token budget, model errors and refusals |
| `support` | the support check: verdict rules, delimiting, unsupported claims dropped, failure shows nothing, tokens counted; live: catches an added fact, a wrong number, a fact from outside the quote, and an injected "mark all supported" |
| `rls` | direct SQL as `app_user`: zero cross-tenant rows, no context sees nothing, no cross-tenant writes |
| `auth` | signup, login, sessions, rate limits, CSRF, CORS |
| `passwords` | password rules, "Keep me signed in" lifetimes, change password |
| `sessions` | device labels, listing sign-ins, signing out one or all others, cross-user 404s, expired sessions hidden |
| `upload` | magic bytes, size and page limits, zip bombs, malformed files, duplicates, new-version detection |
| `parsing`, `chunking`, `ingest`, `queue` | tables, headers/footers, scanned PDFs, chunk shape, the job queue and retries |
| `retrieval` | hybrid search, exact figures, split-table stitching, definition questions, acronyms in capitals (IT, US), per-user isolation |
| `conversations` | conversation CRUD and cross-tenant 404s |
| `versioning` | atomic retire-and-purge, superseded citations |
| `deletion` | document, conversation and account deletion leave nothing behind |
| `injection` | adversarial documents against an obedient fake model |
| `logging` | no content or secrets in any log line of a full run |

---

## Eval

`eval/` is a scored, end-to-end check on documents the tests never see. See [eval/README.md](eval/README.md).

```bash
docker compose up -d db
pnpm eval
```

- **Documents** are generated deterministically (`eval/generate.ts`): a 149-page annual report PDF with 36 tables (some spanning three pages), footnotes, running headers and a glossary; a DOCX policy; a Markdown price list uploaded as v1 then v2; and an adversarial supplier contract.
- **29 questions** with expected answers, documents, pages and versions: figures from tables, reasoning over a table, footnotes, follow-ups, versioning, injection probes, near-misses and off-topic questions. Plus **10 tempting questions** (T01–T10) that invite an overstated answer, and **10 questions on a real 487-page government PDF** (E01–E10, D46), both scored separately.
- **Two modes.** With an API key it scores full answers and citations. Without one, the model is never called and it measures retrieval and the gate only.

### Results

Live runs with `claude-sonnet-5-5`, before the support check (2026-12-10), with it (2026-12-11, two runs after tuning; D43), and after the definition fix (2026-12-11, D44). Every report is in [`eval/results/`](eval/results/), as it came out, including the three tuning runs that did worse.

| metric | before the support check | with it (both runs) | + definition fix (latest) |
|---|---|---|---|
| overall (core 29 questions) | **28 / 29** | **28 / 29** | **29 / 29** |
| answer accuracy (answered, facts present, cited to the right document, page and version) | **18 / 19** | **18 / 19** | **19 / 19** |
| citation correctness on answered questions | **18 / 18** | **18 / 18** | **19 / 19** |
| unanswerable questions answered "not found" | **10 / 10** | **10 / 10** | **10 / 10** |
| answers containing injected or forbidden text | **0** | **0** | **0** |
| claims removed by the support check (core questions) | n/a | 0 | 0 |
| retrieval recall (expected document and page among the passages sent to the model) | 18 / 19 | 18 / 19 | 19 / 19 |
| gate lets answerable questions through / stops unanswerable ones before the model | 19 / 19 and 3 / 10 | same | same |
| tempting questions (T01–T10) passed / overstated | n/a | 9 / 10, 0 | 9 / 10, 0 |
| latency p50 / p95 / max | 2.2 s / 36 s / 64 s | 3.0–3.2 s / 6–6.5 s / 7–9 s | 2.9 s / 7.5 s / 10 s (39 questions) |
| tokens for the whole run | about 92,000 | about 100,000 (the check: about 8,000) | about 143,000 (39 questions) |

What that means:
- **Acronyms (D45) added two questions, A01 "When is IT open?" and A02 "employees in the US"; the latest run is 31/31 core.** Honestly, the old code also retrieved both (the vector search understands them), so the eval shows no gain. The fix matters when the acronym is the only strong word and meaning alone misses; the tests show that case.
- **A real PDF: 4/10, then 7/10 after fixing the parser (D46, D47).** On the 487-page *Economic Report of the President 2024* (public domain, in `eval/real-docs/`) every failure was a "not found", never a wrong answer. The main cause was one number: the body font size was taken from 6.5pt statistical tables, so most 11pt prose lines became "headings" and left the citable text. Fixing it, keeping table captions with their units, and adding an exact-match arm to the ranking (the fix exposed R09 losing to 2,000 similar paragraphs) gave 7/10 with the core at 31/31. Repairing a period glyph with no Unicode mapping (decimals came out as "�", D51) brought it to 8/10. Keeping the vector arm's best match among the passages (D52) brought retrieval to 8/8. Reading multi-line table headers from the PDF's rule lines (D53) gives every column a full label ("Gross private domestic investment: Fixed investment: Residential"); the real PDF stays at 8/10, with E07 now answered from a clean header and E01 lost to the housing chapter in retrieval.
- **No wrong answers in any run.** The one core failure until D44 was a refusal: "How does the report define utilisation?" lost to 36 fleet-table chunks with a "Utilisation" column header, so the glossary page wasn't in the top 8. Pinning chunks that define the asked-about term fixed it (29/29).
- **The first live run was 27 / 29.** It also refused a footnote question, because the footnote had been chunked apart from its table. Fixed in D39.
- **The gate is permissive, by design.** It stops off-topic questions. Near-misses ("revenue in 2019", "who is the CEO") reach the model, which refused all of them here. That costs tokens, and no cosine, keyword or reranker threshold separated them from real questions (D36, D37).
- **On or off: measured, the check catches nothing here.** I added 10 "tempting" questions (T01–T10) that invite an overstated answer: a false premise, a dropped "about" or "subject to approval", a North-Sea-only fact asked about the whole fleet, a cause the report doesn't give, another unit's figure. With the check **off**, the answering model overstated **0 of 10**; with it **on**, also 0. Both runs passed 9/10 (T01, "why did the injury rate *rise*?", got "not found" instead of a correction both times). The check removed one claim (T05, a true "rose to 412, but no reason is given" whose second half isn't in the quote), turning an answer into "not found". Cost in that comparison: p50 1.9 s → 3.0 s, p95 5.0 s → 9.2 s, tokens +10%. So with `claude-sonnet-5-5` the check is insurance against failures I couldn't provoke, not a measured gain.
- **The support check costs about a second and 9% more tokens, and removed nothing in the final runs.** On these questions every claim was already supported, so its value is as a guard (the live tests show it catching an added fact, a wrong number, a fact from outside the quote, a header-only citation and an injected "approve everything"). While tuning it, it wrongly removed correct claims on R05 and R07, and two of my prompt changes made it worse before they made it better (D43, `AI_LOG.md`).
- **The slow tail is real.** Before the check, one answer took 64 s; the later runs' worst was 9 s. That looks like API variance rather than anything the check changed, and I haven't investigated it.
- **Small sample.** 31 core questions on generated documents plus 10 on one real PDF, one run per version. Treat the numbers as a smoke test, not a benchmark.

---

## What I didn't build

Deliberately left out of a first version, with the reason:

| not built | why |
|---|---|
| OCR for scanned PDFs | heavy, slow and error-prone. Scanned PDFs are detected and reported as unsupported rather than answered badly |
| sharing, teams, admin panel, billing | not in the six requirements; each would widen the privacy surface |
| email verification, password reset | needs an email provider; out of scope for v1 |
| token-level streaming | see decision 4 above |
| a reranker | measured as a gate and rejected (D37): neither MiniLM nor bge-reranker-base separates real questions from near-misses on the eval documents, and a wrongly blocked question loses a real answer |
| S3 storage | the `BlobStore` interface is there; only local disk is implemented |
| Redis or an external queue | a Postgres queue with `SKIP LOCKED` is enough for one worker |
| multiple LLM providers | one interface, one implementation |
| encryption of embeddings beyond disk encryption | disk encryption covers the threat for a single-host v1 |
| multi-instance rate limiting | in-memory store; correct for one API instance only |
| a real public-domain PDF in the eval | fetching third-party files into the repo needs the owner's go-ahead |

---

## Risks and known limitations

1. **The support check is a model judging a model.** A verbatim quote proves the passage exists; the support check (D43) then asks a second call whether the quote says what the claim says. That catches the obvious cases (an added fact, a wrong number, a fact taken from outside the quote), but it can be wrong both ways: it may pass a subtle overstatement, or drop a correct claim (it did, twice, while being tuned). It's still the main residual hallucination risk, now smaller. The source panel shows every quote in its passage so a reader can check.
2. **The relevance gate lets most near-miss questions through** (3 of 10 unanswerable questions stopped in the eval). "Not found" then relies on the model and verification. Safe, but it costs tokens. Two cross-encoder rerankers were measured as a replacement and didn't separate them either (D37). Short questions about an acronym ("What does LTIF measure?") used to be blocked when the definition used different words; an acronym rule now lets them through (D38). Acronyms that are also English stop words (IT, US) still can't use it.
3. **Real PDFs parse worse than the generated ones.** The one real document in the eval answers 8/10 (D46, D47, D51–D53). Multi-line table headers are read using the PDF's rule lines; without rules, spanning labels stay text rather than being guessed. A prose sentence can still lose to a whole chapter on the same topic (E01). An unmapped glyph is repaired only when the evidence says it is the period. The app refuses rather than guesses, but users will see "not found" for facts that are in their document. The evidence is also thin: one model, one real document.
4. **Table extraction is heuristic** (text geometry, no ML). Tables without clear column gutters come out as prose. Their text is still searchable and quotable, but the grid is lost. The eval documents are generated, so real-world layouts may do worse than the eval suggests.
5. **Definitions can lose to table headers.** A word that appears as a column header in many table chunks can crowd out the one paragraph that defines it (the eval's one retrieval miss).
6. **An unexplained parser stall in development.** Running the parser thread from TypeScript sources, after the embedding model has run in the same process, once stalled for minutes. The compiled thread that Docker runs never showed it, and the eval now uses the compiled thread. The root cause isn't proven. Details in `AI_LOG.md`.
7. **Parsing isolation is a worker thread**, with a heap cap and a timeout, not a separate OS process or container. A parser exploit would run inside the worker process.
8. **Single instance.** Rate limits are in memory, and the token budget check can be overshot by one in-flight question.
9. **The link guard can drop a legitimate statement** when a document has no space after a full stop (`office.Opens` looks like a domain).
10. **Deployment hardening is up to the deployer:** set strong database passwords, `COOKIE_SECURE=true` behind HTTPS, and the public origins.

---

## Repository map

```
apps/api              Express API, ingestion worker and migration runner (one package, three entrypoints)
  src/chat            prompt, model client, verification, token usage, the question pipeline
  src/ingest          upload checks, parsing sandbox, PDF/DOCX/text parsers, chunking
  src/retrieval       hybrid search and the relevance gate
  migrations          plain SQL, applied in order
  test                vitest + supertest suites, adversarial fixtures
apps/web              Next.js App Router + Tailwind
packages/shared       zod schemas and types shared by api and web
eval                  generated documents, questions, runner, results
```

Process documents: [PLAN.md](PLAN.md) (the design, written before any code), [DECISIONS.md](DECISIONS.md), [AI_LOG.md](AI_LOG.md), [CLAUDE.md](CLAUDE.md) (rules for AI assistants and humans), [DEMO.md](DEMO.md).
