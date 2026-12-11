import { describe, expect, it } from "vitest";
import { chunkBlocks, estimateTokens, pageForOffset, tableToMarkdown, type ChunkDraft } from "../src/ingest/chunker.js";
import { parsePdf } from "../src/ingest/pdf.js";
import type { Block } from "../src/ingest/types.js";
import { makeLongTablePdf, makeReportPdf } from "./fixtures.js";

const opts = { title: "Report.pdf", versionNo: 2 };
const sentence = (i: number) => `Sentence number ${i} explains a separate policy detail in plain words.`;

describe("chunking", () => {
  it("prefixes embed text with document, version and section, but keeps content clean", () => {
    const chunks = chunkBlocks(
      [
        { type: "heading", text: "Benefits", level: 1, page: 1 },
        { type: "heading", text: "Dental", level: 2, page: 1 },
        { type: "paragraph", text: "Dental cover starts after 90 days.", page: 1 },
      ],
      opts,
    );
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.content).toBe("Dental cover starts after 90 days.");
    expect(chunks[0]!.headingPath).toBe("Benefits > Dental");
    expect(chunks[0]!.embedText).toBe("Document: Report.pdf (v2)\nSection: Benefits > Dental\n\nDental cover starts after 90 days.");
  });

  it("never puts two sections in one chunk, and pops the heading stack correctly", () => {
    const chunks = chunkBlocks(
      [
        { type: "heading", text: "A", level: 1, page: 1 },
        { type: "paragraph", text: "alpha", page: 1 },
        { type: "heading", text: "A.1", level: 2, page: 1 },
        { type: "paragraph", text: "alpha one", page: 1 },
        { type: "heading", text: "B", level: 1, page: 2 },
        { type: "paragraph", text: "beta", page: 2 },
      ],
      opts,
    );
    expect(chunks.map((c) => [c.headingPath, c.content])).toEqual([
      ["A", "alpha"],
      ["A > A.1", "alpha one"],
      ["B", "beta"],
    ]);
  });

  it("splits long sections within the token budget, with overlap between consecutive chunks", () => {
    const blocks: Block[] = [{ type: "heading", text: "Policy", level: 1, page: 1 }];
    for (let i = 0; i < 60; i++) blocks.push({ type: "paragraph", text: sentence(i), page: 1 + Math.floor(i / 20) });
    const chunks = chunkBlocks(blocks, { ...opts, targetTokens: 200, overlapTokens: 30 });
    expect(chunks.length).toBeGreaterThan(3);
    for (const c of chunks) expect(c.tokenCount).toBeLessThanOrEqual(200);
    for (let i = 1; i < chunks.length; i++) {
      // The chunk opens with a copy of the previous chunk's tail (one or more whole paragraphs).
      const prev = chunks[i - 1]!.content;
      const prevLast = prev.split("\n\n").pop()!;
      const cut = chunks[i]!.content.indexOf(prevLast);
      expect(cut, `chunk ${i} should repeat the end of chunk ${i - 1}`).toBeGreaterThanOrEqual(0);
      const overlap = chunks[i]!.content.slice(0, cut + prevLast.length);
      expect(prev.endsWith(overlap)).toBe(true);
      expect(overlap.length).toBeLessThan(prev.length / 2);
    }
    // Every sentence survives somewhere.
    const all = chunks.map((c) => c.content).join("\n");
    for (let i = 0; i < 60; i++) expect(all).toContain(sentence(i));
  });

  it("does not carry overlap across a heading", () => {
    const blocks: Block[] = [
      { type: "heading", text: "One", level: 1, page: 1 },
      { type: "paragraph", text: "End of section one.", page: 1 },
      { type: "heading", text: "Two", level: 1, page: 1 },
      { type: "paragraph", text: "Start of section two.", page: 1 },
    ];
    const chunks = chunkBlocks(blocks, opts);
    expect(chunks[1]!.content).toBe("Start of section two.");
  });

  it("splits one huge paragraph by sentences", () => {
    const text = Array.from({ length: 80 }, (_, i) => sentence(i)).join(" ");
    const chunks = chunkBlocks([{ type: "paragraph", text, page: 1 }], { ...opts, targetTokens: 150, overlapTokens: 0 });
    expect(chunks.length).toBeGreaterThan(5);
    expect(chunks.map((c) => c.content).join(" ")).toBe(text);
  });

  it("keeps a table in its own chunk with its caption, separate from surrounding prose", () => {
    const chunks = chunkBlocks(
      [
        { type: "paragraph", text: "Some prose before.", page: 1 },
        { type: "paragraph", text: "Table 4: Fees", page: 1 },
        { type: "table", rows: [["Plan", "Fee"], ["Basic", "$10"]], page: 1, pageEnd: 1 },
        { type: "paragraph", text: "Some prose after.", page: 1 },
      ],
      opts,
    );
    expect(chunks.map((c) => [c.kind, c.content])).toEqual([
      ["text", "Some prose before."],
      ["table", "Table 4: Fees\n\n| Plan | Fee |\n| --- | --- |\n| Basic | $10 |"],
      ["text", "Some prose after."],
    ]);
  });

  // D47: the Economic Report of the President puts the units and header fragments between the
  // caption and the grid. They belong to the table: "[Percent change]" is what the numbers mean.
  it("takes a caption a few short lines above the table, with the lines in between", () => {
    const chunks = chunkBlocks(
      [
        { type: "paragraph", text: "Some prose before, long enough to be a normal paragraph of the report.", page: 1 },
        { type: "paragraph", text: "Table B–61. Growth rates in real gross domestic product by area and country", page: 1 },
        { type: "paragraph", text: "[Percent change]", page: 1 },
        { type: "paragraph", text: "2005– 2014", page: 1 },
        { type: "table", rows: [["Area", "2022"], ["Canada", "3.8"]], page: 1, pageEnd: 1 },
      ],
      opts,
    );
    expect(chunks.map((c) => [c.kind, c.content])).toEqual([
      ["text", "Some prose before, long enough to be a normal paragraph of the report."],
      ["table", "Table B–61. Growth rates in real gross domestic product by area and country\n\n[Percent change]\n\n2005– 2014\n\n| Area | 2022 |\n| --- | --- |\n| Canada | 3.8 |"],
    ]);
  });

  it("doesn't reach past ordinary prose for a caption", () => {
    const chunks = chunkBlocks(
      [
        { type: "paragraph", text: "Table 2 shows the fees.", page: 1 },
        { type: "paragraph", text: "This sentence is ordinary prose between them and must stay in the text, as it is not part of any caption at all.".repeat(2), page: 1 },
        { type: "table", rows: [["Plan", "Fee"], ["Basic", "$10"]], page: 1, pageEnd: 1 },
      ],
      opts,
    );
    expect(chunks.find((c) => c.kind === "table")!.content.startsWith("| Plan | Fee |")).toBe(true);
  });

  it("splits a large table by rows and repeats the header (and caption) in every part", async () => {
    const { blocks } = await parsePdf(new Uint8Array(makeLongTablePdf(150)), { maxPages: 50 });
    const withCaption: Block[] = [{ type: "paragraph", text: "Table 9: Inventory", page: 1 }, ...blocks];
    const chunks = chunkBlocks(withCaption, { ...opts, targetTokens: 250 }).filter((c) => c.kind === "table");
    expect(chunks.length).toBeGreaterThan(3);
    const header = "Table 9: Inventory\n\n| SKU | Units | Price | Total |\n| --- | --- | --- | --- |";
    for (const c of chunks) {
      expect(c.content.startsWith(header)).toBe(true);
      expect(c.tokenCount).toBeLessThanOrEqual(250);
    }
    const dataRows = chunks.flatMap((c) => c.content.split("\n").slice(4));
    expect(dataRows).toHaveLength(150);
    expect(new Set(dataRows).size).toBe(150);
    expect(dataRows[0]).toBe("| SKU-0001 | 3 | 1.25 | 3.75 |");
  });

  it("records the page of every row of a table that spans pages", async () => {
    const { blocks } = await parsePdf(new Uint8Array(makeLongTablePdf(120)), { maxPages: 50 });
    const [chunk] = chunkBlocks(blocks, { ...opts, targetTokens: 5000 }) as [ChunkDraft];
    expect(chunk.pageStart).toBe(1);
    expect(chunk.pageEnd).toBeGreaterThan(1);
    const lastRow = "| SKU-0120 |";
    const firstRow = "| SKU-0001 |";
    expect(pageForOffset(chunk.pageSpans, chunk.content.indexOf(firstRow))).toBe(1);
    expect(pageForOffset(chunk.pageSpans, chunk.content.indexOf(lastRow))).toBe(chunk.pageEnd);
  });

  it("maps quote offsets to the right page in prose that crosses a page break", async () => {
    const { blocks } = await parsePdf(new Uint8Array(makeReportPdf()), { maxPages: 10 });
    const chunks = chunkBlocks(blocks, opts);
    const outlook = chunks.find((c) => c.content.includes("target of 15 percent"))!;
    expect(outlook.headingPath).toBe("2. Outlook");
    expect(pageForOffset(outlook.pageSpans, outlook.content.indexOf("target of 15 percent"))).toBe(2);
    const revenue = chunks.find((c) => c.kind === "table" && c.content.includes("North America"))!;
    expect(revenue.content).toContain("Table 1: Revenue by region (USD)");
    expect(revenue.content).toContain("| North America | 1,250,000 | 1,310,500 | 1,402,250 |");
    expect(revenue.pageStart).toBe(1);
  });

  it("escapes pipes and newlines inside table cells so the grid can't break", () => {
    expect(tableToMarkdown([["a|b", "c"], ["line1\nline2", "x\\y"]])).toBe("| a\\|b | c |\n| --- | --- |\n| line1 line2 | x\\\\y |");
  });

  it("token estimate is monotonic and counts numbers as more expensive than words", () => {
    expect(estimateTokens("one two three")).toBeLessThan(estimateTokens("one two three four"));
    expect(estimateTokens("1,250,000")).toBeGreaterThan(estimateTokens("million"));
  });

  it("keeps a footnote under a table in that table's chunk, and leaves later prose alone", () => {
    const table: Block = { type: "table", rows: [["Site", "2025"], ["Bergen", "120"], ["Oslo", "80"]], page: 58, pageEnd: 58 };
    const chunks = chunkBlocks(
      [
        { type: "paragraph", text: "Table 5.3: Shipyard employees by site", page: 58 },
        table,
        { type: "paragraph", text: "1) Excludes the Bergen dry dock, closed for renovation.", page: 58 },
        { type: "paragraph", text: "Day rates rose by 4 percent in the second half.", page: 58 },
      ],
      opts,
    );
    const t = chunks.find((c) => c.kind === "table")!;
    expect(t.content).toContain("Table 5.3: Shipyard employees by site");
    expect(t.content).toContain("1) Excludes the Bergen dry dock");
    expect(t.embedText).toContain("1) Excludes the Bergen dry dock");
    const prose = chunks.filter((c) => c.kind === "text").map((c) => c.content).join("\n");
    expect(prose).toContain("Day rates rose");
    expect(prose).not.toContain("Excludes the Bergen");
  });

  it("does not treat a note-like paragraph as a footnote once prose has intervened", () => {
    const chunks = chunkBlocks(
      [
        { type: "table", rows: [["A", "B"], ["1", "2"]], page: 1, pageEnd: 1 },
        { type: "paragraph", text: "Ordinary prose after the table.", page: 1 },
        { type: "paragraph", text: "1) A numbered point in the text.", page: 1 },
      ],
      opts,
    );
    expect(chunks.find((c) => c.kind === "table")!.content).not.toContain("numbered point");
  });

  it("records the footnote's page when it falls on the page after the table", () => {
    const chunks = chunkBlocks(
      [
        { type: "table", rows: [["A", "B"], ["1", "2"]], page: 3, pageEnd: 3 },
        { type: "paragraph", text: "* Unaudited.", page: 4 },
      ],
      opts,
    );
    const t = chunks[0]!;
    expect(t.pageEnd).toBe(4);
    expect(pageForOffset(t.pageSpans, t.content.indexOf("Unaudited"))).toBe(4);
  });

  // D53: a statistical table's full header ("Gross private domestic investment: Fixed investment:
  // Nonresidential: Structures" for each column) can take most of the token budget. Charged against
  // it, every part held 3–4 rows and the report's chunks doubled.
  it("keeps room for rows beside a long header that every part of a split table repeats", () => {
    const label = (k: number) => `Gross private domestic investment (billions of chained dollars): Fixed investment: Nonresidential: Category ${k + 1}`;
    const header = ["Year", ...Array.from({ length: 11 }, (_, k) => label(k))];
    const rows = Array.from({ length: 60 }, (_, r) => [`${1970 + r}`, ...Array.from({ length: 11 }, (_, k) => `${(r * 7 + k * 3) % 40}.${k}`)]);
    const chunks = chunkBlocks([{ type: "table", rows: [header, ...rows], page: 1, pageEnd: 1 }], opts);
    expect(estimateTokens(tableToMarkdown([header]))).toBeGreaterThan(250);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.content.startsWith(tableToMarkdown([header]))).toBe(true);
      // Every part but the last carries a real share of rows, not the one or two left after the header.
      const rowText = c.content.split("\n").slice(2).join("\n");
      if (c !== chunks[chunks.length - 1]) expect(estimateTokens(rowText)).toBeGreaterThanOrEqual(150);
    }
    expect(chunks.reduce((n, c) => n + c.content.split("\n").length - 2, 0)).toBe(60);
  });

  // D53: the full header repeats a spanning label in every column it covers. Indexed as is, that
  // repetition made a table outrank the prose sentence that answered a question on word matches.
  it("indexes each header label of a table once, while the content keeps the full per-column labels", () => {
    const header = ["Year", "Private investment: Total", "Private investment: Fixed investment: Total", "Private investment: Fixed investment: Residential"];
    const [chunk] = chunkBlocks([{ type: "table", rows: [header, ["1973", "10.2", "3.5", "-10.5"]], page: 1, pageEnd: 1 }], opts);
    expect(chunk!.content).toBe(tableToMarkdown([header, ["1973", "10.2", "3.5", "-10.5"]]));
    expect(chunk!.embedText.match(/Private investment/g)).toHaveLength(1);
    expect(chunk!.embedText).toContain("Columns: Year | Private investment | Total | Fixed investment | Residential");
    expect(chunk!.embedText).toContain("| 1973 | 10.2 | 3.5 | -10.5 |");
    // A plain table is indexed exactly as it reads.
    const [plain] = chunkBlocks([{ type: "table", rows: [["Item", "Cost"], ["Widget", "12.50"]], page: 1, pageEnd: 1 }], opts);
    expect(plain!.embedText).toBe(`Document: Report.pdf (v2)\n\n${plain!.content}`);
  });
});

