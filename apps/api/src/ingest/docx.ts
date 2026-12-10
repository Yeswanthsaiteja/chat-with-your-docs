import { parseDocument } from "htmlparser2";
import { Element, Text, type ChildNode } from "domhandler";
import mammoth from "mammoth";
import yauzl from "yauzl";
import { UnprocessableDocument, type Block, type ParsedDocument } from "./types.js";

/** Actual (not declared) bytes we're willing to inflate from one .docx. */
const MAX_INFLATED_BYTES = 200 * 1024 * 1024;

/**
 * DOCX -> HTML (mammoth) -> blocks. Headings come from Word heading styles,
 * tables from real <w:tbl> structure, so table cells are never guessed.
 * DOCX has no reliable page numbers, so blocks carry page = null.
 */
export async function parseDocx(data: Buffer): Promise<ParsedDocument> {
  await assertInflatesSafely(data);
  let html: string;
  try {
    html = (await mammoth.convertToHtml({ buffer: data }, { includeDefaultStyleMap: true, ignoreEmptyParagraphs: true })).value;
  } catch {
    throw new UnprocessableDocument("This Word document is damaged or could not be read.");
  }
  return { blocks: htmlToBlocks(html), pageCount: null };
}

/**
 * Upload checks trusted the zip's declared sizes. Here we inflate every entry
 * (and discard it) with yauzl's size validation on, so a zip that lies about
 * its sizes fails before mammoth inflates it into memory.
 */
async function assertInflatesSafely(data: Buffer): Promise<void> {
  const zip = await new Promise<yauzl.ZipFile>((resolve, reject) =>
    yauzl.fromBuffer(data, { lazyEntries: true, validateEntrySizes: true }, (err, z) => (err || !z ? reject(err) : resolve(z))),
  ).catch(() => {
    throw new UnprocessableDocument("This Word document is damaged or could not be read.");
  });
  let total = 0;
  await new Promise<void>((resolve, reject) => {
    const bad = (msg: string) => {
      zip.close();
      reject(new UnprocessableDocument(msg));
    };
    zip.on("entry", (entry: yauzl.Entry) => {
      zip.openReadStream(entry, (err, stream) => {
        if (err || !stream) return bad("This Word document is damaged or could not be read.");
        stream.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > MAX_INFLATED_BYTES) {
            stream.destroy();
            bad("This document expands to an unsafe size and was rejected.");
          }
        });
        stream.on("error", () => bad("This Word document is damaged or could not be read."));
        stream.on("end", () => zip.readEntry());
      });
    });
    zip.on("end", () => resolve());
    zip.on("error", () => bad("This Word document is damaged or could not be read."));
    zip.readEntry();
  });
}

const textOf = (node: ChildNode): string => {
  if (node instanceof Text) return node.data;
  if (node instanceof Element) {
    if (node.name === "br") return "\n";
    return node.children.map(textOf).join("");
  }
  return "";
};
const clean = (s: string) =>
  s
    .replace(/&nbsp;/g, " ")
    .replace(/[ \t\r\f\v ]+/g, " ")
    .replace(/\s*\n\s*/g, "\n")
    .trim();

export function htmlToBlocks(html: string): Block[] {
  const dom = parseDocument(html, { decodeEntities: true });
  const blocks: Block[] = [];

  const visit = (nodes: ChildNode[]) => {
    for (const n of nodes) {
      if (!(n instanceof Element)) {
        const t = clean(textOf(n));
        if (t) blocks.push({ type: "paragraph", text: t, page: null });
        continue;
      }
      const tag = n.name.toLowerCase();
      if (/^h[1-6]$/.test(tag)) {
        const t = clean(textOf(n)).replace(/\n/g, " ");
        if (t) blocks.push({ type: "heading", text: t, level: Number(tag[1]), page: null });
      } else if (tag === "p") {
        const t = clean(textOf(n));
        if (t) blocks.push({ type: "paragraph", text: t, page: null });
      } else if (tag === "ul" || tag === "ol") {
        let k = 0;
        for (const li of n.children) {
          if (li instanceof Element && li.name === "li") {
            k++;
            const t = clean(textOf(li)).replace(/\n/g, " ");
            if (t) blocks.push({ type: "paragraph", text: `${tag === "ol" ? `${k}.` : "-"} ${t}`, page: null });
          }
        }
      } else if (tag === "table") {
        const rows = tableRows(n);
        if (rows.length) blocks.push({ type: "table", rows, page: null, pageEnd: null });
      } else {
        visit(n.children);
      }
    }
  };
  visit(dom.children);
  return blocks;
}

function tableRows(table: Element): string[][] {
  const rows: string[][] = [];
  const walk = (el: Element) => {
    for (const c of el.children) {
      if (!(c instanceof Element)) continue;
      if (c.name === "tr") {
        const cells: string[] = [];
        for (const cell of c.children) {
          if (cell instanceof Element && (cell.name === "td" || cell.name === "th")) {
            cells.push(clean(textOf(cell)).replace(/\n/g, " "));
            // Keep the grid rectangular: a merged cell occupies its span.
            const span = Math.min(50, Number(cell.attribs.colspan ?? 1) || 1);
            for (let s = 1; s < span; s++) cells.push("");
          }
        }
        if (cells.some(Boolean)) rows.push(cells);
      } else if (c.name !== "table") {
        walk(c); // thead/tbody/tfoot (nested tables are flattened into their cell's text)
      }
    }
  };
  walk(table);
  const width = Math.max(...rows.map((r) => r.length));
  return rows.map((r) => [...r, ...Array(width - r.length).fill("")]);
}
