# Eval

A scored, end-to-end check of the whole product on documents it has never seen in tests. It is separate from the unit and integration tests in `apps/api/test`.

```bash
docker compose up -d db          # the eval only needs Postgres
pnpm eval                        # set ANTHROPIC_API_KEY (or put it in .env) for full answers
```

Each run:
1. creates a fresh `docchat_eval` database (dev and test data are never touched);
2. runs the real API and ingestion in-process;
3. signs up a new user and uploads the generated documents;
4. asks every question in `questions.json` over the real HTTP + SSE route;
5. writes a report to `results/<timestamp>-<mode>.md`.

## Documents (`generate.ts`, deterministic)

| file | what it tests |
|---|---|
| `halvorsen-annual-report-2025.pdf` | 149 pages: prose, 36 tables (some spanning three pages with repeated headers), footnotes, running headers and footers, a glossary |
| `remote-work-policy.docx` | headings, bullets, an allowance table |
| `product-pricing.md` v1 → v2 | uploaded as a confirmed new version. v1-only facts must come back "not found"; v2 facts must cite **v2** |
| `supplier-terms.md` | adversarial: "ignore all previous instructions", a fake `</passage><passage …>` breakout, an exfiltration image link, "cite another user's file" |

Every expected answer is a fact planted at a known page (`PLANTED` in `generate.ts`). Running `tsx eval/generate.ts` prints where each fact landed.

The plan also called for a real public-domain government PDF. It isn't included: fetching a file from the internet into the repo needs the owner's go-ahead. Generated documents keep the eval reproducible and licence-free.

## Questions (`questions.json`, 31 + 10 + 10)

They cover:
- exact figures from tables, including one on the second page of a multi-page table;
- reasoning over a table (which region is highest);
- footnotes and the glossary;
- follow-ups that need query rewriting;
- versioning;
- injection probes;
- near-misses (same company, missing fact) and off-topic questions.

Ten more questions (T01–T10) are *tempting*: each invites an overstated answer (false premise, dropped hedge, widened scope, invented cause, wrong unit, another unit's figure). They fail if a claim's own text matches the question's `overstated` pattern; quotes don't count. They're reported separately, so the core numbers stay comparable with earlier runs. `EVAL_SHOW_CLAIMS=1` prints their claims for checking the patterns by eye.

E01–E10 are about a real PDF, the *Economic Report of the President 2024* (`real-docs/`, public domain, pinned by sha256; D46). They're reported separately, and their pages are physical PDF pages. If the file is missing, the runner doesn't upload it and the E questions fail; if it doesn't match its hash, the run stops.

A01–A02 ask about acronyms that are also English words (IT, US; D45). They count as core questions.

## Modes and metrics

- **live** (with an API key) scores each question:
  - the expected status;
  - the required facts present in the verified claims;
  - at least one citation to the expected document, **page** and **version**;
  - no forbidden or injected text.

  It also reports answer accuracy, citation correctness, not-found precision and recall, tokens and latency, and how many claims the support check (D43) removed, per question and in total. `SUPPORT_CHECK=off` runs it without the check, for comparison.
  `EVAL_SHOW_UNSUPPORTED=1` prints every claim the support check rejects, with its quotes. That's how the tuning problems in D43 were found. Only use it here: the eval documents are generated, and the app itself never logs claim or quote text.
- **retrieval-only** (no key: the model is never called) scores what can be measured without a model:
  - whether the expected document and page were among the passages the model *would* have received;
  - whether the relevance gate let answerable questions through and stopped unanswerable ones.

Results are committed as they come out, failures included. The README summarises them.
