import { describe, expect, it } from "vitest";
import { parseDocx } from "../src/ingest/docx.js";
import { buildLines, findTables, regionToRows, regionToTable, type PageText, type RawItem } from "../src/ingest/layout.js";
import { parsePdf, repairUnmappedPeriods } from "../src/ingest/pdf.js";
import { parseMarkdown, parseTxt } from "../src/ingest/text.js";
import { UnprocessableDocument, type Block } from "../src/ingest/types.js";
import { makeDocx, makeLayoutPdf, makeLongTablePdf, makeReportPdf, makeZip, ruledTable, textWidth, type PdfText } from "./fixtures.js";

const pdf = (buf: Buffer, maxPages = 500) => parsePdf(new Uint8Array(buf), { maxPages });
const tables = (blocks: Block[]) => blocks.filter((b): b is Extract<Block, { type: "table" }> => b.type === "table");
const allText = (blocks: Block[]) =>
  blocks.map((b) => (b.type === "table" ? b.rows.flat().join(" ") : b.text)).join("\n");

describe("PDF parsing", () => {
  it("extracts headings, prose and a table with every figure in its own cell", async () => {
    const { blocks, pageCount } = await pdf(makeReportPdf());
    expect(pageCount).toBe(3);
    expect(blocks[0]).toEqual({ type: "heading", text: "1. Financial Summary", level: 1, page: 1 });
    expect(blocks).toContainEqual({ type: "heading", text: "2. Outlook", level: 1, page: 2 });
    expect(blocks).toContainEqual({
      type: "paragraph",
      text: "Revenue grew strongly in all regions during the year, driven by new enterprise contracts and higher renewal rates across the customer base.",
      page: 1,
    });

    const [revenue] = tables(blocks);
    expect(revenue!.rows).toEqual([
      ["Region", "Q1", "Q2", "Q3"],
      ["North America", "1,250,000", "1,310,500", "1,402,250"],
      ["Europe", "830,100", "845,000", "910,700"],
      ["Asia Pacific", "412,000", "455,300", "501,900"],
    ]);
  });

  it("merges a table that continues onto the next page and drops the repeated header", async () => {
    const { blocks } = await pdf(makeReportPdf());
    const markets = tables(blocks).find((t) => t.rows[0]![0] === "Market")!;
    expect(markets.rows).toEqual([
      ["Market", "Q1", "Q2", "Q3"],
      ["Latin America", "120,000", "131,000", "140,500"],
      ["Middle East", "90,000", "95,500", "99,000"],
    ]);
    expect(markets.page).toBe(1);
    expect(markets.pageEnd).toBe(2);
    expect(markets.rowPages).toEqual([1, 1, 2]);
  });

  it("strips running headers and page-number footers", async () => {
    const text = allText((await pdf(makeReportPdf())).blocks);
    expect(text).not.toContain("Acme Corp Annual Report 2025");
    expect(text).not.toMatch(/Page \d/);
  });

  it("does not mistake justified prose with uneven word spacing for a table", async () => {
    const words = "the quick brown fox jumps over the lazy dog while seven wizards quietly judge boxing matches".split(" ");
    const items: PdfText[] = [];
    for (let line = 0; line < 8; line++) {
      let x = 72;
      for (let w = 0; w < 9; w++) {
        const word = words[(line * 5 + w) % words.length]!;
        items.push({ x, y: 700 - line * 14, text: word, size: 10 });
        // Gaps between 0.3em and 1.4em that shift every line, like justified text.
        x += word.length * 5 + 3 + ((line * 7 + w * 3) % 11);
      }
    }
    const { blocks } = await pdf(makeLayoutPdf([items]));
    expect(tables(blocks)).toHaveLength(0);
    expect(blocks.filter((b) => b.type === "paragraph")).toHaveLength(1);
  });

  it("reads two-column prose column by column instead of interleaving lines", async () => {
    const items: PdfText[] = [];
    for (let i = 0; i < 10; i++) {
      items.push({ x: 72, y: 700 - i * 14, text: `Left column sentence number ${i} continues here.`, size: 10 });
      items.push({ x: 320, y: 700 - i * 14, text: `Right column sentence number ${i} continues too.`, size: 10 });
    }
    const { blocks } = await pdf(makeLayoutPdf([items]));
    expect(tables(blocks)).toHaveLength(0);
    const text = allText(blocks);
    expect(text.indexOf("Left column sentence number 9")).toBeLessThan(text.indexOf("Right column sentence number 0"));
  });

  it("joins a wrapped cell back into its row", () => {
    const page: PageText = {
      page: 1,
      width: 612,
      height: 792,
      items: [
        { text: "Item", x: 72, y: 700, w: 20, size: 10 },
        { text: "Description", x: 200, y: 700, w: 55, size: 10 },
        { text: "Cost", x: 420, y: 700, w: 20, size: 10 },
        { text: "Widget", x: 72, y: 686, w: 30, size: 10 },
        { text: "A small part used in", x: 200, y: 686, w: 95, size: 10 },
        { text: "12.50", x: 420, y: 686, w: 25, size: 10 },
        { text: "assembly line B", x: 200, y: 672, w: 70, size: 10 },
        { text: "Gadget", x: 72, y: 658, w: 30, size: 10 },
        { text: "Spare", x: 200, y: 658, w: 25, size: 10 },
        { text: "3.10", x: 420, y: 658, w: 20, size: 10 },
      ],
    };
    const lines = buildLines(page);
    const [region] = findTables(lines);
    expect(region).toBeDefined();
    expect(regionToRows(lines, region!)).toEqual([
      ["Item", "Description", "Cost"],
      ["Widget", "A small part used in assembly line B", "12.50"],
      ["Gadget", "Spare", "3.10"],
    ]);
  });

  // D47: in the Economic Report of the President, 74 pages of 6.5pt statistical tables carried
  // more characters than the 11pt prose, so 6.5pt became the "body size" and every prose line
  // not ending in punctuation looked like a larger short line, a heading. Its text then left the
  // citable chunk content.
  it("takes the body size from prose, not from dense small-print tables", async () => {
    const table = (page: number): PdfText[] =>
      Array.from({ length: 45 }, (_, r) =>
        [72, 150, 230, 310, 390, 470].map((x, c) => ({ x, y: 740 - r * 15, size: 6.5, text: c === 0 ? `${1970 + r + page}` : `${(r * 7 + c * 13 + page) % 97}.${c}` })),
      ).flat();
    const prose: PdfText[] = [
      { x: 72, y: 720, size: 16, text: "Full Employment" },
      ...[
        "Unemployment rates in the late 2010s stayed between",
        "3.5 to 4 percent and did not create inflationary pressures.",
        "In other words, recent history shows that unemployment rates between 3.5",
        "and 4 percent can be consistent with sustainable inflation in the long run and",
        "allow the economy to enjoy the benefits of full employment.",
      ].map((text, i) => ({ x: 72, y: 690 - i * 14, size: 10.75, text })),
    ];
    const { blocks } = await pdf(makeLayoutPdf([prose, table(1), table(2), table(3)]));
    expect(blocks.filter((b) => b.type === "heading").map((b) => (b as { text: string }).text)).toEqual(["Full Employment"]);
    const paras = blocks.filter((b): b is Extract<Block, { type: "paragraph" }> => b.type === "paragraph").map((b) => b.text).join("\n");
    expect(paras).toContain("In other words, recent history shows that unemployment rates between 3.5 and 4 percent can be consistent");
  });

  it("re-joins words hyphenated across lines", async () => {
    const { blocks } = await pdf(
      makeLayoutPdf([
        [
          { x: 72, y: 700, text: "The committee reviewed all the infor-", size: 10 },
          { x: 72, y: 686, text: "mation that was submitted before the deadline last week.", size: 10 },
        ],
      ]),
    );
    expect(allText(blocks)).toContain("reviewed all the information that was submitted");
  });

  it("keeps long tables intact across many pages", async () => {
    const { blocks, pageCount } = await pdf(makeLongTablePdf(120));
    expect(pageCount).toBeGreaterThan(2);
    const t = tables(blocks);
    expect(t).toHaveLength(1);
    expect(t[0]!.rows).toHaveLength(121);
    expect(t[0]!.rows[0]).toEqual(["SKU", "Units", "Price", "Total"]);
    expect(t[0]!.rows[120]).toEqual(["SKU-0120", "360", "150.00", "54000.00"]);
  });

  it("refuses a scanned / image-only PDF as unsupported", async () => {
    const scanned = makeLayoutPdf([[], [], [{ x: 72, y: 40, text: "3", size: 8 }]]);
    const err = await pdf(scanned).catch((e) => e);
    expect(err).toBeInstanceOf(UnprocessableDocument);
    expect(err.status).toBe("unsupported");
    expect(err.message).toMatch(/scanned/);
  });

  it("refuses PDFs over the page limit", async () => {
    const err = await pdf(makeLongTablePdf(200), 2).catch((e) => e);
    expect(err).toBeInstanceOf(UnprocessableDocument);
    expect(err.message).toMatch(/limit is 2/);
  });

  it("reports a corrupt PDF as damaged", async () => {
    const good = makeReportPdf();
    const broken = Buffer.concat([good.subarray(0, 40), Buffer.from("garbage".repeat(10))]);
    const err = await pdf(broken).catch((e) => e);
    expect(err).toBeInstanceOf(UnprocessableDocument);
  });
});

