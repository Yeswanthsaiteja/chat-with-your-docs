import { getDocument, OPS } from "pdfjs-dist/legacy/build/pdf.mjs";
import {
  buildLines,
  findTables,
  linesToBlocks,
  median,
  reorderTwoColumnProse,
  stripRunningText,
  type Line,
  type PageText,
  type RawItem,
  type Rule,
} from "./layout.js";
import { UnprocessableDocument, type ParsedDocument } from "./types.js";

export interface PdfOptions {
  maxPages: number;
  onProgress?: (done: number, total: number) => void;
}

/** Below this many non-space characters a page is treated as having no text layer. */
const MIN_CHARS_PER_PAGE = 30;

export async function parsePdf(data: Uint8Array, opts: PdfOptions): Promise<ParsedDocument> {
  // pdfjs v6 no longer has an eval-based font path (isEvalSupported was removed), and
  // we never render, so fonts and scripts in the file are never executed.
  const task = getDocument({
    data,
    disableFontFace: true,
      useSystemFonts: false,
      verbosity: 0,
    stopAtErrors: false,
    enableXfa: false,
  });
  let doc;
  try {
    doc = await task.promise;
  } catch (err) {
    const name = (err as Error)?.name ?? "";
    if (name === "PasswordException") throw new UnprocessableDocument("This PDF is password-protected. Remove the password and upload it again.", "unsupported");
    throw new UnprocessableDocument("This PDF is damaged or not a valid PDF.");
  }

  try {
    const total = doc.numPages;
    if (total > opts.maxPages) {
      throw new UnprocessableDocument(`This PDF has ${total} pages; the limit is ${opts.maxPages}.`);
    }

    const pages: PageText[] = [];
    for (let n = 1; n <= total; n++) {
      const page = await doc.getPage(n);
      const viewport = page.getViewport({ scale: 1 });
      const content = await page.getTextContent();
      const fontItems: FontItem[] = [];
      for (const it of content.items) {
        if (!("str" in it)) continue;
        const [a, b, c, d, e, f] = it.transform as number[];
        // Skip rotated/vertical text: it breaks line grouping and is rare in body text.
        if (Math.abs(b!) > Math.abs(a!) * 0.2 || Math.abs(c!) > Math.abs(d!) * 0.2) continue;
        fontItems.push({ text: it.str, font: it.fontName, x: e!, y: f!, w: it.width, size: Math.hypot(c!, d!) || it.height || 10 });
      }
      const items: RawItem[] = repairUnmappedPeriods(fontItems).map(({ font: _font, ...item }) => item);
      pages.push({ page: n, width: viewport.width, height: viewport.height, items });
      page.cleanup();
      if (n % 10 === 0 || n === total) opts.onProgress?.(n, total);
    }

    // Scanned / image-only detection: refuse rather than ingest garbage (OCR is out of scope).
    const chars = pages.map((p) => p.items.reduce((s, i) => s + i.text.replace(/\s/g, "").length, 0));
    const textPages = chars.filter((c) => c >= MIN_CHARS_PER_PAGE).length;
    if (textPages === 0 || textPages < total * 0.2) {
      throw new UnprocessableDocument(
        "This looks like a scanned or image-only PDF (little or no selectable text). OCR isn't supported yet; please upload a PDF with a text layer.",
        "unsupported",
      );
    }

    const withLines = pages.map((p) => ({ page: p.page, height: p.height, width: p.width, lines: buildLines(p) }));
    stripRunningText(withLines);

    const bodySize = weightedBodySize(withLines.flatMap((p) => p.lines));
    const analysed: { page: number; lines: Line[]; tables: ReturnType<typeof findTables>; rules?: Rule[] }[] = withLines.map((p) => {
      const lines = reorderTwoColumnProse(p.lines, p.width);
      return { page: p.page, lines, tables: findTables(lines) };
    });
    // Rules are read only where a table has a multi-line header: they say which columns a
    // spanning label covers (D53). Reading the drawing operators costs time, so not every page.
    for (const p of analysed) {
      if (p.tables.some((t) => t.dataStart !== undefined)) p.rules = await horizontalRules(await doc.getPage(p.page));
    }
    return { blocks: linesToBlocks(analysed, bodySize), pageCount: total };
  } finally {
    await task.destroy();
  }
}

/**
 * The font size carrying the most characters is the body size. Only single-segment lines
 * (prose) count: a table row splits into one segment per cell, and dense small-print tables
 * can outweigh the prose. In the Economic Report of the President, 6.5pt statistical tables
 * won, every 11pt prose line looked 15% larger than "body", and lines not ending in
 * punctuation became headings (D47). A document with no prose falls back to all lines.
 */
function weightedBodySize(all: Line[]): number {
  const prose = all.filter((l) => l.segments.length === 1);
  const lines = prose.length > 0 ? prose : all;
  const bySize = new Map<number, number>();
  for (const l of lines) {
    const k = Math.round(l.size * 2) / 2;
    bySize.set(k, (bySize.get(k) ?? 0) + l.segments.reduce((n, s) => n + s.text.length, 0));
  }
  let best = median(lines.map((l) => l.size)) || 10;
  let bestN = -1;
  for (const [k, n] of bySize) if (n > bestN) [best, bestN] = [k, n];
  return best;
}

