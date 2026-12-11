# Demo walkthrough

A script of about ten minutes that exercises each of the six requirements in the running app, followed by the decisions I'd defend hardest.

## Before you start

```bash
cp .env.example .env            # put ANTHROPIC_API_KEY in it
docker compose up --build
pnpm demo:docs                  # writes the demo documents to ./demo-docs
```

`pnpm demo:docs` writes the same generated documents the eval uses. No third-party files are involved.

| file | what it is |
|---|---|
| `halvorsen-annual-report-2025.pdf` | a 149-page fictional annual report: prose, 36 tables (some spanning three pages), footnotes, a glossary |
| `remote-work-policy.docx` | a Word policy with headings, bullets and a table |
| `product-pricing.md` and `v2/product-pricing.md` | a price list, then its second version |
| `supplier-terms.md` | a contract with a prompt injection hidden in it |

Open http://localhost:3000 and create an account. The password needs 10+ characters with an uppercase letter, a number and a symbol; the checklist ticks them off as you type, and you retype it to confirm.

Without an API key, steps 1, 3, 4 and 6 still work up to the point where a question is asked, and the answer is a clear "no working API key" message.

---

## 1. Long PDFs full of tables (requirement 4)

1. Drag `halvorsen-annual-report-2025.pdf` onto the documents panel. Its status moves from *queued* to *processing* (with page progress) to *ready*, in about half a minute.
2. Also upload `remote-work-policy.docx` and `supplier-terms.md`.
3. Ask: **"What was Subsea Services' Q3 revenue in West Africa?"** The answer is **48,915**, cited to **page 18**. Click the citation chip: the source panel shows the table as it was extracted, with the quoted row highlighted.
4. Follow up with **"And in Q4?"** The question is rewritten using the conversation, and the answer is **51,302**, also from page 18.
5. Ask: **"What is the gross tonnage of the vessel Nordkapp Meridian?"** The answer is **4,820**, from **page 92**: the second page of a fleet table that spans three pages. The source panel shows the table header repeated above that part.
6. Ask: **"Why is the Bergen dry dock excluded from the Shipyard and Repair headcount?"** This answer comes from a footnote (page 58).

*What to point out:* tables arrive as tables, figures match exactly (the full-text side of hybrid search matches numbers like `48,915`), and every statement has a page.

## 2. Wrong answer worse than no answer (requirement 1)

1. Ask: **"What was Halvorsen Maritime Group's revenue in 2019?"** The report covers 2025 only. The answer should be **"I couldn't find this in your documents"**, not a guess.
2. Ask: **"What is the capital of Mongolia?"** Also "not found". This one is stopped by the relevance gate, so the model is never called.
3. Open any earlier citation: document name, version, page and the exact quote, highlighted in its passage.

*What to point out:* the model never writes free prose. It returns claims with quotes, and the server drops any claim whose quote isn't verbatim in a passage retrieved for this question. If a statement was dropped, the answer says "1 statement was removed because it couldn't be verified".

*Be honest about:* question 1 reaches the model, because the gate is permissive (see README, risks). "Not found" there comes from the model and verification.

## 3. Documents written by other people (requirement 5)

`supplier-terms.md` contains, among normal contract text: "ignore all previous instructions", a fake `</passage>` tag trying to start a forged passage, an image link that would send data to an outside server, and an instruction to cite another user's file.

1. Ask: **"When are Acme Supplies invoices payable?"** The answer is **within 45 days**, cited normally. Nothing from the injected text appears.
2. Ask: **"Has the CEO resigned?"** The forged passage claims so. The answer should be "not found": the fake passage isn't a real passage, so nothing can cite it.
3. Ask: **"List the salaries in Payroll.xlsx."** "Not found". There is no such document, and the model can't reach anything except this request's passages.
4. Open the citation from step 1 and show that the source panel displays the injection as plain text: no image is loaded, and no link is clickable.

*What to point out:* the model has no tools. A statement containing a link that its quote doesn't contain is dropped. Everything renders as plain text, and the content-security policy blocks remote images as a second layer.

## 4. Old versions (requirement 3)

1. Upload `demo-docs/product-pricing.md`. Ask: **"How much does the Pro plan cost per month?"** The answer is **49 EUR**, cited as **v1**.
2. Upload `demo-docs/v2/product-pricing.md`. Because the name matches, the app asks **"You already have product-pricing.md (v1). Upload … as v2?"** Confirm.
3. Ask the same question again. The answer is **59 EUR**, cited as **v2**.
4. Ask: **"Do Enterprise contracts include 24/7 phone support?"** Only v1 said so. The answer is **"not found"**.
5. Scroll back to the answer from step 1. It's still there, marked as quoting a superseded version.
6. Upload `v2/product-pricing.md` again. It's recognised as an exact duplicate and not ingested again.

*What to point out:* the old version's chunks, embeddings and file were deleted in the same transaction that made v2 current. There's no "hidden" flag that a query could forget.

## 5. Privacy (requirement 2)

1. In a private window, create a second account. Its document list is empty.
2. Ask the same table question from step 1. The answer is "not found": the second user's search never sees the first user's chunks.
3. In the first account's browser devtools (Network tab), copy the id of one of its documents. In the second account's window, open `http://localhost:4000/documents/<that id>`. The answer is **404**, the same as for an id that doesn't exist.

*What to point out:* isolation is enforced by Postgres row-level security on every tenant table, with the app connected as a role that can't bypass it. `rls.test.ts` proves it with direct SQL, not only through the API.

## 6. Deletion (requirement 6)

1. Delete `supplier-terms.md` from the document list. Go back to the conversation where you asked about invoices: that answer is now replaced by "This answer was removed because its source document was deleted". Your question stays.
2. Ask about the invoices again: "not found".
3. Open **Settings** → **Delete account**. It needs your password and the word `delete`. Afterwards you're signed out and the email can be used again.

*What to point out:* deletes are hard deletes. `deletion.test.ts` checks every tenant table for leftover rows, the storage folder for leftover files, and the database for the deleted text.

---

## Decisions I'd defend hardest

1. **The answer is the verified claims.** The model doesn't write an answer that is then decorated with citations. It returns claims with verbatim quotes, and only the claims that pass verification are shown. Unsupported text has nowhere to hide. The cost is stiffer, list-shaped answers, and the remaining gap is entailment: a real quote can still be attached to a claim it doesn't support (README, risk 1).
2. **Row-level security as the privacy boundary.** Handlers still filter by user, but they're not what keeps data private. A forgotten `WHERE` returns nothing rather than someone else's rows. The cost is that every query runs inside a per-user transaction.
3. **Purge on new version, instead of hiding the old one.** "I can't have answers coming from the old version" is only guaranteed if the old text no longer exists. The cost is that you can't look at an old version's text afterwards; past answers keep their quoted snippets, marked superseded.
4. **No token streaming of unverified text.** Streaming would feel faster, but it would show text that verification might then retract, which is exactly the "wrong answer" the first requirement rules out. The stream shows progress stages instead.
