import type { Block } from "./types.js";

export interface PageSpan {
  /** Character offset in `content` where this page's text starts. */
  offset: number;
  page: number;
}

export interface ChunkDraft {
  ordinal: number;
  kind: "text" | "table";
  headingPath: string | null;
  pageStart: number | null;
  pageEnd: number | null;
  pageSpans: PageSpan[] | null;
  /** Exactly the document's text (what users see and quotes are verified against). */
  content: string;
  /** content prefixed with title/version/section, which is what gets embedded and full-text indexed. */
  embedText: string;
  tokenCount: number;
}

export interface ChunkOptions {
  title: string;
  versionNo: number;
  /** Target size of `embedText` in tokens. The embedding model truncates at 512, so keep well below. */
  targetTokens?: number;
  /** Tokens repeated at the start of the next chunk when a section is split by size. */
  overlapTokens?: number;
  countTokens?: (text: string) => number;
}

/**
 * Rough token estimate (words, with numbers costing extra). Replaced by the
 * embedding model's own tokenizer once embeddings exist (milestone e).
 */
export function estimateTokens(text: string): number {
  const words = text.match(/\S+/g)?.length ?? 0;
  const digits = text.match(/\d/g)?.length ?? 0;
  const punct = text.match(/[|,.;:()$%/-]/g)?.length ?? 0;
  return Math.ceil(words * 1.25 + digits * 0.35 + punct * 0.3);
}

interface Piece {
  text: string;
  page: number | null;
  /** Separator placed before this piece when joined. */
  sep: string;
}