type FontItem = RawItem & { font: string };

const UNMAPPED = "\uFFFD";
/** A dot leader ("United States ........ 1.6"), once repaired: layout filler, not content. */
const LEADER_RE = /^\s*\.{4,}\s*$/;

/**
 * Some PDFs embed a font whose period glyph has no Unicode mapping, so pdfjs returns
 * U+FFFD for it: "1�6" instead of "1.6" (the Economic Report's statistical tables, D51).
 *
 * A wrong character is worse than an unknown one ("1�234" read as "1.234" would be a
 * wrong number), so this repairs a font only on evidence that its "�" is the period:
 * - on this page the font has a dot leader, a run of 3+ "�" (leaders are periods), and
 * - the font has no real "." anywhere on the page (if "." is mapped, "�" is something else).
 * Other fonts, and every "�" without that evidence, are left alone. Leader items are then
 * dropped: they only fill the space between a row label and its numbers.
 */
export function repairUnmappedPeriods(items: FontItem[]): FontItem[] {
  const leader = new Set<string>();
  const hasPeriod = new Set<string>();
  for (const it of items) {
    if (it.text.includes(UNMAPPED.repeat(3))) leader.add(it.font);
    if (it.text.includes(".")) hasPeriod.add(it.font);
  }
  const repaired = items.map((it) =>
    leader.has(it.font) && !hasPeriod.has(it.font) && it.text.includes(UNMAPPED) ? { ...it, text: it.text.replaceAll(UNMAPPED, ".") } : it,
  );
  return repaired.filter((it) => !(leader.has(it.font) && LEADER_RE.test(it.text)));
}

type PdfPage = Awaited<ReturnType<Awaited<ReturnType<typeof getDocument>["promise"]>["getPage"]>>;
type Matrix = [number, number, number, number, number, number];
const PAINT_OPS = new Set<number>([OPS.stroke, OPS.closeStroke, OPS.fill, OPS.eoFill, OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke]);

/**
 * Horizontal lines drawn on a page (painted paths at most 1.5 units tall and 3+ wide), in the same
 * coordinates as the text. Follows the transformation matrix through save/restore, transforms and
 * form XObjects. If pdfjs reports paths in a shape this doesn't recognise, the page simply has no
 * rules, and spanning header labels stay as text rather than being guessed onto columns.
 */
async function horizontalRules(page: PdfPage): Promise<Rule[]> {
  let ops;
  try {
    ops = await page.getOperatorList();
  } catch {
    return [];
  }
  const mul = (m: Matrix, t: Matrix): Matrix => [
    m[0] * t[0] + m[2] * t[1],
    m[1] * t[0] + m[3] * t[1],
    m[0] * t[2] + m[2] * t[3],
    m[1] * t[2] + m[3] * t[3],
    m[0] * t[4] + m[2] * t[5] + m[4],
    m[1] * t[4] + m[3] * t[5] + m[5],
  ];
  const isMatrix = (a: unknown): a is Matrix => Array.isArray(a) && a.length === 6 && a.every(Number.isFinite);
  let ctm: Matrix = [1, 0, 0, 1, 0, 0];
  const stack: Matrix[] = [];
  const rules: Rule[] = [];
  ops.fnArray.forEach((fn, i) => {
    const args = ops.argsArray[i] as unknown[] | null;
    if (fn === OPS.save || fn === OPS.paintFormXObjectBegin) {
      stack.push(ctm);
      if (fn === OPS.paintFormXObjectBegin && isMatrix(args?.[0])) ctm = mul(ctm, args[0]);
    } else if (fn === OPS.restore || fn === OPS.paintFormXObjectEnd) {
      ctm = stack.pop() ?? ctm;
    } else if (fn === OPS.transform && isMatrix(args)) {
      ctm = mul(ctm, args);
    } else if (fn === OPS.constructPath && args && PAINT_OPS.has(args[0] as number)) {
      const mm = args[2] as ArrayLike<number> | undefined;
      if (!mm || mm.length !== 4 || !Array.from(mm).every(Number.isFinite)) return;
      const pt = (x: number, y: number) => [ctm[0] * x + ctm[2] * y + ctm[4], ctm[1] * x + ctm[3] * y + ctm[5]] as const;
      const [ax, ay] = pt(mm[0]!, mm[1]!);
      const [bx, by] = pt(mm[2]!, mm[3]!);
      const [x0, x1, y0, y1] = [Math.min(ax, bx), Math.max(ax, bx), Math.min(ay, by), Math.max(ay, by)];
      if (y1 - y0 <= 1.5 && x1 - x0 >= 3) rules.push({ y: (y0 + y1) / 2, x0, x1 });
    }
  });
  return rules;
}

