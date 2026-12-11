import { rm } from "node:fs/promises";
import type { Express } from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withUser, type Db } from "../src/db/client.js";
import { createIngestProcessor } from "../src/ingest/processor.js";
import { runOneJob } from "../src/jobs/runner.js";
import { acronyms, definitionPattern, definitionTerm, exactTokens, orQueryText, retrieve, tableHeader, wordsOutsideCodes, type RetrievalOptions } from "../src/retrieval/search.js";
import { LocalBlobStore } from "../src/storage/blobStore.js";
import { makeLongTablePdf, makeReportPdf } from "./fixtures.js";
import { appDb, makeApp, ownerDb, signUp, tempBlobDir, testConfig, testEmbedder, upload, type TestUser } from "./helpers.js";
import { HANDBOOK_MD, IRRELEVANT_QUESTIONS, RELEVANT_QUESTIONS } from "./retrieval-fixtures.js";

const OPTS: RetrievalOptions = { candidates: 40, topK: 8, rrfK: 60, minCosine: testConfig().RETRIEVAL_MIN_COSINE };

describe("hybrid retrieval", () => {
  let db: Db;
  let owner: Db;
  let app: Express;
  let blobDir: string;
  let alice: TestUser;
  let bob: TestUser;
  const docs: Record<string, string> = {};
  const embedder = testEmbedder();

  const search = (u: TestUser, q: string, o: Partial<RetrievalOptions> = {}) =>
    withUser(db, u.id, (tx) => retrieve(tx, u.id, q, embedder, { ...OPTS, ...o }));
  const drain = async () => {
    const deps = { db, blobs: new LocalBlobStore(blobDir), config: testConfig({ BLOB_DIR: blobDir }), processor: createIngestProcessor({ embedder }), workerId: "t" };
    while (await runOneJob(deps));
  };
  const add = async (u: TestUser, name: string, body: string | Buffer) => {
    const res = await upload(u, name, body);
    docs[`${u.email}:${name}`] = res.body.document.id;
    return res.body.document.id as string;
  };

  beforeAll(async () => {
    db = appDb();
    owner = ownerDb();
    blobDir = await tempBlobDir();
    app = makeApp(db, { BLOB_DIR: blobDir });
    alice = await signUp(app);
    bob = await signUp(app);
    await add(alice, "handbook.md", HANDBOOK_MD);
    await add(alice, "report.pdf", makeReportPdf());
    await add(alice, "inventory.pdf", makeLongTablePdf(150));
    await drain();
  }, 120_000);
  afterAll(async () => {
    await db.destroy();
    await owner.destroy();
    await rm(blobDir, { recursive: true, force: true });
  });

  it.each(RELEVANT_QUESTIONS)("passes the gate and finds the answer for: %s", async (q) => {
    const r = await search(alice, q);
    expect(r.gate.passed).toBe(true);
    expect(r.chunks[0]!.docName).toBe("handbook.md");
  });

  it("puts the right passage first for a paraphrased question", async () => {
    const r = await search(alice, "When does dental coverage begin?");
    expect(r.gate.reason).toBe("vector");
    expect(r.chunks[0]!.content).toContain("Dental cover starts after 90 days");
    expect(r.chunks[0]!.headingPath).toBe("Northwind Employee Handbook > Benefits");
  });

  it.each(IRRELEVANT_QUESTIONS)("refuses (gate closed, no chunks) for: %s", async (q) => {
    const r = await search(alice, q);
    expect(r.gate.passed).toBe(false);
    expect(r.chunks).toEqual([]);
    expect(r.gate.maxCosine).toBeLessThan(OPTS.minCosine);
  });

  it("finds an exact figure in a table through the lexical arm", async () => {
    const r = await search(alice, "Which region had 830,100?");
    expect(r.gate.passed).toBe(true);
    expect(r.chunks[0]!.kind).toBe("table");
    expect(r.chunks[0]!.content).toContain("| Europe | 830,100 |");
    expect(r.chunks[0]!.lexRank).toBe(1);
  });

  it("a figure doesn't vouch for itself: a known figure plus unrelated words stays closed", async () => {
    // 830,100 is in the report, but nothing else in the question is in any document.
    const r = await search(alice, "Who won the football World Cup final in 830,100?");
    expect(r.gate.maxCosine).toBeLessThan(OPTS.minCosine);
    expect(r.gate.passed).toBe(false);
    expect(r.chunks).toEqual([]);
  });

  it("a question made only of a figure still opens the gate on that figure", async () => {
    const r = await search(alice, "And 830,100?");
    expect(r.gate.passed).toBe(true);
    expect(r.chunks[0]!.content).toContain("| Europe | 830,100 |");
  });

  it("an acronym the documents contain opens the gate, even when the question's other words aren't there", async () => {
    // minCosine 0.99 switches the vector rule off, so only a lexical rule can open the gate.
    const carol = await signUp(app);
    await add(carol, "glossary.md", "# Glossary\n\nDay rate: the daily fee a customer pays.\n\nLTIF: lost-time injuries per million hours worked.\n");
    await drain();
    const strict = { minCosine: 0.99 };
    const hit = await search(carol, "What does LTIF measure?", strict); // "measure" is in no document
    expect(hit.gate).toMatchObject({ passed: true, reason: "lexical_acronyms" });
    expect(hit.chunks.some((c) => c.content.includes("LTIF: lost-time injuries"))).toBe(true);
    // Every acronym must be there: one missing keeps it closed.
    expect((await search(carol, "Is LTIF part of the KPI dashboard?", strict)).gate.passed).toBe(false);
    expect((await search(carol, "What does KPI measure?", strict)).gate.passed).toBe(false);
  });

  it("hybrid finds an exact code that vector search alone ranks poorly", async () => {
    // 150 near-identical SKU rows split across several table chunks: embeddings can't tell them apart.
    const r = await search(alice, "How many units of SKU-0137?");
    const hit = r.chunks.find((c) => !c.stitched && c.content.includes("| SKU-0137 |"))!;
    expect(hit).toBeDefined();
    expect(hit.lexRank).toBe(1);
    expect(r.chunks[0]!.id).toBe(hit.id);
    expect(hit.vecRank === null || hit.vecRank > 1).toBe(true);
  });

  it("stitches neighbouring parts of a split table, each with the same header", async () => {
    const r = await search(alice, "How many units of SKU-0137?");
    const hit = r.chunks.find((c) => c.content.includes("| SKU-0137 |"))!;
    const stitched = r.chunks.filter((c) => c.stitched);
    expect(stitched.length).toBeGreaterThan(0);
    for (const s of stitched) {
      expect(s.versionId).toBe(hit.versionId);
      expect(tableHeader(s.content)).toBe(tableHeader(hit.content));
    }
  });

  it("scopes to the requested documents", async () => {
    const r = await search(alice, "What was Europe revenue in Q2?", { documentIds: [docs[`${alice.email}:handbook.md`]!] });
    expect(r.chunks.every((c) => c.docName === "handbook.md")).toBe(true);
  });

  it("never returns another user's chunks, even for the identical question", async () => {
    expect((await search(bob, "How many days of annual leave do I get per year?")).chunks).toEqual([]);
    await add(bob, "bob-notes.md", "# Bob\n\nBob's team gets 30 days of annual leave per year.");
    await drain();
    const r = await search(bob, "How many days of annual leave do I get per year?");
    expect(r.chunks.length).toBeGreaterThan(0);
    expect(r.chunks.every((c) => c.docName === "bob-notes.md")).toBe(true);
    // Passing Alice's document ids as scope yields nothing for Bob.
    const scoped = await search(bob, "annual leave", { documentIds: [docs[`${alice.email}:handbook.md`]!] });
    expect(scoped.chunks).toEqual([]);
  });

  it("ignores retired and not-ready versions", async () => {
    const id = docs[`${alice.email}:handbook.md`]!;
    const v = await owner.selectFrom("document_versions").select("id").where("document_id", "=", id).executeTakeFirstOrThrow();
    await owner.updateTable("document_versions").set({ status: "processing" }).where("id", "=", v.id).execute();
    expect((await search(alice, "When does dental coverage begin?")).chunks.some((c) => c.docName === "handbook.md")).toBe(false);
    await owner.updateTable("document_versions").set({ status: "ready", retired_at: new Date() }).where("id", "=", v.id).execute();
    expect((await search(alice, "When does dental coverage begin?")).chunks.some((c) => c.docName === "handbook.md")).toBe(false);
    await owner.updateTable("document_versions").set({ retired_at: null }).where("id", "=", v.id).execute();
  });
});

