# AI_LOG

A truthful record of places where the AI assistant (Claude Code) was wrong, was corrected, or where a test, eval or tool caught a wrong assumption. Each entry gives what happened, how it was caught, and how it was fixed. Nothing here is invented; small slips are recorded too.

---

## 2026-12-10: Milestone (a), shell invocation of pnpm through a variable

- **What I did wrong:** corepack was available but pnpm was not installed globally, so I set `P="corepack pnpm@9.15.0"` and ran `$P add …`. The shell is zsh, which does **not** word-split unquoted variables the way bash does. zsh looked for a single command literally named `corepack pnpm@9.15.0`, and every install failed. In the same command, `@app/shared@workspace:*` was unquoted, and zsh treated `*` as a glob ("no matches found").
- **How it was caught:** the command output showed `command not found: corepack pnpm@9.15.0` and `no matches found`, and `package.json` still had no dependencies.
- **Fix:** created a tiny `pnpm` shim script (`exec corepack pnpm@9.15.0 "$@"`) on `PATH` and quoted workspace specifiers. The lesson is now in CLAUDE.md: if `pnpm` isn't installed, use `corepack pnpm`.

## 2026-12-10: Milestone (b), a test that read the cookie from the wrong place

- **What I did wrong:** in the "logout revokes the session" test, I tried to capture the session cookie by calling `res.request.getHeader("Cookie")` on a supertest response. I assumed the request object exposed the cookie that supertest's agent had attached. It doesn't, so the "stolen" cookie was an empty string. If the assertion hadn't been there, the test would have "proved" revocation by replaying *no* cookie at all, which would pass whether or not logout worked.
- **How it was caught:** the guard assertion `expect(stolen).toContain("sid=")` failed on the first run (26/27 passing).
- **Fix:** the `signUp()` test helper now returns the raw `sid=` cookie taken from the signup response's `Set-Cookie`. The test was also strengthened: it first proves the copied cookie *works* (200 on `/auth/me`), and only then checks it's rejected (401) after logout and that the session row is gone. Without the "works before" step, a broken cookie would make the test pass vacuously.

## 2026-12-10: Milestone (d), assumed `--import tsx` would load a TypeScript worker thread

- **What I did wrong:** the parser sandbox runs untrusted files in a `worker_thread`. For the TypeScript-source path (tests and `tsx` dev), I assumed `new Worker("parse-thread.ts", { execArgv: ["--import", "tsx"] })` would register tsx's loader in the thread before its entry file loaded. On Node 22.12 it doesn't: the entry is resolved first.
- **How it was caught:** the sandbox smoke run failed with an opaque `SandboxTypeError`. I had deliberately reduced sandbox errors to their class name so document text can't leak through error messages. Running the thread directly showed `ERR_UNKNOWN_FILE_EXTENSION ".ts"`.
- **Fix:** under TypeScript sources, the thread now boots through a three-line JS shim (`eval: true`). The shim imports `tsx/esm/api`, calls `register()`, then imports the `.ts` entry. Production uses the bundled `dist/parse-thread.js` and needs no loader. Side lesson: deliberately opaque errors need a debugging path; keep the raw-thread repro in mind when they fire.

## 2026-12-10: Milestone (d/e), fire-and-forget progress writes raced the final commit

- **What I did wrong:** in (d) I had the ingest processor report parse progress without awaiting the DB write ("it's only progress"). In (e) I did the same for embedding batches.
- **How it was caught:** the existing ingestion test asserts `progress: null` on a ready version. It failed in (e): the last "5/5 chunks" write landed *after* the transaction that marked the version ready. The UI would have shown a ready document with a stale progress bar. The (d) version had the same race; it was just less likely to lose.
- **Fix:** progress writes are still not awaited inline, but the processor collects them and awaits all of them before the final transaction.

## 2026-12-10: Milestone (e), wrong assumption about where a pinned model is cached

- **What I did wrong:** I pinned the embedding model to a Hugging Face commit. My checksum script looked for files at `<dir>/<model>/…`, and it passed locally only because that layout already existed from an earlier unpinned download. In a clean Docker build, a pinned download lands in `<dir>/<model>/<revision>/…`, and the build failed.
- **Second wrong assumption:** I then assumed transformers.js would read that revision cache back when downloads are disabled. It doesn't: an offline load failed with an unhelpful `reading 'tokenizer_config'` error.
- **Fix:** the fetch script copies the verified files into a plain local-model layout. It then *proves* an offline load works before the image build succeeds, so this failure mode now fails the build instead of the running worker. Lesson: verify build scripts from a clean directory, not my warm local cache.