const SENTENCE_SPLIT = /(?<=[.!?])\s+(?=["'(\[]?[A-Z0-9])/;
/**
 * A note printed under a table: "1) ...", "(a) ...", "* ...", "† ...", "Note: ...", "Source: ...".
 * Kept short so an ordinary numbered paragraph after a table isn't swallowed.
 */
const TABLE_NOTE_RE = /^(?:\(?\d{1,2}\)|\(?[a-z]\)|[*†‡§]+|notes?:|sources?:)\s*\S/i;
const TABLE_NOTE_MAX_CHARS = 300;
/** The least room a table part leaves for rows, however long the header it repeats. */
const TABLE_ROW_TOKENS = 200;
const CAPTION_RE = /^(table|tab\.|figure|fig\.|exhibit|schedule|appendix)\s*[\dA-Z]/i;

/** Escapes a table cell for a markdown pipe table: no pipes or newlines can break the grid. */
export function mdCell(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ").trim();
}

export function tableToMarkdown(rows: string[][]): string {
  const [header, ...body] = rows;
  if (!header) return "";
  const line = (r: string[]) => `| ${header.map((_, k) => mdCell(r[k] ?? "")).join(" | ")} |`;
  return [line(header), `| ${header.map(() => "---").join(" | ")} |`, ...body.map(line)].join("\n");
}

/**
 * Blocks -> chunks.
 *  - Text: packed up to the token target; sections never share a chunk; when a
 *    section is split by size the next chunk repeats ~overlapTokens of context.
 *  - Tables: always their own chunk(s). A table too large for one chunk is split
 *    by rows and EVERY part repeats the header row (and caption), so no part is
 *    a meaningless run of numbers.
 *  - Footnotes directly under a table ("1) Excludes ...") join that table's last
 *    chunk: on their own they don't say which table or row they qualify.
 *  - Every chunk records its heading path and the page of each character range.
 */
export function chunkBlocks(blocks: Block[], opts: ChunkOptions): ChunkDraft[] {
  const target = opts.targetTokens ?? 350;
  const overlap = opts.overlapTokens ?? 50;
  const count = opts.countTokens ?? estimateTokens;

  const chunks: ChunkDraft[] = [];
  const headings: { level: number; text: string }[] = [];
  const headingPath = () => (headings.length ? headings.map((h) => h.text).join(" > ") : null);
  const prefix = () => {
    const hp = headingPath();
    return `Document: ${opts.title} (v${opts.versionNo})${hp ? `\nSection: ${hp}` : ""}\n\n`;
  };
  const budget = () => Math.max(60, target - count(prefix()));

  let pieces: Piece[] = [];
  let piecesTokens = 0;

  /** `indexed`: the text to embed and index instead of `content`, when it differs. */
  const emit = (kind: "text" | "table", content: string, spans: PageSpan[], indexed: string = content) => {
    const pages = spans.map((s) => s.page);
    const embedText = prefix() + indexed;
    chunks.push({
      ordinal: chunks.length,
      kind,
      headingPath: headingPath(),
      pageStart: pages.length ? Math.min(...pages) : null,
      pageEnd: pages.length ? Math.max(...pages) : null,
      pageSpans: spans.length ? spans : null,
      content,
      embedText,
      tokenCount: count(embedText),
    });
  };

  const join = (ps: Piece[]) => {
    let content = "";
    const spans: PageSpan[] = [];
    ps.forEach((p, k) => {
      if (k > 0) content += p.sep;
      if (p.page !== null && spans[spans.length - 1]?.page !== p.page) spans.push({ offset: content.length, page: p.page });
      content += p.text;
    });
    return { content, spans };
  };

  const flushText = (keepOverlap: boolean) => {
    if (pieces.length === 0) return;
    const { content, spans } = join(pieces);
    if (content.trim()) emit("text", content, spans);
    if (!keepOverlap || overlap <= 0) {
      pieces = [];
      piecesTokens = 0;
      return;
    }
    // Carry the tail (whole pieces, or the last words of one) into the next chunk.
    const tail: Piece[] = [];
    let t = 0;
    for (let k = pieces.length - 1; k >= 0; k--) {
      const p = pieces[k]!;
      const c = count(p.text);
      if (t + c <= overlap) {
        tail.unshift(p);
        t += c;
      } else {
        if (tail.length === 0) {
          const words = p.text.split(/\s+/);
          const keep = words.slice(-Math.max(5, Math.floor(overlap / 1.3))).join(" ");
          tail.unshift({ ...p, text: keep });
          t = count(keep);
        }
        break;
      }
    }
    pieces = tail.map((p, k) => (k === 0 ? { ...p, sep: "" } : p));
    piecesTokens = t;
  };

  const addPiece = (p: Piece) => {
    const c = count(p.text);
    if (pieces.length > 0 && piecesTokens + c > budget()) flushText(true);
    pieces.push(pieces.length === 0 ? { ...p, sep: "" } : p);
    piecesTokens += c;
  };

  const addParagraph = (text: string, page: number | null) => {
    if (count(text) <= budget()) return addPiece({ text, page, sep: "\n\n" });
    // Too big for one chunk: split by sentences, then by words.
    let first = true;
    for (const sentence of text.split(SENTENCE_SPLIT)) {
      if (count(sentence) <= budget()) {
        addPiece({ text: sentence, page, sep: first ? "\n\n" : " " });
      } else {
        const words = sentence.split(/\s+/);
        const step = Math.max(20, Math.floor(budget() / 1.6));
        for (let w = 0; w < words.length; w += step) {
          addPiece({ text: words.slice(w, w + step).join(" "), page, sep: first && w === 0 ? "\n\n" : " " });
        }
      }
      first = false;
    }
  };

  const addTable = (b: Extract<Block, { type: "table" }>) => {
    // A short preceding "Table 3: ..." line becomes the table's caption instead of dangling in a text chunk.
    // Real reports often put one to three short lines between the caption and the grid (the
    // units, "[Percent change]", or header fragments), so look a few paragraphs back for the
    // "Table …" line and bring those lines along: they say what the numbers mean (D47).
    let caption: string | null = null;
    const isWhole = (k: number) => pieces[k]!.sep === "\n\n" || k === 0;
    for (let k = pieces.length - 1, seen = 0; k >= 0 && seen < 4 && isWhole(k) && pieces[k]!.text.length <= 200; k--, seen++) {
      const t = pieces[k]!.text;
      if (CAPTION_RE.test(t) || (k === pieces.length - 1 && t.endsWith(":"))) {
        const taken = pieces.splice(k);
        caption = taken.map((p) => p.text).join("\n\n");
        piecesTokens -= taken.reduce((n, p) => n + count(p.text), 0);
        break;
      }
    }
    flushText(false);

    const rows = b.rows.filter((r) => r.some((c) => c.trim()));
    if (rows.length === 0) return;
    const rowPages = b.rowPages ?? rows.map(() => b.page);
    const [header, ...body] = rows;
    const head = (caption ? `${caption}\n\n` : "") + tableToMarkdown([header!]);
    const rowLine = (r: string[]) => tableToMarkdown([header!, r]).split("\n")[2]!;
    // What gets embedded and indexed names each label once. A full header repeats a spanning label
    // in every column it covers ("Gross private domestic investment: …" eight times, D53), which
    // made a table outrank prose on word matches by sheer repetition. The content the model reads
    // and quotes keeps the full per-column labels.
    const labels = [...new Set(header!.flatMap((h) => h.split(": ")).map((x) => x.trim()).filter(Boolean))];
    const compact = labels.length < header!.join(": ").split(": ").filter(Boolean).length;
    const indexedHead = (caption ? `${caption}\n\n` : "") + `Columns: ${labels.join(" | ")}`;

    const emitPart = (partRows: string[][], partPages: (number | null)[]) => {
      let content = head;
      const rowsText = partRows.map(rowLine).join("\n");
      const spans: PageSpan[] = [];
      const firstPage = partPages.find((p) => p !== null) ?? b.page;
      if (firstPage !== null && firstPage !== undefined) spans.push({ offset: 0, page: firstPage });
      partRows.forEach((r, k) => {
        content += "\n";
        const pg = partPages[k] ?? null;
        if (pg !== null && spans[spans.length - 1]?.page !== pg) spans.push({ offset: content.length, page: pg });
        content += rowLine(r);
      });
      emit("table", content, spans, compact ? `${indexedHead}\n${rowsText}` : content);
    };

    const headTokens = count(head);
    // Rows always get at least TABLE_ROW_TOKENS beside the header that every part repeats. A table
    // with a full multi-line header (D53) can have a header of 200+ tokens; charged against the
    // ordinary budget it left room for 3–4 rows a part, and doubled the chunks of a statistical report.
    const partBudget = () => Math.max(budget(), headTokens + TABLE_ROW_TOKENS);
    let part: string[][] = [];
    let partPages: (number | null)[] = [];
    let partTokens = headTokens;
    body.forEach((r, k) => {
      const c = count(rowLine(r));
      if (part.length > 0 && partTokens + c > partBudget()) {
        emitPart(part, partPages);
        part = [];
        partPages = [];
        partTokens = headTokens;
      }
      part.push(r);
      partPages.push(rowPages[k + 1] ?? b.page);
      partTokens += c;
    });
    if (part.length > 0 || body.length === 0) emitPart(part, partPages);
  };

  /** Appends a table note to the table chunk just emitted. */
  const attachNote = (chunkIdx: number, text: string, page: number | null) => {
    const c = chunks[chunkIdx]!;
    const offset = c.content.length + 2;
    c.content += `\n\n${text}`;
    if (page !== null) {
      const spans = c.pageSpans ?? [];
      if (spans[spans.length - 1]?.page !== page) spans.push({ offset, page });
      c.pageSpans = spans;
      c.pageStart = c.pageStart === null ? page : Math.min(c.pageStart, page);
      c.pageEnd = c.pageEnd === null ? page : Math.max(c.pageEnd, page);
    }
    c.embedText += `\n\n${text}`;
    c.tokenCount = count(c.embedText);
  };

  // Index of the table chunk the next block may annotate; null once anything else intervenes.
  let tableNoteTarget: number | null = null;
  for (const b of blocks) {
    if (b.type === "paragraph" && tableNoteTarget !== null && b.text.length <= TABLE_NOTE_MAX_CHARS && TABLE_NOTE_RE.test(b.text.trim())) {
      attachNote(tableNoteTarget, b.text.trim(), b.page);
      continue;
    }
    tableNoteTarget = null;
    if (b.type === "heading") {
      flushText(false);
      while (headings.length && headings[headings.length - 1]!.level >= b.level) headings.pop();
      headings.push({ level: b.level, text: b.text });
    } else if (b.type === "paragraph") {
      addParagraph(b.text, b.page);
    } else {
      const before = chunks.length;
      addTable(b);
      if (chunks.length > before && chunks[chunks.length - 1]!.kind === "table") tableNoteTarget = chunks.length - 1;
    }
  }
  flushText(false);
  return chunks;
}

/** The page a character offset in a chunk's content falls on (used to cite the exact page of a quote). */
export function pageForOffset(spans: PageSpan[] | null, offset: number): number | null {
  if (!spans || spans.length === 0) return null;
  let page = spans[0]!.page;
  for (const s of spans) {
    if (s.offset <= offset) page = s.page;
    else break;
  }
  return page;
}