describe("query sanitising", () => {
  it("builds the OR query from words only, so tsquery syntax can't be injected", () => {
    expect(orQueryText("a & !b | c:* <-> (d)")).toBe("a | b | c | d");
    expect(orQueryText("'; drop table chunks; --")).toBe("drop | table | chunks");
    expect(orQueryText("")).toBe("");
  });

  it("extracts figures and codes for exact matching", () => {
    expect(exactTokens("Is clause 4.2(b) about $1,250,000 or SKU-0042, in 2025?")).toEqual(["4.2(b)", "$1,250,000", "SKU-0042", "2025"]);
    expect(exactTokens("no numbers here")).toEqual([]);
  });

  it("separates a question's other words from its figures and codes", () => {
    expect(wordsOutsideCodes("Who won the 2018 World Cup?")).toBe("Who | won | the | World | Cup");
    expect(wordsOutsideCodes("How many units of SKU-0137?")).toBe("How | many | units | of");
    expect(wordsOutsideCodes("830,100?")).toBe("");
  });

  it("finds acronyms, but not codes, capitalised words or single letters", () => {
    expect(acronyms("What does LTIF measure, and is EBITDA's margin in the KPI?")).toBe("LTIF EBITDA KPI");
    expect(acronyms("What was Q4 revenue for SKU-0137 in Bergen? I ask.")).toBe("");
    expect(acronyms("Who runs IT in the US?")).toBe("IT US");
  });
});