## 2026-12-10: Milestone (f), `WHERE id IN ()` on a conversation's first question

- **What I did wrong:** `loadMessages(tx, …, ids)` passed `ids` straight into Kysely's `where("id", "in", ids)`. The first question in a conversation has no history, so `ids` was `[]`, which generates `IN ()`, a Postgres syntax error.
- **How it was caught:** the first end-to-end SSE tests all came back with an `error` event instead of an answer. The route deliberately reports only "internal" (logs are silent in tests, and error text never reaches the client), so I called the pipeline directly in a scratch test to see the SQL error.
- **Fix:** return `[]` early for an empty id list. Every SSE test now asserts the exact stage sequence, so an error event can't pass silently.

## 2026-12-10: Milestone (f), a `useEffect` arrow that returned a value

- **What I did wrong:** I wrote the chat auto-scroll as `useEffect(() => ref.current?.scrollIntoView({…}), deps)`. In the browser pane, `scrollIntoView` returns a Promise, so the effect "returned" it. On the next stage change, React called that Promise as the cleanup function and the page crashed (`h is not a function`).
- **How it was caught:** the TypeScript check and all API tests passed. Only the manual browser check found it: the page died as soon as the first progress stage arrived. The console stack pointed into React's effect commit.
- **Fix:** braces around the effect body, plus a comment explaining why. A grep found no other effect written as an expression-bodied arrow.

## 2026-12-10: Milestone (g), the UI read the conflict document from the wrong place

- **What I did wrong:** the new-version confirm flow read `error.document` from the 409 body. The API's error handler nests extra data under `error.details`, so the real path is `error.details.document`. The UI would have silently skipped the confirm card when the server (not the preflight) detected the name clash, for example in a race.
- **How it was caught:** before running anything, I checked the error handler's response shape against the UI code. TypeScript couldn't catch it because the body is parsed as an untyped cast.
- **Fix:** the UI reads `error.details.document`. The versioning test asserts that exact path, so the contract is pinned on the server side.

## 2026-12-10: Milestone (g), wrong blob path in the first versioning tests

- **What I did wrong:** the new tests checked for files at `<blobDir>/<userId>/<versionId>`, but `LocalBlobStore` stores them under `<blobDir>/objects/`. Three tests failed. In two of them, "file is gone" would have passed for the wrong reason if I hadn't also asserted that the file existed *before* the new version.
- **How it was caught:** the first run failed on the "exists before" assertion and on `ENOENT` from `readdir`.
- **Fix:** corrected the path. The before/after pair of assertions stays.

## 2026-12-10: Milestone (h), an empty storage folder outlived the deleted account

- **What I did wrong:** account deletion removed every file through the outbox, but left `objects/<userId>/` behind as an empty directory. No content leaked, but a folder named with the deleted user's id stayed on disk, which isn't "gone". My first test only counted files in that folder, so an empty folder passed.
- **How it was caught:** after deleting the test account in the browser, I listed the dev stack's blob folders and matched each against the `users` table. One had zero files and no user.
- **Fix:** `BlobStore.removeOwner(userId)` (`rmdir`, not recursive, so it never bypasses the outbox) runs after the drain. The test now asserts the folder doesn't exist. I removed the leftover dev folder by hand.

## 2026-12-10: Milestone (h), the leftover-content search wasn't scoped to the user under test

- **What I did wrong:** the deletion tests search all text columns for a unique marker from the deleted document. The first version searched the whole database, so the account test failed on chunks owned by *other* test users who had uploaded the same fixture.
- **How it was caught:** one failing test reported `chunks` while its per-table user counts were all zero, which pointed to someone else's rows.
- **Fix:** the search is scoped to the user under test. Isolation between users is proved separately by the per-table counts and the bystander-user checks.

## 2026-12-10: Milestone (h), a `confirm` state variable shadowed `window.confirm`

- **What I did wrong:** the delete handler in `DocumentsPanel` called `confirm(...)`, but the component already has a `confirm` state variable for the new-version card.
- **How it was caught:** TypeScript ("not callable") before anything ran.
- **Fix:** call `window.confirm` explicitly.

## 2026-12-10: Milestone (j), the first link guard only knew a fixed list of top-level domains

