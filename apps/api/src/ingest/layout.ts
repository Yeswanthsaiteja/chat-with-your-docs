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
  /** The text runs merged into this segment, when there was more than one. */
  parts?: { x0: number; x1: number; text: string; size: number }[];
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
/** A figure written with a decimal point or thousands commas: 3.8, –.7, 10,769.2, (1,250). */
const FORMATTED_FIGURE_RE = /^[(]?[-–−+]?[$€£]?(\d{1,3}(,\d{3})+(\.\d+)?|\d*\.\d+)%?[)]?$/;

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
    let prevSize = size;
    for (const it of g) {
      const prev = segments[segments.length - 1];
      const gap = prev ? it.x - prev.x1 : Infinity;
      if (!prev || gap > CELL_GAP_EM * size) {
        prevSize = it.size;
        segments.push({ x0: it.x, x1: it.x + it.w, text: it.text });
      } else {
        const needsSpace = gap > 0.15 * size && !/\s$/.test(prev.text) && !/^\s/.test(it.text);
        prev.parts ??= [{ x0: prev.x0, x1: prev.x1, text: prev.text, size: prevSize }];
        prev.parts.push({ x0: it.x, x1: it.x + it.w, text: it.text, size: it.size });
        prev.text += (needsSpace ? " " : "") + it.text;
        prev.x1 = Math.max(prev.x1, it.x + it.w);
      }
    }
    for (const s of segments) {
      s.text = norm(s.text);
      if (s.parts) s.parts = s.parts.map((p) => ({ ...p, text: norm(p.text) })).filter((p) => p.text);
      if (s.parts && s.parts.length < 2) delete s.parts;
    }
    const split = segments.flatMap((s) => splitFigures(s, size));
    return {
      page: page.page,
      y: g[0]!.y,
      size,
      segments: split.filter((s) => s.text),
      x0: Math.min(...split.map((s) => s.x0)),
      x1: Math.max(...split.map((s) => s.x1)),
    };
  });
}

/**
 * A segment made only of figures with visible gaps between them ("405.5 10,769.2 10,312.3",
 * "71,410 70,499 911") is several cells: in wide tables of 5-digit values the gutter can be narrower
 * than CELL_GAP_EM, and a number can arrive as several runs ("432", ".", "9"). Split at the gaps,
 * unless two neighbours could be one number with a space for thousands separator ("14 769").
 */
function splitFigures(s: Segment, size: number): Segment[] {
  if (!s.parts || !/\s/.test(s.text)) return [s];
  // A footnote mark in smaller print stays with its figure, as a mark: "2023 1".
  const pieces: (Segment & { figure: string })[] = [];
  for (const p of s.parts) {
    const cur = pieces[pieces.length - 1];
    const mark = p.size < 0.85 * size && /^\d{1,2}$/.test(p.text);
    if (cur && mark) {
      cur.text += ` ${p.text}`;
      cur.x1 = Math.max(cur.x1, p.x1);
    } else if (cur && p.x0 - cur.x1 <= 0.25 * size) {
      cur.text += p.text;
      cur.figure += p.text;
      cur.x1 = Math.max(cur.x1, p.x1);
    } else {
      pieces.push({ x0: p.x0, x1: p.x1, text: p.text, figure: p.text });
    }
  }
  const thousands = pieces.some((p, k) => k > 0 && /^\d{1,3}$/.test(pieces[k - 1]!.figure) && /^\d{3}([.,]\d+)?$/.test(p.figure));
  // A range of figures ("5.50–5.50", a high-low cell) is one cell too.
  const figureOrRange = (t: string) => isNumeric(t) || t.split(/[–-]/).filter(Boolean).length === 2 && t.split(/(?<=\d)[–-]/).every((x) => isNumeric(x));
  if (pieces.length < 2 || thousands || !pieces.every((p) => figureOrRange(p.figure))) return [s];
  return pieces.map(({ figure: _figure, ...p }) => p);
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
  /** Set when the table opens with a header of 2+ lines: the index of its first data line (D53). */
  dataStart?: number;
}

/** A horizontal line drawn on the page (PDF units), such as the rule under a spanning table header. */
export interface Rule {
  y: number;
  x0: number;
  x1: number;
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
  let lastEnd = 0;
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
      regions.push(withMultiLineHeader(lines, { start: i, end: j, columns }, lastEnd));
      i = j;
      lastEnd = j;
    } else {
      i++;
    }
  }
  return regions;
}