// D44: a definition question must reach the line that defines the term, even when dozens of
// table chunks name the term in a column header (the eval's R11 miss).
const FLEET_MD = [
  "# Fleet review",
  ...Array.from({ length: 30 }, (_, i) =>
    `## Region ${i + 1} fleet\n\n| Vessel | Built | Utilisation |\n| --- | --- | --- |\n| Vessel ${i + 1}A | 2010 | ${60 + i}% |\n| Vessel ${i + 1}B | 2012 | ${61 + i}% |`,
  ),
  "## Glossary",
  "Day rate: the daily fee a customer pays to charter a vessel.",
  "Utilisation: the share of calendar days in the year on which a vessel was on hire to a customer.",
  "Off-hire: a day on which a vessel earns no charter income.",
].join("\n\n");

describe("definition questions", () => {
  let db: Db;
  let owner: Db;
  let blobDir: string;
  let carol: TestUser;
  const embedder = testEmbedder();
  const search = (q: string) => withUser(db, carol.id, (tx) => retrieve(tx, carol.id, q, embedder, OPTS));

  beforeAll(async () => {
    db = appDb();
    owner = ownerDb();
    blobDir = await tempBlobDir();
    const app = makeApp(db, { BLOB_DIR: blobDir });
    carol = await signUp(app);
    await upload(carol, "fleet.md", FLEET_MD);
    const deps = { db, blobs: new LocalBlobStore(blobDir), config: testConfig({ BLOB_DIR: blobDir }), processor: createIngestProcessor({ embedder }), workerId: "t" };
    while (await runOneJob(deps));
  }, 120_000);
  afterAll(async () => {
    await db.destroy();
    await owner.destroy();
    await rm(blobDir, { recursive: true, force: true });
  });

  it.each(["How does the fleet review define utilisation?", "What does utilisation mean?", "What is utilisation?", "Definition of utilisation"])(
    "pins the defining line first for: %s",
    async (q) => {
      const r = await search(q);
      expect(r.gate.passed).toBe(true);
      expect(r.chunks[0]!.definition).toBe(true);
      expect(r.chunks[0]!.content).toContain("Utilisation: the share of calendar days");
      expect(r.chunks.filter((c) => c.definition).length).toBeLessThanOrEqual(2);
    },
  );

  it("leaves ordinary questions alone, even ones that mention the term", async () => {
    const r = await search("Which vessel in region 7 had the highest utilisation?");
    expect(r.chunks.some((c) => c.definition)).toBe(false);
  });

  it("only pins a chunk that defines the term, not one that merely names it", async () => {
    const r = await search("What is a charter?");
    expect(r.chunks.some((c) => c.definition)).toBe(false);
  });
});

