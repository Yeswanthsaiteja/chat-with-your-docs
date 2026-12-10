import { parseDocx } from "./docx.js";
import { parsePdf } from "./pdf.js";
import { parseMarkdown, parseTxt } from "./text.js";
import type { ParseKind, ParsedDocument } from "./types.js";

/** Runs the right parser for a file. Called inside the sandbox thread. */
export async function parseByKind(
  kind: ParseKind,
  data: Buffer,
  opts: { maxPages: number; onProgress?: (done: number, total: number) => void },
): Promise<ParsedDocument> {
  switch (kind) {
    case "pdf":
      return parsePdf(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), opts);
    case "docx":
      return parseDocx(data);
    case "txt":
      return parseTxt(data.toString("utf8"));
    case "md":
      return parseMarkdown(data.toString("utf8"));
  }
}

export const KIND_BY_MIME: Record<string, ParseKind> = {
  "application/pdf": "pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "text/plain": "txt",
  "text/markdown": "md",
};