describe("DOCX parsing", () => {
  it("maps Word headings, paragraphs, lists and real tables", async () => {
    const { blocks, pageCount } = await parseDocx(
      makeDocx([
        { heading: "Leave Policy", level: 1 },
        "Employees accrue leave monthly.",
        { heading: "Allowances", level: 2 },
        { table: [["Grade", "Days per year"], ["Junior", "20"], ["Senior", "25 <plus> 2 & more"]] },
        { bullet: "Carry-over is capped at 5 days" },
      ]),
    );
    expect(pageCount).toBeNull();
    expect(blocks).toEqual([
      { type: "heading", text: "Leave Policy", level: 1, page: null },
      { type: "paragraph", text: "Employees accrue leave monthly.", page: null },
      { type: "heading", text: "Allowances", level: 2, page: null },
      { type: "table", rows: [["Grade", "Days per year"], ["Junior", "20"], ["Senior", "25 <plus> 2 & more"]], page: null, pageEnd: null },
      { type: "paragraph", text: "- Carry-over is capped at 5 days", page: null },
    ]);
  });

  it("rejects a zip whose entries inflate to more than they declare", async () => {
    const liar = makeZip([
      { name: "[Content_Types].xml", data: Buffer.from("<Types/>") },
      { name: "word/document.xml", data: Buffer.alloc(2 * 1024 * 1024, 0x20), declaredSize: 100 },
    ]);
    await expect(parseDocx(liar)).rejects.toBeInstanceOf(UnprocessableDocument);
  });
});

