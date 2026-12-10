import type { Block, ParsedDocument } from "./types.js";

/** Plain text: paragraphs separated by blank lines. No headings, no pages. */
export function parseTxt(text: string): ParsedDocument {
  const blocks: Block[] = text
    .replace(/^﻿/, "")
    .replace(/\r\n?/g, "\n")
    .split(/\n\s*\n/)
    .map((p) => p.replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, " ").trim())
    .filter(Boolean)
    .map((t) => ({ type: "paragraph" as const, text: t, page: null }));
  return { blocks, pageCount: null };
}

const TABLE_SEP_RE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

function splitRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, "|").trim());
}

/**
 * Markdown: ATX headings, GFM pipe tables, lists, fenced code, paragraphs.
 * Deliberately small: we need structure for chunking, not rendering.
 */
export function parseMarkdown(text: string): ParsedDocument {
  const lines = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let para: string[] = [];
  const flush = () => {
    const t = para.join(" ").replace(/\s+/g, " ").trim();
    if (t) blocks.push({ type: "paragraph", text: t, page: null });
    para = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const fence = /^\s*(```|~~~)/.exec(line);
    if (fence) {
      flush();
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i]!.trim().startsWith(fence[1]!)) body.push(lines[i++]!);
      if (body.join("").trim()) blocks.push({ type: "paragraph", text: body.join("\n").trim(), page: null });
      continue;
    }
    const h = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (h) {
      flush();
      if (h[2]) blocks.push({ type: "heading", text: h[2], level: h[1]!.length, page: null });
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && TABLE_SEP_RE.test(lines[i + 1]!)) {
      flush();
      const header = splitRow(line);
      const rows = [header];
      i += 2;
      while (i < lines.length && lines[i]!.includes("|") && lines[i]!.trim()) {
        const cells = splitRow(lines[i]!);
        rows.push(header.map((_, k) => cells[k] ?? ""));
        i++;
      }
      i--;
      blocks.push({ type: "table", rows, page: null, pageEnd: null });
      continue;
    }
    if (/^\s*([-*+]|\d{1,3}[.)])\s+/.test(line)) {
      flush();
      para.push(line.trim());
      flush();
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    para.push(line.trim());
  }
  flush();
  return { blocks, pageCount: null };
}
