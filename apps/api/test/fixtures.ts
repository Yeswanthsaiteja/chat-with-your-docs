import { crc32, deflateRawSync } from "node:zlib";

/**
 * Builders for test files, so tests never depend on binary fixtures checked
 * into the repo and every byte is visible in code.
 */

export interface PdfText {
  x: number;
  y: number;
  text: string;
  size?: number;
  /** Right-align at x instead of left-aligning (for numeric table columns). */
  align?: "left" | "right";
}

/** A horizontal rule drawn on a page. */
export interface PdfRule {
  x0: number;
  x1: number;
  y: number;
}

/**
 * A miniature of the Economic Report's Table B–1 (D53): a header of several lines with spanning
 * labels over groups of columns, a rule under each spanning label, rules drawn cell by cell
 * (as the report does), a word hyphenated across header lines, and right-aligned figures.
 *
 * Cells: stub 40–80, GDP 80–110, PCE Total 110–140, Goods 140–170, investment Total 170–200,
 * Fixed Total 200–230, Residential 230–260.
 */
export function ruledTable(): { items: PdfText[]; rules: PdfRule[] } {
  const size = 6.5;
  const cells: [number, number][] = [[40, 80], [80, 110], [110, 140], [140, 170], [170, 200], [200, 230], [230, 260]];
  const centred = (text: string, centre: number, y: number): PdfText => ({ text, x: centre - textWidth(text, size) / 2, y, size });
  const items: PdfText[] = [
    centred("Personal consumption", 140, 596),
    centred("Private investment", 215, 593),
    centred("expenditures", 140, 590),
    centred("Fixed investment", 230, 578),
    centred("Gross", 95, 578),
    centred("domestic", 95, 572),
    centred("product", 95, 566),
    { text: "Year", x: 45, y: 566, size },
    centred("Resi-", 245, 562),
    centred("Total", 125, 560),
    centred("Goods", 155, 560),
    centred("Total", 185, 560),
    centred("Total", 215, 560),
    centred("dential", 245, 556),
  ];
  const rows = [
    ["1973", "4.0", "1.8", "0.4", "10.2", "3.5", "-10.5"],
    ["1974", "-1.9", "-1.6", "-5.6", "-10.4", "-9.9", "-24.6"],
    ["1975", "2.6", "5.1", "6.1", "-9.8", "-2.6", "7.8"],
  ];
  rows.forEach((r, k) => {
    const y = 540 - k * 7;
    items.push({ text: r[0]!, x: 45, y, size });
    r.slice(1).forEach((v, c) => items.push({ text: v, x: cells[c + 1]![1] - 3, y, size, align: "right" }));
  });
  const pieces = (y: number, from: number, to: number): PdfRule[] => cells.slice(from, to).map(([x0, x1]) => ({ x0, x1, y }));
  const rules = [
    ...pieces(600, 0, 7), // top of the header
    ...pieces(586, 2, 7), // under "Personal consumption expenditures" and "Private investment": they touch
    ...pieces(572, 5, 7), // under "Fixed investment"
    ...pieces(550, 0, 7), // under the whole header
  ];
  return { items, rules };
}

/** Approximate Helvetica advance width (good enough to right-align test numbers). */
export function textWidth(text: string, size: number): number {
  return text.length * size * 0.5;
}

/**
 * A structurally valid PDF where every page is a list of positioned text runs
 * (Helvetica). Pages with no runs are blank (like a scanned page with no text layer).
 */