- **What I did wrong:** my first version of the "no unquoted links in statements" rule (D33) detected bare domains only for a hard-coded list of TLDs (`.com`, `.io`, `.ru`, …). An attacker can pick any TLD, so `evil.example` (or `.site`, `.online`, …) slipped through.
- **How it was caught:** the injection test's "obedient model" case wrote `details at evil.example` into an otherwise well-cited statement, and the statement survived verification.
- **Fix:** a bare domain is now any `name.tld` with a 2–24 letter TLD. Common document file names and dotted abbreviations are excluded explicitly, and the trade-off (a missing space after a full stop can trip it) is written down in D33.

## 2026-12-10: Milestone (j), the first eval run lost 24 minutes to a stalled parser thread

- **What happened:** in the first eval run, a 2 KB DOCX failed with "took too long to process", while the 149-page PDF before it ingested fine. The single attempt was logged at 1,009 s against a 300 s timeout. A standalone repro (embed first, then parse a DOCX in the sandbox) once took 232 s against a 15 s timeout. Later repros of the same sequence finished in about 1 s.
- **What I know:** it only happens when the parser thread runs from TypeScript sources through the tsx loader shim, in a process where the ONNX embedder has already run. The timeout firing minutes late suggests the main event loop itself was held up, not just the thread. The built parser thread (what Docker and production run) never showed it, and the same DOCX ingested in 3 s on the Docker stack. **I have not proven the root cause.**
- **My mistake:** I wrote the eval runner to run ingestion from sources without first checking that the source-mode sandbox behaves like the built one under the embedder. I also launched a 24-minute run with no progress output, so the failure only showed at the end.
- **Fix:** the sandbox accepts a compiled `parse-thread.js` (`PARSE_THREAD_JS`, set via config). The eval builds and uses it, so it exercises the same thread as production. That thread also no longer inherits tsx's loader flags. The vitest suite still runs the source-mode thread and has not hit the stall.

## 2026-12-10: Milestone (k), the docs said eval results were committed, but they were gitignored

- **What I did wrong:** in milestone (j) I wrote in `DECISIONS.md` (D35) and `eval/README.md` that eval results are committed as they come out, failures included. But `eval/results/` had been in `.gitignore` since the scaffold, so the first report was never committed, and I told the user "the report is in eval/results/" without checking that it was tracked.
- **How it was caught:** while writing the README in (k), `git check-ignore` showed the report was ignored, contradicting D35.
- **Fix:** `eval/results/` is no longer ignored and the retrieval-only report is committed. The ignore entry now covers `demo-docs/`, the generated files for `DEMO.md`.

## 2026-12-10: after (k), settings documented in `.env.example` never reached the containers

- **What I did wrong:** `docker-compose.yml` passed only some settings to the API and worker. `LLM_DAILY_TOKEN_BUDGET`, the rate limits and the retrieval settings were documented as configurable, but setting them in `.env` did nothing.
- **How it was caught:** the user asked how to cap spending on their API credit, and checking the answer against the compose file showed the budget variable was never passed through.
- **Fix:** compose passes every documented setting, with the same defaults as `config.ts` (an empty string would have become 0, which means "no cap").

## 2026-12-11: conversation timestamps came from two different clocks

- **What I did wrong:** new conversations got `updated_at` from Postgres (`DEFAULT now()`), but later updates used the app's `new Date()`. When the two clocks disagree, the conversation list is ordered wrongly.
- **How it was caught:** a test that had always passed failed right after Docker Desktop was restarted. It passed again once the clocks agreed, so I reproduced it by faking the app clock one hour ahead rather than calling it a flake.
- **Fix:** all conversation `updated_at` writes use the database's `now()`, with a regression test.

## 2026-12-11: password strength bar used an inline style the CSP blocks

- **What I did wrong:** the new strength bar set its width with a `style` attribute. The app's CSP allows styles only with a nonce, so the browser blocked it and the bar never filled. The tests and the typecheck couldn't catch it; I hadn't opened the page in a browser before calling the feature done. The checklist also showed "Not a common password" as met on an empty field.
- **How it was caught:** the first browser check of sign-up showed a CSP violation in the console.
- **Fix:** the bar uses fixed Tailwind width classes (`w-0` to `w-full`), and every checklist item stays unmet until something is typed.

## 2026-12-11: support check (D43), two prompt changes made results worse before they helped

- **What I did wrong:**
  - My first checker prompt said "when in doubt, answer not supported". That made it drop correct claims: R05's comparison, and later R07's footnote restatement.
  - My fix for R05 told the answering model to quote "from its header row through the last row" for tables. I worded it so it read as applying to every table claim, not just comparisons. The model then cited only the header row for single values, and R03/R04 lost their answers.
  - The eval went from 28/29 to 27/29, then to 26/29, before I looked at what was being rejected.