// ------------------------------------------------------------ multi-line headers (D53)

/** A cell that is a number: 4.0, –1.9, .7, 1,234, (3.2), 12%, $5, 1973. */
const NUMERIC_RE = /^[(]?[-–−+]?[$€£]?(\d[\d,]*(\.\d+)?|\.\d+)%?[)]?$/;
const isNumeric = (t: string) => NUMERIC_RE.test(t.trim());
/**
 * The figures on a line. Footnote markers aren't figures: numbers in noticeably smaller print
 * ("Motor vehicles ¹"), and a bare 1–2 digit number on a line that is mostly words ("parts ²").
 */
const figures = (l: Line, size: number) => {
  if (l.size < 0.85 * size) return 0;
  const nums = l.segments.filter((s) => isNumeric(s.text));
  const mostlyNumbers = nums.length * 2 > l.segments.length;
  return nums.filter((s) => mostlyNumbers || !/^\d{1,2}$/.test(s.text.trim())).length;
};
const CAPTION_LIKE_RE = /^(table|tab\.|figure|fig\.|exhibit|chart|schedule|appendix|sources?|notes?)\b/i;

/**
 * Statistical tables often stack their column labels over several lines, with spanning labels
 * ("Personal consumption expenditures") above groups of columns and some label lines printed
 * above the first line the table finder sees. Read row by row, those fragments become rows of
 * scattered words, and a spanning label wider than one column glues its columns together.
 *
 * When a table opens with 2+ lines that hold no numbers, followed by 2+ lines that hold several,
 * those opening lines are its header: columns come from the data lines only, and short label lines
 * directly above (same size, no caption, nothing ending in punctuation) join the header.
 */
