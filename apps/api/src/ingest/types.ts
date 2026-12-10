/** Structured output of every parser. Chunking only ever sees these. */
export type Block =
  | { type: "heading"; text: string; level: number; page: number | null }
  | { type: "paragraph"; text: string; page: number | null }
  | {
      type: "table";
      rows: string[][];
      page: number | null;
      pageEnd: number | null;
      /** Page of each row (PDF tables that continue across pages); null when unknown. */
      rowPages?: (number | null)[];
    };

export interface ParsedDocument {
  blocks: Block[];
  /** Null for formats without pages (DOCX, TXT, MD). */
  pageCount: number | null;
}

export type ParseKind = "pdf" | "docx" | "txt" | "md";

/** A parse failure retrying can't fix. The message is shown to the user, so it must never contain document text. */
export class UnprocessableDocument extends Error {
  constructor(
    message: string,
    readonly status: "failed" | "unsupported" = "failed",
  ) {
    super(message);
    this.name = "UnprocessableDocument";
  }
}