describe("definition question parsing", () => {
  it("finds the term in definition phrasings", () => {
    expect(definitionTerm("How does the annual report define utilisation?")).toBe("utilisation");
    expect(definitionTerm("What does LTIF stand for?")).toBe("LTIF");
    expect(definitionTerm("What does 'off-hire' mean?")).toBe("off-hire");
    expect(definitionTerm("What is meant by day rate?")).toBe("day rate");
    expect(definitionTerm("What counts as an off-hire day?")).toBe("off-hire day");
    expect(definitionTerm("What is a day rate?")).toBe("day rate");
    expect(definitionTerm("What is EBITDA?")).toBe("EBITDA");
    expect(definitionTerm("definition of the term core hours")).toBe("core hours");
  });

  it("ignores ordinary questions", () => {
    for (const q of [
      "What is the Pro plan price?",
      "What is your refund policy?",
      "What was group revenue in 2025?",
      "How many employees did the group have?",
      "What is the gross tonnage of the vessel Nordkapp Meridian?",
      "Which region had the highest Q4 revenue?",
    ]) expect(definitionTerm(q), q).toBeNull();
  });

  it("escapes the term, so the pattern's shape can't be changed by the question", () => {
    const p = definitionPattern("a.b|c (x)");
    expect(p).toContain("a\\.b\\|c\\s+\\(x\\)");
    expect(new RegExp(p.replace(/\\n/g, "\n"), "i").test("Note.\nA.b|c (x): something")).toBe(true);
  });
});

// D45: acronyms that are also English words. "IT" is a stop word to Postgres's English search
// and "US" is stored as the pronoun "us", so they're matched in capitals only.
const OFFICE_MD = [
  "# Office guide",
  "## Weather",
  "It rains often in Bergen, and it is usually windy in autumn. Tell us if it floods, or if the car park is closed as a result.",
  "## Support",
  "The IT service desk resets passwords and issues laptops within five working days.",
  "## Locations",
  "Our US office is in Houston and employs 214 people.",
].join("\n\n");

describe("acronyms that are also English words", () => {
  let db: Db;
  let owner: Db;
  let blobDir: string;
  let dan: TestUser;
  const embedder = testEmbedder();
  const search = (q: string) => withUser(db, dan.id, (tx) => retrieve(tx, dan.id, q, embedder, OPTS));

  beforeAll(async () => {
    db = appDb();
    owner = ownerDb();
    blobDir = await tempBlobDir();
    const app = makeApp(db, { BLOB_DIR: blobDir });
    dan = await signUp(app);
    await upload(dan, "office.md", OFFICE_MD);
    const deps = { db, blobs: new LocalBlobStore(blobDir), config: testConfig({ BLOB_DIR: blobDir }), processor: createIngestProcessor({ embedder }), workerId: "t" };
    while (await runOneJob(deps));
  }, 120_000);
  afterAll(async () => {
    await db.destroy();
    await owner.destroy();
    await rm(blobDir, { recursive: true, force: true });
  });

  it.each([
    ["Who runs IT?", "IT service desk"],
    ["How many people work in the US?", "US office"],
  ])("finds %s through the lexical arm, in capitals only", async (q, want) => {
    const r = await search(q);
    expect(r.gate.passed).toBe(true);
    const lexical = r.chunks.filter((c) => c.lexRank !== null);
    expect(lexical[0]!.content).toContain(want);
    // The weather paragraph ("it", "us", "or", "as") never matches lexically on the acronym alone.
    for (const c of lexical.filter((x) => x.content.includes("rains often"))) expect(c.content).toMatch(/\b(IT|US)\b/);
  });

  it("an acronym the documents only have in lower case doesn't open the gate", async () => {
    const r = await search("Who staffs the OR?");
    expect(r.gate.reason).not.toBe("lexical_acronyms");
    expect(r.chunks.filter((c) => c.lexRank !== null && c.content.includes("rains often"))).toEqual([]);
  });

  it("opens the gate on a stop-word acronym written in capitals", async () => {
    const r = await withUser(db, dan.id, (tx) => retrieve(tx, dan.id, "IT?", embedder, { ...OPTS, minCosine: 0.99 }));
    expect(r.gate).toMatchObject({ passed: true, reason: "lexical_acronyms" });
    expect(r.chunks[0]!.content).toContain("IT service desk");
  });
});