function withMultiLineHeader(lines: Line[], region: TableRegion, floor: number): TableRegion {
  const { start, end } = region;
  const tableSize = median(lines.slice(start, end).map((l) => l.size));
  const isDataLine = (l: Line) => figures(l, tableSize) >= 2;
  let d = start;
  while (d < end && !isDataLine(lines[d]!)) {
    if (figures(lines[d]!, tableSize) > 0) return region; // a text row with a figure: not a header
    d++;
  }
  const data = lines.slice(d, end);
  if (d - start < 2 || data.filter(isDataLine).length < 2) return region;
  // A last "header" line holding only a stub-column label is a section row ("Europe"), not a header.
  const stubEnd = Math.min(...data.filter(isDataLine).map((l) => l.segments[0]!.x1));
  while (d - start >= 2 && lines[d - 1]!.segments.length === 1 && lines[d - 1]!.segments[0]!.x0 < stubEnd) d--;
  if (d - start < 2) return region;

  const size = median(data.map((l) => l.size));
  // Columns from the lines with figures only: a section label inside the table ("Value added")
  // would otherwise bridge the gutters it sits over and glue those columns together.
  const columns = columnIntervals(data.filter(isDataLine).flatMap((l) => l.segments), 0.6 * size);
  if (columns.length < 2) return region;
  const x0 = Math.min(...lines.slice(start, end).map((l) => l.x0));
  const x1 = Math.max(...lines.slice(start, end).map((l) => l.x1));
  let s = start;
  while (s - 1 >= floor) {
    const l = lines[s - 1]!;
    const below = lines[s]!;
    const gap = l.y - below.y;
    const fits =
      l.page === below.page &&
      Math.abs(l.size - size) <= 0.5 &&
      gap > 0 &&
      gap <= 2.6 * size &&
      l.x0 >= x0 - size &&
      l.x1 <= x1 + size &&
      figures(l, size) === 0 &&
      l.segments.every((g) => g.text.length <= 60 && !/[.:;]$/.test(g.text) && !/^[[(]/.test(g.text) && !CAPTION_LIKE_RE.test(g.text));
    if (!fits) break;
    s--;
  }
  return { start: s, end, columns, dataStart: d };
}

interface LabelBlock {
  x0: number;
  x1: number;
  top: number;
  bottom: number;
  text: string;
  last: { x0: number; x1: number };
}
const centre = (a: { x0: number; x1: number }) => (a.x0 + a.x1) / 2;
const overlaps = (a: { x0: number; x1: number }, b: [number, number]) => Math.min(a.x1, b[1]) - Math.max(a.x0, b[0]) > 0;

/**
 * Turns the header lines into one label per column.
 * - Fragments stacked in one column join into one label; a word hyphenated across lines is re-joined ("Struc-" + "tures").
 * - A label is a spanning label when a rule is drawn just under it across 2+ columns (the rule under the
 *   whole header doesn't count). Text width can't tell: "Exports" over three narrow columns is no wider than one.
 *   It governs the columns under that rule. Rules under neighbouring labels often touch, so a shared rule
 *   is split between its labels, each centred over its own columns.
 * - Any other label belongs to the column it sits over. Labels of neighbouring columns that the line
 *   builder merged because they nearly touch ("3-month 6-month") are split where the gap is wider than
 *   a word space and each part sits over a different column. A spanning label arrives as one run.
 * - If a rule can't be split between the labels on it (the rule under most of the header, with a few
 *   columns' labels continuing below), labels on it that fit one column are that column's own labels.
 * - Each column's header is its spanning labels, top first, then its own label: "Gross private domestic
 *   investment: Fixed investment: Residential".
 * A label over several columns with no rule under it is not guessed onto columns: it's returned in
 * `unplaced` and kept as text before the table.
 */
export function composeHeader(header: Line[], columns: [number, number][], rules: Rule[]): { cells: string[]; unplaced: string[] } {
  const size = median(header.map((l) => l.size)) || 10;
  const lowest = Math.min(...header.map((l) => l.y));
  const colCentres = columns.map(([a, b]) => (a + b) / 2);

  // A rule below the last header line is the line under the whole header; it says nothing about spans.
  const spans = mergeRules(rules).filter((r) => r.y >= lowest && colCentres.filter((c) => c >= r.x0 && c <= r.x1).length >= 2);
  const ruleUnder = (b: { x0: number; x1: number }, y: number) =>
    spans.filter((r) => r.y < y && y - r.y <= 2.2 * size && r.x0 <= centre(b) && centre(b) <= r.x1).sort((p, q) => q.y - p.y)[0];
  const colHits = (b: { x0: number; x1: number }) => columns.map((c, k) => (overlaps(b, c) ? k : -1)).filter((k) => k >= 0);
  const cells = headerCells(rules, header, size);
  /** The one column a piece of text sits over, or -1. */
  const singleColumn = (b: { x0: number; x1: number }) => {
    if (cells) return columns.findIndex(([a, z]) => cells.some(([p, q]) => centre(b) >= p && centre(b) <= q && (a + z) / 2 >= p && (a + z) / 2 <= q));
    const hits = colHits(b);
    return hits.length === 1 ? hits[0]! : -1;
  };

  const frags: { x0: number; x1: number; y: number; text: string }[] = [];
  for (const l of header) {
    for (const g of l.segments) {
      const pieces: { x0: number; x1: number; text: string }[] = [];
      for (const p of g.parts ?? []) {
        const cur = pieces[pieces.length - 1];
        if (cur && p.x0 - cur.x1 <= 0.4 * size) [cur.x1, cur.text] = [Math.max(cur.x1, p.x1), `${cur.text} ${p.text}`];
        else pieces.push({ x0: p.x0, x1: p.x1, text: p.text });
      }
      const cols = pieces.map(singleColumn);
      if (pieces.length >= 2 && cols.every((c) => c >= 0) && new Set(cols).size === cols.length) {
        for (const p of pieces) frags.push({ ...p, y: l.y });
      } else {
        frags.push({ x0: g.x0, x1: g.x1, y: l.y, text: g.text });
      }
    }
  }
  frags.sort((a, b) => b.y - a.y || a.x0 - b.x0);
  const blocks: LabelBlock[] = [];
  for (const f of frags) {
    const b = blocks.find((b) => {
      const dy = b.bottom - f.y;
      return dy > 0 && dy <= 1.4 * size && centre(f) >= b.last.x0 && centre(f) <= b.last.x1 && centre(b.last) >= f.x0 && centre(b.last) <= f.x1;
    });
    if (b) {
      b.text = joinLabel(b.text, f.text);
      b.x0 = Math.min(b.x0, f.x0);
      b.x1 = Math.max(b.x1, f.x1);
      b.bottom = f.y;
      b.last = f;
    } else {
      blocks.push({ x0: f.x0, x1: f.x1, top: f.y, bottom: f.y, text: f.text, last: f });
    }
  }

  // A lone footnote marker ("1") belongs to the label just left of it: "Motor vehicles 1".
  for (const m of [...blocks]) {
    if (!/^\d{1,2}$/.test(m.text) || m.top !== m.bottom) continue;
    const owner = blocks.find((b) => b !== m && b.last.x1 <= m.x0 + 1 && m.x0 - b.last.x1 <= 1.5 * size && Math.abs(b.bottom - m.top) <= size);
    if (owner) {
      owner.text = `${owner.text} ${m.text}`;
      blocks.splice(blocks.indexOf(m), 1);
    }
  }

  // Columns. Where the rules are drawn cell by cell, their pieces are the cells: a label belongs to
  // the cell it's centred in (labels are centred, figures right-aligned, so they needn't overlap), and
  // a cell with no figures is a column of its own. Otherwise a label belongs to the one column it
  // overlaps, or failing that to a clearly nearest column; a label over no data gets a column of its
  // own (it still counts when splitting a rule between spanning labels).
  type Col = { data: number; x0: number; x1: number; own: LabelBlock[]; groups: LabelBlock[] };
  const cols: Col[] = columns.map(([a, b], k) => ({ data: k, x0: a, x1: b, own: [], groups: [] }));
  if (cells) {
    for (const c of cols) {
      const cell = cells.find(([a, b]) => centre(c) >= a && centre(c) <= b);
      if (cell) [c.x0, c.x1] = cell;
    }
    for (const [a, b] of cells) if (!cols.some((c) => c.x0 === a && c.x1 === b)) cols.push({ data: -1, x0: a, x1: b, own: [], groups: [] });
  }
  const columnFor = (b: LabelBlock): Col | null => {
    const cx = centre(b);
    if (cells) {
      const inCell = cols.filter((c) => cx >= c.x0 && cx <= c.x1);
      if (inCell.length) return inCell.sort((p, q) => Math.abs(centre(p) - cx) - Math.abs(centre(q) - cx))[0]!;
    }
    const hit = colHits(b);
    if (hit.length === 1) return cols.find((c) => c.data === hit[0])!;
    if (hit.length >= 2) return null;
    const near = cols.filter((c) => c.data >= 0).sort((p, q) => Math.abs(centre(p) - cx) - Math.abs(centre(q) - cx));
    if (near.length >= 2 && Math.abs(centre(near[0]!) - cx) < 0.6 * Math.abs(centre(near[1]!) - cx)) return near[0]!;
    const own: Col = { data: -1, x0: b.x0, x1: b.x1, own: [], groups: [] };
    cols.push(own);
    return own;
  };
  const byRule = new Map<Rule, LabelBlock[]>();
  const unplaced: LabelBlock[] = [];
  for (const b of blocks) {
    const rule = ruleUnder(b, b.bottom);
    const col = rule ? null : columnFor(b);
    if (rule) byRule.set(rule, [...(byRule.get(rule) ?? []), b]);
    else if (col) col.own.push(b);
    else unplaced.push(b);
  }
  cols.sort((a, b) => a.x0 - b.x0);
  if (!cells) for (const c of cols) for (const b of c.own) [c.x0, c.x1] = [Math.min(c.x0, b.x0), Math.max(c.x1, b.x1)];

  for (const [rule, labels] of byRule) {
    labels.sort((a, b) => centre(a) - centre(b));
    const under = cols.filter((c) => centre(c) >= rule.x0 && centre(c) <= rule.x1);
    const runs = splitRuns(under, labels);
    if (!runs) {
      for (const b of labels) {
        const col = colHits(b).length <= 1 ? columnFor(b) : null;
        if (col) col.own.push(b);
        else unplaced.push(b);
      }
      continue;
    }
    runs.forEach((run, k) => run.forEach((c) => c.groups.push(labels[k]!)));
  }

  const out = columns.map(() => "");
  for (const c of cols) {
    // A labelled column with no figures: keep its label as text rather than drop it.
    if (c.data < 0) {
      unplaced.push(...c.own);
      continue;
    }
    const parts = [...c.groups.sort((a, b) => b.top - a.top).map((g) => g.text), c.own.sort((a, b) => b.top - a.top).map((b) => b.text).reduce((t, x) => (t ? joinLabel(t, x) : x), "")];
    out[c.data] = parts.filter(Boolean).join(": ");
  }
  return { cells: out, unplaced: unplaced.sort((a, b) => b.top - a.top || a.x0 - b.x0).map((b) => b.text) };
}

/**
 * The header's cells, when the PDF draws its rules cell by cell: the row of rule pieces near the
 * header (its top or bottom border) with the most pieces, if they sit side by side without
 * overlapping. Null when there's no such row (rules drawn as whole lines, or none).
 */
function headerCells(rules: Rule[], header: Line[], size: number): [number, number][] | null {
  const top = Math.max(...header.map((l) => l.y)) + 2.5 * size;
  const bottom = Math.min(...header.map((l) => l.y)) - 2.5 * size;
  const rows: Rule[][] = [];
  for (const r of [...rules].filter((r) => r.y <= top && r.y >= bottom).sort((a, b) => a.y - b.y || a.x0 - b.x0)) {
    const row = rows.find((row) => Math.abs(row[0]!.y - r.y) <= 0.5);
    if (row) row.push(r);
    else rows.push([r]);
  }
  const ok = rows.filter((row) => row.length >= 2 && row.every((r, k) => k === 0 || r.x0 >= row[k - 1]!.x1 - 1));
  const best = ok.sort((a, b) => b.length - a.length || a[0]!.y - b[0]!.y)[0];
  return best ? best.map((r) => [r.x0, r.x1] as [number, number]) : null;
}

/** Joins two lines of a label, re-joining a word hyphenated across them ("Struc-" + "tures"). */
const joinLabel = (a: string, b: string) => (/[a-z]-$/.test(a) && /^[a-z]/.test(b) ? a.slice(0, -1) + b : `${a} ${b}`);

/** Rule pieces at the same height that touch are one rule (some PDFs draw a rule cell by cell). */
function mergeRules(rules: Rule[]): Rule[] {
  const merged: Rule[] = [];
  for (const r of [...rules].sort((a, b) => a.y - b.y || a.x0 - b.x0)) {
    const m = merged.find((m) => Math.abs(m.y - r.y) <= 0.5 && r.x0 <= m.x1 + 1.5 && r.x1 >= m.x0 - 1.5);
    if (m) [m.x0, m.x1] = [Math.min(m.x0, r.x0), Math.max(m.x1, r.x1)];
    else merged.push({ ...r });
  }
  return merged;
}

/**
 * Splits the columns under one rule into consecutive runs, one per label (labels sorted by x), so
 * each label sits inside its run and the runs' midpoints are as close as possible to the labels'
 * centres. Returns null if no split puts every label inside its run, close to the run's middle.
 */
function splitRuns<C extends { x0: number; x1: number }>(cols: C[], labels: LabelBlock[]): C[][] | null {
  const k = labels.length;
  if (cols.length < k) return null;
  let best: { cost: number; cuts: number[] } | null = null;
  const search = (from: number, idx: number, cuts: number[], cost: number) => {
    if (idx === k - 1) {
      const c = runCost(cols.slice(from), labels[idx]!);
      if (c !== null && (!best || cost + c < best.cost)) best = { cost: cost + c, cuts: [...cuts, cols.length] };
      return;
    }
    for (let to = from + 1; to <= cols.length - (k - 1 - idx); to++) {
      const c = runCost(cols.slice(from, to), labels[idx]!);
      if (c !== null) search(to, idx + 1, [...cuts, to], cost + c);
    }
  };
  search(0, 0, [], 0);
  if (!best) return null;
  const runs: C[][] = [];
  let from = 0;
  for (const to of (best as { cuts: number[] }).cuts) {
    runs.push(cols.slice(from, to));
    from = to;
  }
  return runs;
}

function runCost(run: { x0: number; x1: number }[], label: LabelBlock): number | null {
  const x0 = run[0]!.x0;
  const x1 = run[run.length - 1]!.x1;
  const c = centre(label);
  if (c < x0 || c > x1) return null;
  const err = Math.abs((x0 + x1) / 2 - c);
  // Close means within 6 units (about an em of table print) or a quarter of the run's width.
  return err <= Math.max(6, 0.25 * (x1 - x0)) ? err : null;
}

/** Assigns each line's segments to columns. Lines with text only in non-first columns continue the previous row (wrapped cells). */
export function regionToRows(lines: Line[], region: TableRegion, rules: Rule[] = []): string[][] {
  return regionToTable(lines, region, rules).rows;
}

/** The table's rows, plus any spanning header labels that couldn't be placed over columns (kept as text). */
export function regionToTable(lines: Line[], region: TableRegion, rules: Rule[] = []): { rows: string[][]; unplaced: string[] } {
  if (region.dataStart !== undefined) {
    // A lone label under the rule that closes the header starts the data ("Value added"); it isn't
    // part of the header. Left in, it would make that closing rule look like a spanning label's.
    let dataStart = region.dataStart;
    const [left, right] = [region.columns[0]![0], region.columns[region.columns.length - 1]![1]];
    const wide = mergeRules(rules).filter((r) => r.x1 - r.x0 >= 0.6 * (right - left));
    while (dataStart - region.start >= 3) {
      const last = lines[dataStart - 1]!;
      const above = lines[dataStart - 2]!;
      const closed = wide.some((r) => r.y < above.y && r.y > last.y);
      if (last.segments.length !== 1 || !closed) break;
      dataStart--;
    }
    const header = lines.slice(region.start, dataStart);
    // Where the rules give the cells, they are the columns: right-aligned figures widen down the
    // table (7-digit values) until the gaps between columns close, and gap-based columns run together.
    // Used only if every figure sits inside a cell.
    const ruled = headerCells(rules, header, median(header.map((l) => l.size)) || 10);
    const figuresIn = lines.slice(dataStart, region.end).flatMap((l) => l.segments.filter((g) => isNumeric(g.text)));
    const fits = ruled && figuresIn.length > 0 && figuresIn.every((g) => ruled.some(([a, b]) => centre(g) >= a && centre(g) <= b));
    const columns = fits ? ruled : region.columns;
    const { cells, unplaced } = composeHeader(header, columns, rules);
    const body = bodyRows(lines, { ...region, start: dataStart, columns }, true);
    const keep = columns.map((_, k) => body.some((r) => r[k]));
    // A labelled column with no figures: keep its label as text rather than drop it.
    columns.forEach((_, k) => {
      if (!keep[k] && cells[k]) unplaced.push(cells[k]!);
    });
    return { rows: [cells, ...body].map((r) => r.filter((_, k) => keep[k])), unplaced };
  }
  const rows = bodyRows(lines, region);
  // Drop columns that ended up empty in every row.
  const keep = region.columns.map((_, k) => rows.some((r) => r[k]));
  return { rows: rows.map((r) => r.filter((_, k) => keep[k])), unplaced: [] };
}

/** `sectionRows`: a lone label over several columns is a row of its own (a section label), not a wrapped cell. */
function bodyRows(lines: Line[], region: TableRegion, sectionRows = false): string[][] {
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
    const lone = line.segments.length === 1 ? line.segments[0]! : null;
    if (sectionRows && lone && !isNumeric(lone.text) && (colOf(lone) !== 0 || columns.filter((c) => overlaps(lone, c)).length >= 2)) {
      cells[0] = line.segments[0]!.text;
      rows.push(cells);
      continue;
    }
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
  return rows;
}

// ------------------------------------------------------------ blocks

const BULLET_RE = /^([•▪◦‣∙·\-–*]|\(?\d{1,3}[.)]|\(?[a-z][.)])\s+/i;

/**
 * Converts the lines of all pages into blocks. `bodySize` is the document's
 * dominant font size; noticeably larger short lines become headings, levelled
 * by size rank across the whole document.
 */
export function linesToBlocks(pages: { page: number; lines: Line[]; tables: TableRegion[]; rules?: Rule[] }[], bodySize: number): Block[] {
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
        const { rows, unplaced } = regionToTable(p.lines, t, p.rules ?? []);
        if (unplaced.length) blocks.push({ type: "paragraph", text: unplaced.join(" "), page: p.page });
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