- **How it was caught:** the eval's new per-question "support check removed N claims" note. Then a debug flag (`EVAL_SHOW_UNSUPPORTED=1`) printed the rejected claims and quotes, which showed the header-only citation and the footnote.
- **Fix:** separate instructions for single values (the row, plus the header as its own citation) and comparisons (the whole table); the checker may read a footnote with its table and accepts plain restatements; "when in doubt" removed. Back to 28/29 in two runs, nothing removed. Both cases are now live tests. All five runs are committed, including the worse ones.

## 2026-12-11: real-PDF parser fix, a stale bundle and a deleted report

- **Stale build:** I evaluated the body-size fix without rebuilding `apps/api/dist`, which the eval's parser thread runs from. The run used the old parser and I nearly read its results as the fix's. Caught because E01's failing quote was still the old fragment. While rebuilding I also ran `tsc` with an output dir by mistake, which wrote stray `dist/src` and `dist/test` (removed; build output only).
- **Deleted a real result:** before the final run I deleted the report of the valid "fix 1 only" run (30/31 core, R09 regressed) along with the invalid one. The project rule is that results are committed as they come out, failures included. Its numbers are in D47 from the run's console output; the file itself is gone.
- **Regression found, not hidden:** fix 1 alone broke R09 (a core question). The cause was a ranking flaw that real data exposed; fixed with the exact-match arm (D47), with a test that fails without it.
- **A test that didn't test:** my first exact-arm test passed with the arm off. Reworked it until it failed without the arm (one result slot, where the exact match has to beat a chunk ranked high in both lists).

## 2026-12-11: interface polish

- **Blur that wasn't there:** I wrote both `backdrop-filter` and `-webkit-backdrop-filter` on the glass classes. The minifier kept only the prefixed one, so production had no blur. The screenshots looked plausible, so I only caught it by reading the computed style. Fixed by writing the standard property only (D48).
- **Popover too transparent:** the first glass popover let the dark message bubbles show through and hurt legibility. It now uses a more opaque variant.
- Checked in the rebuilt production container (strict CSP) in light, dark and mobile sizes: sign-up, upload, ask, citation, scope picker, drawer, password change and account deletion (on a throwaway account, deleted afterwards). No console errors. Reduced motion was checked only by confirming the rule ships in the CSS; I had no way to emulate the setting in the browser.

## 2026-12-11: theme setting, reduced-motion check

- My first reduced-motion probe "proved" less than it seemed. The scripted sign-in was missing the CSRF header (403), so `/settings` and `/app` were only loading screens. It also sampled 60 ms after navigation, before the page had painted. Rerun with the header, sampling two frames after each page's real content appeared: the results are in D49. One sample on `/settings` showed faded elements under reduce, but it didn't reproduce in three fresh loads.
- The browser pane was hidden during the checks, so its screenshots lagged behind the page; two looked blank mid-load. I confirmed the page state through the DOM instead of trusting those screenshots.

## 2026-12-11: bolder interface; Docker ran out of disk again

- The user found the D48 polish "simple with no animations". Their Mac doesn't have Reduce motion turned on, so the effects did run; they were just too subtle. I should have made them visible enough to notice the first time.
- My repeated web-image rebuilds (four in one evening) left old images and build cache that filled the disk to 1.4 GB free. Docker Desktop stopped, which took the API down mid-check: the test question failed with "connection interrupted" (`ERR_CONNECTION_REFUSED`). It wasn't the frontend. I checked the sign-in page on a local dev server instead. The pending-answer orb and the claims appearing one by one were not seen in a live answer.

## 2026-12-12: multi-line table headers

- **Classified labels by width first.** My first version called any label overlapping two columns a spanning label. The comparison over the whole report showed narrow spanning labels ("Exports" over three columns) attached to one column, and ordinary labels pushed out of tables. Rules now decide (D53).
- **Dropped text silently.** A label over a column with no figures, and labels centred away from their right-aligned figures, vanished from the output. Caught by comparing every page's figures before and after (pages 97 and 464); such labels are now kept as text.
- **Shipped-looking headers over merged cells.** After the header fix, some cells still held several figures ("71,410 70,499 911") under a now-clear column label, which is worse than the old garbled header. Found in the per-page review; split before going further.
- **Cost found by the eval, not by me.** The full headers nearly doubled the report's chunks and knocked E01 out of retrieval. I measured chunk counts only after the first eval run. Fixed the count (row allowance), the repetition in the index and the crowding; E01 is still lost, and that is reported as is.
- **One fix tried and reverted:** length-normalised word scores for tables brought E01 back but pushed E07's page out.