export function makeLayoutPdf(pages: PdfText[][], rules: PdfRule[][] = []): Buffer {
  const objs: string[] = [];
  const pageIds: number[] = [];
  let next = 4; // 1: catalog, 2: pages, 3: font
  const pageObjs: string[] = [];
  for (const items of pages) {
    const pageId = next++;
    const contentId = next++;
    pageIds.push(pageId);
    const ops = items
      .map((it) => {
        const size = it.size ?? 11;
        const x = it.align === "right" ? it.x - textWidth(it.text, size) : it.x;
        return `BT /F1 ${size} Tf ${x.toFixed(2)} ${it.y.toFixed(2)} Td (${it.text.replace(/([\\()])/g, "\\$1")}) Tj ET`;
      })
      // Each rule is drawn from the origin under a translation, as real reports do, so the
      // parser has to follow the transformation matrix to place it.
      .concat((rules[pageIds.length - 1] ?? []).map((r) => `q 1 0 0 1 ${r.x0.toFixed(2)} ${r.y.toFixed(2)} cm 0.5 w 0 0 m ${(r.x1 - r.x0).toFixed(2)} 0 l S Q`))
      .join("\n");
    pageObjs.push(
      `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`,
      `${contentId} 0 obj\n<< /Length ${Buffer.byteLength(ops, "latin1")} >>\nstream\n${ops}\nendstream\nendobj\n`,
    );
  }
  objs.push(`1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`);
  objs.push(`2 0 obj\n<< /Type /Pages /Kids [${pageIds.map((i) => `${i} 0 R`).join(" ")}] /Count ${pageIds.length} >>\nendobj\n`);
  objs.push(`3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n`);
  objs.push(...pageObjs);

  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const o of objs) {
    offsets.push(Buffer.byteLength(body, "latin1"));
    body += o;
  }
  const xrefAt = Buffer.byteLength(body, "latin1");
  body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) body += `${String(off).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

/** One page per string; each line of a string is a left-aligned line of 12pt text. */
export function makePdf(pages: string[]): Buffer {
  return makeLayoutPdf(pages.map((text) => text.split("\n").map((line, i) => ({ x: 72, y: 720 - i * 16, text: line, size: 12 }))));
}

export interface ZipEntry {
  name: string;
  data: Buffer;
  /** Declare this uncompressed size instead of the real one (to simulate a lying zip). */
  declaredSize?: number;
}

/** Minimal deflate zip writer (enough for DOCX fixtures and zip-bomb tests). */
export function makeZip(entries: ZipEntry[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name, "utf8");
    const comp = deflateRawSync(e.data);
    const crc = crc32(e.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // utf-8 names
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt32LE(crc >>> 0, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(e.declaredSize ?? e.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, comp);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc >>> 0, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(e.declaredSize ?? e.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

const xmlEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export type DocxItem = string | { heading: string; level: 1 | 2 | 3 } | { table: string[][] } | { bullet: string };

/** A minimal valid .docx: paragraphs, Word heading styles, bullet-ish items and real <w:tbl> tables. */
export function makeDocx(items: DocxItem[]): Buffer {
  const run = (t: string) => `<w:r><w:t xml:space="preserve">${xmlEscape(t)}</w:t></w:r>`;
  const body = items
    .map((it) => {
      if (typeof it === "string") return `<w:p>${run(it)}</w:p>`;
      if ("heading" in it) return `<w:p><w:pPr><w:pStyle w:val="Heading${it.level}"/></w:pPr>${run(it.heading)}</w:p>`;
      if ("bullet" in it) return `<w:p><w:pPr><w:pStyle w:val="ListParagraph"/></w:pPr>${run(`- ${it.bullet}`)}</w:p>`;
      const rows = it.table
        .map((r) => `<w:tr>${r.map((c) => `<w:tc><w:p>${run(c)}</w:p></w:tc>`).join("")}</w:tr>`)
        .join("");
      return `<w:tbl>${rows}</w:tbl>`;
    })
    .join("");
  const headingStyles = [1, 2, 3]
    .map((n) => `<w:style w:type="paragraph" w:styleId="Heading${n}"><w:name w:val="heading ${n}"/></w:style>`)
    .join("");
  const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  return makeZip([
    {
      name: "[Content_Types].xml",
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>`,
      ),
    },
    {
      name: "_rels/.rels",
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
      ),
    },
    {
      name: "word/_rels/document.xml.rels",
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
      ),
    },
    { name: "word/styles.xml", data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles ${W}>${headingStyles}</w:styles>`) },
    {
      name: "word/document.xml",
      data: Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${W}><w:body>${body}</w:body></w:document>`),
    },
  ]);
}

// ------------------------------------------------------------------ report-style PDFs

const tableRow = (y: number, cells: string[], size = 10): PdfText[] => [
  { x: 72, y, text: cells[0]!, size },
  ...cells.slice(1).map((c, k) => ({ x: 300 + k * 110, y, text: c, size, align: "right" as const })),
];

const withChrome = (n: number, body: PdfText[]): PdfText[] => [
  { x: 72, y: 770, text: "Acme Corp Annual Report 2025", size: 8 },
  { x: 300, y: 30, text: `Page ${n}`, size: 8 },
  ...body,
];

/**
 * Three pages: a heading, prose, a captioned table with right-aligned figures,
 * a table that continues onto page 2 (repeating its header), a second heading,
 * plus a running header and page-number footer on every page.
 */
export function makeReportPdf(): Buffer {
  return makeLayoutPdf([
    withChrome(1, [
      { x: 72, y: 720, text: "1. Financial Summary", size: 16 },
      { x: 72, y: 690, text: "Revenue grew strongly in all regions during the year, driven by new", size: 10 },
      { x: 72, y: 676, text: "enterprise contracts and higher renewal rates across the customer base.", size: 10 },
      { x: 72, y: 650, text: "Table 1: Revenue by region (USD)", size: 10 },
      ...tableRow(630, ["Region", "Q1", "Q2", "Q3"]),
      ...tableRow(616, ["North America", "1,250,000", "1,310,500", "1,402,250"]),
      ...tableRow(602, ["Europe", "830,100", "845,000", "910,700"]),
      ...tableRow(588, ["Asia Pacific", "412,000", "455,300", "501,900"]),
      { x: 72, y: 560, text: "Margins improved by 2.1 points year over year.", size: 10 },
      ...tableRow(100, ["Market", "Q1", "Q2", "Q3"]),
      ...tableRow(86, ["Latin America", "120,000", "131,000", "140,500"]),
    ]),
    withChrome(2, [
      ...tableRow(740, ["Market", "Q1", "Q2", "Q3"]),
      ...tableRow(726, ["Middle East", "90,000", "95,500", "99,000"]),
      { x: 72, y: 690, text: "2. Outlook", size: 16 },
      { x: 72, y: 660, text: "We expect continued growth next year, with a target of 15 percent.", size: 10 },
    ]),
    withChrome(3, [{ x: 72, y: 700, text: "Appendix: definitions and methodology used throughout this report.", size: 10 }]),
  ]);
}

/** One page with a single table of `n` data rows (for split tests). */
export function makeLongTablePdf(n: number): Buffer {
  const pages: PdfText[][] = [];
  let page: PdfText[] = [];
  let y = 720; // below the top 8% margin, where running headers are detected
  const header = ["SKU", "Units", "Price", "Total"];
  page.push(...tableRow(y, header));
  for (let i = 1; i <= n; i++) {
    y -= 14;
    if (y < 60) {
      pages.push(page);
      page = [];
      y = 720;
      page.push(...tableRow(y, header));
      y -= 14;
    }
    page.push(...tableRow(y, [`SKU-${String(i).padStart(4, "0")}`, String(i * 3), `${(i * 1.25).toFixed(2)}`, `${(i * 3 * i * 1.25).toFixed(2)}`]));
  }
  pages.push(page);
  return makeLayoutPdf(pages);
}
