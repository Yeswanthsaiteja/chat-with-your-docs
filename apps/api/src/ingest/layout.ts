import type { Block } from "./types.js";

/**
 * Layout analysis for PDF text. Pure functions over positioned text runs, so
 * they can be unit-tested without PDFs.
 *
 * Pipeline per page: runs -> lines (by baseline) -> segments (split at wide
 * gaps) -> [two-column prose reordering] -> table regions (by shared vertical
 * whitespace "gutters") -> headings / paragraphs / tables.
 */

export interface RawItem {
  text: string;
  x: number;
  y: number; // baseline, PDF units, origin bottom-left
  w: number;
  size: number;
}

export interface Segment {
  x0: number;
  x1: number;
  text: string;
}

export interface Line {
  page: number;
  y: number;
  size: number;
  segments: Segment[];
  x0: number;
  x1: number;
}

export interface PageText {
  page: number;
  width: number;
  height: number;
  items: RawItem[];
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim();
export const lineText = (l: Line) => norm(l.segments.map((s) => s.text).join(" "));

/** Gap (in multiples of font size) at which two runs on one line become separate segments (table cells / columns). */
const CELL_GAP_EM = 0.9;

export function buildLines(page: PageText): Line[] {
  const items = page.items.filter((i) => i.text.trim().length > 0 && Number.isFinite(i.x) && Number.isFinite(i.y));
  items.sort((a, b) => b.y - a.y || a.x - b.x);

  const groups: RawItem[][] = [];
  for (const it of items) {
    const g = groups[groups.length - 1];
    const tol = Math.max(2, 0.45 * Math.max(it.size, g?.[0]?.size ?? 0));
    if (g && Math.abs(g[0]!.y - it.y) <= tol) g.push(it);
    else groups.push([it]);
  }

  return groups.map((g) => {
    g.sort((a, b) => a.x - b.x);
    const size = median(g.map((i) => i.size)) || 10;
    const segments: Segment[] = [];
    for (const it of g) {
      const prev = segments[segments.length - 1];
      const gap = prev ? it.x - prev.x1 : Infinity;
      if (!prev || gap > CELL_GAP_EM * size) {
        segments.push({ x0: it.x, x1: it.x + it.w, text: it.text });
      } else {
        const needsSpace = gap > 0.15 * size && !/\s$/.test(prev.text) && !/^\s/.test(it.text);
        prev.text += (needsSpace ? " " : "") + it.text;
        prev.x1 = Math.max(prev.x1, it.x + it.w);
      }
    }
    for (const s of segments) s.text = norm(s.text);
    return {
      page: page.page,
      y: g[0]!.y,
      size,
      segments: segments.filter((s) => s.text),
      x0: Math.min(...segments.map((s) => s.x0)),
      x1: Math.max(...segments.map((s) => s.x1)),
    };
  });
}

export function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

// ------------------------------------------------------------ headers/footers

const PAGE_NUMBER_RE = /^(page\s*)?\d{1,4}(\s*(of|\/)\s*\d{1,4})?$/i;

/**
 * Removes running headers/footers: text that appears in the top or bottom
 * margin of many pages (digits normalised, so "Page 3" == "Page 7"), plus bare
 * page numbers in the margins.
 */
export function stripRunningText(pages: { page: number; height: number; lines: Line[] }[]): void {
  const inMargin = (l: Line, h: number) => l.y > h * 0.92 || l.y < h * 0.08;
  const key = (l: Line) => lineText(l).toLowerCase().replace(/\d+/g, "#");
  const counts = new Map<string, number>();
  for (const p of pages) {
    const seen = new Set<string>();
    for (const l of p.lines) if (inMargin(l, p.height)) seen.add(key(l));
    for (const k of seen) counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const threshold = Math.max(3, Math.ceil(pages.length * 0.5));
  for (const p of pages) {
    p.lines = p.lines.filter((l) => {
      if (!inMargin(l, p.height)) return true;
      // A 3+ cell line is far more likely a table header repeated at the top of
      // each page than a running header; keep it (cross-page merging dedupes it).
      if (l.segments.length >= 3) return true;
      if (PAGE_NUMBER_RE.test(lineText(l))) return false;
      return (counts.get(key(l)) ?? 0) < threshold;
    });
  }
}

// ------------------------------------------------------------ two-column prose

/**
 * Academic/newsletter pages set prose in two columns. Read naively, every line
 * would interleave left and right text. If most lines split into two long
 * segments around the page centre, read the left column fully, then the right.
 */
export function reorderTwoColumnProse(lines: Line[], pageWidth: number): Line[] {
  const centre = pageWidth / 2;
  const twoCol = lines.filter((l) => {
    if (l.segments.length !== 2) return false;
    const [a, b] = l.segments as [Segment, Segment];
    const mid = (a.x1 + b.x0) / 2;
    return Math.abs(mid - centre) < pageWidth * 0.08 && a.text.length > 20 && b.text.length > 20;
  });
  if (lines.length < 6 || twoCol.length < lines.length * 0.5) return lines;

  const left: Line[] = [];
  const right: Line[] = [];
  for (const l of lines) {
    const L = l.segments.filter((s) => (s.x0 + s.x1) / 2 < centre);
    const R = l.segments.filter((s) => (s.x0 + s.x1) / 2 >= centre);
    if (L.length) left.push({ ...l, segments: L, x0: L[0]!.x0, x1: L[L.length - 1]!.x1 });
    if (R.length) right.push({ ...l, segments: R, x0: R[0]!.x0, x1: R[R.length - 1]!.x1 });
  }
  return [...left, ...right];
}

// ------------------------------------------------------------ tables

export interface TableRegion {
  start: number; // index into lines (inclusive)
  end: number; // exclusive
  columns: [number, number][];
}

/** Union of x-intervals; gaps narrower than `minGap` don't separate columns. */
function columnIntervals(segs: Segment[], minGap: number): [number, number][] {
  const iv = segs.map((s) => [s.x0, s.x1] as [number, number]).sort((a, b) => a[0] - b[0]);
  const out: [number, number][] = [];
  for (const [a, b] of iv) {
    const last = out[out.length - 1];
    if (last && a <= last[1] + minGap) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/**
 * A table is a run of vertically adjacent lines whose segments leave the same
 * vertical strips of whitespace ("gutters") empty in every line. Justified
 * prose never keeps a gutter for 3+ lines, so this separates tables from text
 * without needing ruling lines.
 */
export function findTables(lines: Line[]): TableRegion[] {
  const regions: TableRegion[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i]!.segments.length < 2) {
      i++;
      continue;
    }
    // Grow a run of lines that are close together and look tabular.
    let j = i + 1;
    while (j < lines.length) {
      const prev = lines[j - 1]!;
      const cur = lines[j]!;
      const gap = prev.y - cur.y;
      if (cur.page !== prev.page || gap <= 0 || gap > 2.6 * Math.max(prev.size, cur.size)) break;
      if (cur.segments.length < 2) {
        // A lone segment continues the table only if it's short (a wrapped cell or a row label).
        const only = cur.segments[0]!;
        if (only.text.length > 60) break;
      }
      j++;
    }
    // Trim trailing single-segment lines.
    while (j - 1 > i && lines[j - 1]!.segments.length < 2) j--;

    const run = lines.slice(i, j);
    const multi = run.filter((l) => l.segments.length >= 2);
    const size = median(run.map((l) => l.size));
    const columns = columnIntervals(
      run.flatMap((l) => l.segments),
      0.6 * size,
    );
    const avgSegLen = multi.flatMap((l) => l.segments).reduce((n, s) => n + s.text.length, 0) / Math.max(1, multi.flatMap((l) => l.segments).length);
    const looksLikeProseColumns = columns.length === 2 && avgSegLen > 40;

    // With only two multi-cell lines, a narrow shared gap can happen by chance in
    // loosely set prose, so demand a wide gutter; 3+ lines sharing a gutter is
    // already strong evidence.
    const minGutter = columns.slice(1).reduce((m, c, k) => Math.min(m, c[0] - columns[k]![1]), Infinity);
    const gutterOk = multi.length >= 3 || minGutter >= 2.5 * size;

    if (multi.length >= 2 && columns.length >= 2 && !looksLikeProseColumns && gutterOk) {
      regions.push({ start: i, end: j, columns });
      i = j;
    } else {
      i++;
    }
  }
  return regions;
}

/** Assigns each line's segments to columns. Lines with text only in non-first columns continue the previous row (wrapped cells). */
export function regionToRows(lines: Line[], region: TableRegion): string[][] {
  const { columns } = region;
  const colOf = (s: Segment) => {
    const c = (s.x0 + s.x1) / 2;
    let best = 0;
    let bestDist = Infinity;
    columns.forEach(([a, b], k) => {
      const d = c < a ? a - c : c > b ? c - b : 0;
      if (d < bestDist) {
        bestDist = d;
        best = k;
      }
    });
    return best;
  };

  const rows: string[][] = [];
  for (const line of lines.slice(region.start, region.end)) {
    const cells = columns.map(() => "");
    for (const s of line.segments) {
      const k = colOf(s);
      cells[k] = cells[k] ? `${cells[k]} ${s.text}` : s.text;
    }
    const isContinuation = rows.length > 0 && cells[0] === "" && cells.filter(Boolean).length <= Math.max(1, Math.floor(columns.length / 2)) && line.segments.length < 2;
    if (isContinuation) {
      const prev = rows[rows.length - 1]!;
      cells.forEach((c, k) => {
        if (c) prev[k] = prev[k] ? `${prev[k]} ${c}` : c;
      });
    } else {
      rows.push(cells);
    }
  }
  // Drop columns that ended up empty in every row.
  const keep = columns.map((_, k) => rows.some((r) => r[k]));
  return rows.map((r) => r.filter((_, k) => keep[k]));
}

// ------------------------------------------------------------ blocks

const BULLET_RE = /^([•▪◦‣∙·\-–*]|\(?\d{1,3}[.)]|\(?[a-z][.)])\s+/i;

/**
 * Converts the lines of all pages into blocks. `bodySize` is the document's
 * dominant font size; noticeably larger short lines become headings, levelled
 * by size rank across the whole document.
 */
export function linesToBlocks(pages: { page: number; lines: Line[]; tables: TableRegion[] }[], bodySize: number): Block[] {
  const isHeadingLine = (l: Line) => {
    const t = lineText(l);
    return l.size >= bodySize * 1.15 && t.length <= 150 && t.length >= 2 && !/[.,;:]$/.test(t) && l.segments.length <= 2;
  };
  const headingSizes = [
    ...new Set(
      pages
        .flatMap((p) => p.lines)
        .filter(isHeadingLine)
        .map((l) => Math.round(l.size * 2) / 2),
    ),
  ].sort((a, b) => b - a);
  const levelOf = (size: number) => Math.min(6, headingSizes.indexOf(Math.round(size * 2) / 2) + 1 || 6);

  const blocks: Block[] = [];
  for (const p of pages) {
    const tableAt = new Map(p.tables.map((t) => [t.start, t]));
    let para: { text: string; last: Line } | null = null;
    const flush = () => {
      if (para) blocks.push({ type: "paragraph", text: para.text, page: p.page });
      para = null;
    };

    for (let i = 0; i < p.lines.length; i++) {
      const t = tableAt.get(i);
      if (t) {
        flush();
        const rows = regionToRows(p.lines, t);
        if (rows.length) blocks.push({ type: "table", rows, page: p.page, pageEnd: p.page, rowPages: rows.map(() => p.page) });
        i = t.end - 1;
        continue;
      }
      const line = p.lines[i]!;
      const text = lineText(line);
      if (!text) continue;

      if (isHeadingLine(line)) {
        flush();
        const prev = blocks[blocks.length - 1];
        // A heading that wraps onto a second line at the same size.
        if (prev?.type === "heading" && prev.page === p.page && prev.level === levelOf(line.size) && i > 0 && p.lines[i - 1]!.y - line.y < line.size * 1.6 && isHeadingLine(p.lines[i - 1]!)) {
          prev.text = `${prev.text} ${text}`;
        } else {
          blocks.push({ type: "heading", text, level: levelOf(line.size), page: p.page });
        }
        continue;
      }

      const startsItem = BULLET_RE.test(text);
      const close = para !== null && (para as { last: Line }).last.y - line.y <= line.size * 1.9 && Math.abs((para as { last: Line }).last.size - line.size) < 1;
      if (para && close && !startsItem) {
        const cur = para as { text: string; last: Line };
        // Re-join words hyphenated across lines ("infor-" + "mation").
        if (/[a-z]-$/.test(cur.text) && /^[a-z]/.test(text)) cur.text = cur.text.slice(0, -1) + text;
        else cur.text = `${cur.text} ${text}`;
        cur.last = line;
      } else {
        flush();
        para = { text, last: line };
      }
    }
    flush();
  }
  return mergeCrossPageTables(blocks);
}

/** A table that continues at the top of the next page with the same column count is one table; a repeated header row is dropped. */
function mergeCrossPageTables(blocks: Block[]): Block[] {
  const out: Block[] = [];
  for (const b of blocks) {
    const prev = out[out.length - 1];
    if (
      b.type === "table" &&
      prev?.type === "table" &&
      prev.pageEnd !== null &&
      b.page === prev.pageEnd + 1 &&
      prev.rows[0]?.length === b.rows[0]?.length
    ) {
      const header = prev.rows[0]!.map(norm).join("|").toLowerCase();
      const dropHeader = Boolean(b.rows[0] && b.rows[0].map(norm).join("|").toLowerCase() === header);
      const rows = dropHeader ? b.rows.slice(1) : b.rows;
      const pages = (b.rowPages ?? b.rows.map(() => b.page)).slice(dropHeader ? 1 : 0);
      prev.rowPages = [...(prev.rowPages ?? prev.rows.map(() => prev.page)), ...pages];
      prev.rows.push(...rows);
      prev.pageEnd = b.pageEnd;
      continue;
    }
    out.push(b);
  }
  return out;
}