describe("Markdown and text parsing", () => {
  it("parses headings, pipe tables (with escaped pipes), lists and code", () => {
    const { blocks } = parseMarkdown(
      ["# Guide", "", "Intro text", "continues here.", "", "## Prices", "", "| Plan | Price |", "|---|--:|", "| Basic \\| Lite | $10 |", "| Pro | $25 |", "", "- first item", "- second item", "", "```", "code | not a table", "```"].join("\n"),
    );
    expect(blocks).toEqual([
      { type: "heading", text: "Guide", level: 1, page: null },
      { type: "paragraph", text: "Intro text continues here.", page: null },
      { type: "heading", text: "Prices", level: 2, page: null },
      { type: "table", rows: [["Plan", "Price"], ["Basic | Lite", "$10"], ["Pro", "$25"]], page: null, pageEnd: null },
      { type: "paragraph", text: "- first item", page: null },
      { type: "paragraph", text: "- second item", page: null },
      { type: "paragraph", text: "code | not a table", page: null },
    ]);
  });

  it("splits plain text into paragraphs on blank lines", () => {
    expect(parseTxt("﻿First line\nstill first.\r\n\r\nSecond.").blocks).toEqual([
      { type: "paragraph", text: "First line still first.", page: null },
      { type: "paragraph", text: "Second.", page: null },
    ]);
  });
});

// D51: the Economic Report's table font has no Unicode mapping for its period glyph, so
// pdfjs gave "1�6" for 1.6 and "�������" for dot leaders.
describe("fonts whose period glyph has no Unicode mapping", () => {
  const item = (text: string, font: string, x = 0) => ({ text, font, x, y: 100, w: 10, size: 7 });

  it("turns the font's � into a period when the page shows its dot leaders, and drops the leaders", () => {
    const out = repairUnmappedPeriods([
      item("United States", "f3"),
      item("�".repeat(40), "f3", 60),
      item("1", "f3", 200),
      item("�", "f3", 204),
      item("6", "f3", 206),
      item("14,769�9", "f3", 240),
    ]);
    expect(out.map((i) => i.text)).toEqual(["United States", "1", ".", "6", "14,769.9"]);
  });

  it("leaves � alone in a font with no leader on the page: no evidence it's a period", () => {
    const out = repairUnmappedPeriods([item("1�234", "f3"), item("Total", "f3")]);
    expect(out.map((i) => i.text)).toEqual(["1�234", "Total"]);
  });

  it("leaves � alone in a font that also has a real period: then � is some other glyph", () => {
    const out = repairUnmappedPeriods([item("���", "f3"), item("U.S. 2�5", "f3")]);
    expect(out.map((i) => i.text)).toEqual(["���", "U.S. 2�5"]);
  });

  it("repairs only the font with the evidence, not other fonts on the page", () => {
    const out = repairUnmappedPeriods([item("�".repeat(8), "f3"), item("3�9", "f3"), item("note � here", "f4")]);
    expect(out.map((i) => i.text)).toEqual(["3.9", "note � here"]);
  });
});