// D47: one chunk holding the question's acronym must not be outvoted by many chunks that are
// merely similar in meaning (the eval's R09 after a 487-page report joined the index).
describe("exact matches against a crowd of similar chunks", () => {
  let db: Db;
  let owner: Db;
  let blobDir: string;
  let erin: TestUser;
  const embedder = testEmbedder();

  beforeAll(async () => {
    db = appDb();
    owner = ownerDb();
    blobDir = await tempBlobDir();
    const app = makeApp(db, { BLOB_DIR: blobDir });
    erin = await signUp(app);
    const crowd = Array.from(
      { length: 40 },
      (_, i) => `## Outlook ${i + 1}\n\nThe group targets a higher operating margin over the medium term in region ${i + 1}, and by the end of the plan period margins should improve as costs fall and prices hold.`,
    ).join("\n\n");
    await upload(erin, "outlook.md", `# Outlook\n\n${crowd}`);
    await upload(erin, "letter.md", "# Key figures\n\n## Annex 4\n\nEBITDA 17 % (2027). Fleet 212. Ports 9.");
    const deps = { db, blobs: new LocalBlobStore(blobDir), config: testConfig({ BLOB_DIR: blobDir }), processor: createIngestProcessor({ embedder }), workerId: "t" };
    while (await runOneJob(deps));
  }, 120_000);
  afterAll(async () => {
    await db.destroy();
    await owner.destroy();
    await rm(blobDir, { recursive: true, force: true });
  });

  it("ranks the only chunk with the question's acronym first", async () => {
    const r = await withUser(db, erin.id, (tx) =>
      retrieve(tx, erin.id, "What EBITDA margin does the group target, and by when?", embedder, { ...OPTS, candidates: 6, topK: 1 }),
    );
    // A crowd chunk ranks high in both the vector and the word list; the exact match wins anyway.
    expect(r.chunks[0]!.content).toContain("EBITDA 17 %");
  });
});


