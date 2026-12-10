import { open } from "node:fs/promises";
import yauzl from "yauzl";
import { HttpError } from "../http/errors.js";
import { extensionOf } from "./names.js";

export type DocKind = "pdf" | "docx" | "txt" | "md";

export const MIME: Record<DocKind, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  txt: "text/plain",
  md: "text/markdown",
};

const EXT_TO_KIND: Record<string, DocKind> = { pdf: "pdf", docx: "docx", txt: "txt", md: "md", markdown: "md" };

export const ALLOWED_EXTENSIONS = Object.keys(EXT_TO_KIND).map((e) => `.${e}`);

/** Limits for DOCX (zip) archives, to refuse zip bombs before anything decompresses them. */
export const ZIP_LIMITS = {
  maxEntries: 5_000,
  maxTotalUncompressed: 200 * 1024 * 1024,
  /** Per-entry compression ratio above which a large entry is treated as a bomb. */
  maxRatio: 100,
  ratioAppliesAbove: 5 * 1024 * 1024,
};

const unsupported = (msg: string) => new HttpError(415, "unsupported_file", msg);

/**
 * Decide what a file really is from its bytes, and require that to agree with
 * its extension. The extension alone is never trusted; the browser's MIME type
 * is ignored entirely.
 */
export async function detectKind(filename: string, head: Buffer, tmpPath: string, size: number): Promise<DocKind> {
  const ext = extensionOf(filename);
  const claimed = EXT_TO_KIND[ext];
  if (!claimed) {
    throw unsupported(`Unsupported file type. Allowed: ${ALLOWED_EXTENSIONS.join(", ")}`);
  }

  const looksPdf = isPdf(head);
  const looksZip = head.length >= 4 && head.readUInt32LE(0) === 0x04034b50;

  switch (claimed) {
    case "pdf":
      if (!looksPdf) throw unsupported("This file is named .pdf but is not a PDF");
      return "pdf";
    case "docx":
      if (!looksZip) throw unsupported("This file is named .docx but is not a Word document");
      await inspectDocx(tmpPath);
      return "docx";
    case "txt":
    case "md":
      if (looksPdf || looksZip || hasBinaryMarkers(head)) {
        throw unsupported(`This file is named .${ext} but contains binary data`);
      }
      await assertUtf8(tmpPath, size);
      return claimed;
  }
}

function isPdf(head: Buffer): boolean {
  // The spec allows junk before the header; real files have it within the first KB.
  return head.subarray(0, 1024).includes("%PDF-");
}

function hasBinaryMarkers(head: Buffer): boolean {
  // NUL bytes don't occur in UTF-8 text; common executables/images are also rejected.
  if (head.includes(0)) return true;
  const sigs = [Buffer.from("MZ"), Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from([0xff, 0xd8, 0xff])];
  return sigs.some((s) => head.subarray(0, s.length).equals(s));
}

async function assertUtf8(tmpPath: string, size: number): Promise<void> {
  // Files are bounded by MAX_UPLOAD_MB, so decoding in one go is acceptable.
  const fh = await open(tmpPath, "r");
  try {
    const buf = Buffer.alloc(size);
    await fh.read(buf, 0, size, 0);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
    if (text.includes("\u0000")) throw new Error("nul");
    if (text.trim().length === 0) throw new HttpError(400, "empty_file", "The file has no text");
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw unsupported("Text files must be UTF-8 encoded");
  } finally {
    await fh.close();
  }
}

/**
 * Reads ONLY the zip central directory (no decompression) and checks that it
 * is a Word document and not a zip bomb. Declared sizes can lie, so the parser
 * also caps output when it actually inflates (milestone d).
 */
async function inspectDocx(tmpPath: string): Promise<void> {
  const zip = await new Promise<yauzl.ZipFile>((resolve, reject) =>
    yauzl.open(tmpPath, { lazyEntries: true, autoClose: true, strictFileNames: false, validateEntrySizes: true }, (err, z) =>
      err || !z ? reject(err ?? new Error("zip")) : resolve(z),
    ),
  ).catch(() => {
    throw unsupported("This .docx file is damaged or not a Word document");
  });

  let entries = 0;
  let total = 0;
  let hasContentTypes = false;
  let hasDocument = false;

  await new Promise<void>((resolve, reject) => {
    const stop = (e: HttpError) => {
      zip.close();
      reject(e);
    };
    zip.on("entry", (e: yauzl.Entry) => {
      entries++;
      total += e.uncompressedSize;
      if (e.fileName === "[Content_Types].xml") hasContentTypes = true;
      if (e.fileName === "word/document.xml") hasDocument = true;
      if ((e.generalPurposeBitFlag & 0x1) !== 0) return stop(unsupported("Encrypted Word documents are not supported"));
      if (entries > ZIP_LIMITS.maxEntries || total > ZIP_LIMITS.maxTotalUncompressed) {
        return stop(unsupported("This document expands to an unsafe size and was rejected"));
      }
      if (
        e.uncompressedSize > ZIP_LIMITS.ratioAppliesAbove &&
        e.uncompressedSize / Math.max(1, e.compressedSize) > ZIP_LIMITS.maxRatio
      ) {
        return stop(unsupported("This document expands to an unsafe size and was rejected"));
      }
      zip.readEntry();
    });
    zip.on("end", () => resolve());
    zip.on("error", () => reject(unsupported("This .docx file is damaged or not a Word document")));
    zip.readEntry();
  });

  if (!hasContentTypes || !hasDocument) throw unsupported("This .docx file is not a Word document");
}