// D53: statistical tables stack their column labels over several lines, with spanning labels over
// groups of columns. Read line by line those became rows of scattered words, and a spanning label
// glued the columns under it together ("7.9 13.5" for Structures and Equipment).
describe("tables with a header of several lines", () => {
  const HEADER = [
    "Year",
    "Gross domestic product",
    "Personal consumption expenditures: Total",
    "Personal consumption expenditures: Goods",
    "Private investment: Total",
    "Private investment: Fixed investment: Total",
    "Private investment: Fixed investment: Residential",
  ];
  const DATA = [
    ["1973", "4.0", "1.8", "0.4", "10.2", "3.5", "-10.5"],
    ["1974", "-1.9", "-1.6", "-5.6", "-10.4", "-9.9", "-24.6"],
    ["1975", "2.6", "5.1", "6.1", "-9.8", "-2.6", "7.8"],
  ];
  const asRaw = (t: PdfText): RawItem => {
    const size = t.size ?? 11;
    const w = textWidth(t.text, size);
    return { text: t.text, x: t.align === "right" ? t.x - w : t.x, y: t.y, w, size };
  };
  const layout = () => {
    const { items, rules } = ruledTable();
    const lines = buildLines({ page: 1, width: 612, height: 792, items: items.map(asRaw) });
    const [region] = findTables(lines);
    return { lines, region: region!, rules };
  };

  it("builds one label per column from the stacked lines, spanning labels first, using the rules under them", () => {
    const { lines, region, rules } = layout();
    expect(region.dataStart).toBeDefined();
    // The spanning labels printed above the first line the table finder sees are part of the header.
    expect(lines[region.start]!.segments[0]!.text).toBe("Personal consumption");
    expect(regionToTable(lines, region, rules)).toEqual({ rows: [HEADER, ...DATA], unplaced: [] });
  });

  it("without rules, keeps a label that spans columns as text instead of guessing which columns it covers", () => {
    const { lines, region } = layout();
    const { rows, unplaced } = regionToTable(lines, region, []);
    expect(rows).toEqual([["Year", "Gross domestic product", "Total", "Goods", "Total", "Total", "Residential"], ...DATA]);
    expect(unplaced).toEqual(["Personal consumption expenditures", "Private investment", "Fixed investment"]);
  });

  it("reads the rules from a real PDF and keeps no header fragments as stray paragraphs", async () => {
    const { items, rules } = ruledTable();
    const filler: PdfText[] = [{ x: 72, y: 700, size: 11, text: "Table 1. Percent changes in output, 1973–1975" }];
    const { blocks } = await pdf(makeLayoutPdf([[...filler, ...items]], [rules]));
    const table = blocks.find((b) => b.type === "table");
    expect(table?.type === "table" && table.rows).toEqual([HEADER, ...DATA]);
    const paragraphs = blocks.filter((b) => b.type === "paragraph").map((b) => (b.type === "paragraph" ? b.text : ""));
    expect(paragraphs.join(" ")).not.toMatch(/consumption|investment|Resi-/);
  });

  it("splits figures that run together in tight columns, but not a number with a space for thousands", () => {
    const line = (texts: [string, number][]) =>
      buildLines({ page: 1, width: 612, height: 792, items: texts.map(([text, x]) => ({ text, x, y: 500, w: textWidth(text, 6.5), size: 6.5 })) })[0]!.segments.map((s) => s.text);
    // Gaps of about 0.6 em: narrower than a column gutter, wider than a space inside one number.
    expect(line([["405.5", 100], ["10,769.2", 120], ["10,312.3", 150]])).toEqual(["405.5", "10,769.2", "10,312.3"]);
    expect(line([["4.46", 100], ["5.50–5.50", 117]])).toEqual(["4.46", "5.50–5.50"]);
    expect(line([["14", 100], ["769", 110]])).toEqual(["14 769"]);
    expect(line([["Total", 100], ["12.5", 120]])).toEqual(["Total 12.5"]);
  });
});