// D52: the vector arm's best match keeps a place among the passages. The eval's E08: the
// Canada row of a growth-rates table was the #1 semantic match but ranked #86 on words, and
// 52 chunks holding "GDP" and "2022" outvoted it in the fusion.
describe("the vector arm's best match against a crowd of word matches", () => {
  let db: Db;
  let owner: Db;
  let blobDir: string;
  let fay: TestUser;
  const embedder = testEmbedder();
  const QUESTION = "What was Canada's real GDP growth rate in 2022?";

  beforeAll(async () => {
    db = appDb();
    owner = ownerDb();
    blobDir = await tempBlobDir();
    const app = makeApp(db, { BLOB_DIR: blobDir });
    fay = await signUp(app);
    const crowd = Array.from(
      { length: 40 },
      (_, i) =>
        `## Note ${i + 1}\n\nGDP in 2022: the Administration's forecast for real GDP, interest rates and the rate of inflation was revised in section ${i + 1} as the 2022 data on growth came in.`,
    ).join("\n\n");
    await upload(fay, "outlook.md", `# Economic outlook\n\n${crowd}`);
    await upload(
      fay,
      "tables.md",
      "# Statistical tables\n\nTable B–61. Growth rates in real gross domestic product by area and country\n\n| Area | 2021 | 2022 | 2023 |\n| --- | --- | --- | --- |\n| Canada | 5.0 | 3.8 | 1.1 |\n| Japan | 2.6 | 1.0 | 1.9 |\n| Mexico | 6.0 | 3.7 | 3.2 |",
    );
    const deps = { db, blobs: new LocalBlobStore(blobDir), config: testConfig({ BLOB_DIR: blobDir }), processor: createIngestProcessor({ embedder }), workerId: "t" };
    while (await runOneJob(deps));
  }, 120_000);
  afterAll(async () => {
    await db.destroy();
    await owner.destroy();
    await rm(blobDir, { recursive: true, force: true });
  });

  it("keeps the table that best matches the question in meaning among the passages", async () => {
    const r = await withUser(db, fay.id, (tx) => retrieve(tx, fay.id, QUESTION, embedder, { ...OPTS, candidates: 10, topK: 4 }));
    const table = r.chunks.find((c) => c.content.includes("| Canada | 5.0 | 3.8 |"));
    expect(table).toBeDefined();
    expect(table!.vecRank).toBe(1);
    expect(r.chunks.length).toBeLessThanOrEqual(4 + (OPTS.maxStitched ?? 2));
  });

  it("still returns exactly topK fused passages when the vector arm's best is already among them", async () => {
    const r = await withUser(db, fay.id, (tx) => retrieve(tx, fay.id, "Which section revised the Administration's forecast in note 7?", embedder, { ...OPTS, candidates: 10, topK: 4 }));
    expect(r.chunks.filter((c) => c.vecRank !== null || c.lexRank !== null).length).toBe(4);
  });
});

// D53: every part of a split table repeats its caption and header. When the header matches the
// question, the parts filled every place and crowded out the sentence that answered it (eval E01).
describe("parts of one table against the sentence that answers", () => {
  let db: Db;
  let owner: Db;
  let blobDir: string;
  let gus: TestUser;
  const embedder = testEmbedder();

  beforeAll(async () => {
    db = appDb();
    owner = ownerDb();
    blobDir = await tempBlobDir();
    const app = makeApp(db, { BLOB_DIR: blobDir });
    gus = await signUp(app);
    const rows = Array.from({ length: 150 }, (_, r) => `| ${1900 + r} | ${(r * 37) % 900 + 100}.${r % 10} | ${(r * 53) % 900 + 100}.${r % 7} | ${(r * 71) % 900 + 100}.${r % 3} |`);
    await upload(
      gus,
      "tables.md",
      `# Statistical tables\n\nTable B–36. New private housing units started, under construction, and completed\n\n| Year | New private housing units started | New private housing units under construction | New private housing units completed |\n| --- | --- | --- | --- |\n${rows.join("\n")}`,
    );
    await upload(gus, "letter.md", "# Letter\n\nWe have also built more homes: there are now 1.7 million housing units under construction across the country, near a record.");
    const deps = { db, blobs: new LocalBlobStore(blobDir), config: testConfig({ BLOB_DIR: blobDir }), processor: createIngestProcessor({ embedder }), workerId: "t" };
    while (await runOneJob(deps));
  }, 120_000);
  afterAll(async () => {
    await db.destroy();
    await owner.destroy();
    await rm(blobDir, { recursive: true, force: true });
  });

  it("lets at most two parts of one table into the ranked passages", async () => {
    const r = await withUser(db, gus.id, (tx) =>
      retrieve(tx, gus.id, "How many housing units are under construction?", embedder, { ...OPTS, candidates: 40, topK: 4, maxStitched: 0 }),
    );
    expect(r.chunks.filter((c) => c.kind === "table").length).toBeLessThanOrEqual(2);
    expect(r.chunks.some((c) => c.content.includes("1.7 million housing units under construction"))).toBe(true);
  });
});
