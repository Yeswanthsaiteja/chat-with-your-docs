import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import busboy from "busboy";
import type { Request } from "express";
import { HttpError } from "../http/errors.js";

export interface ReceivedUpload {
  tmpPath: string;
  filename: string;
  size: number;
  sha256: Buffer;
  /** First bytes of the file, for magic-byte sniffing. */
  head: Buffer;
  fields: Record<string, string>;
}

const HEAD_BYTES = 8 * 1024;
const MULTIPART_OVERHEAD = 64 * 1024;

const tooLarge = (maxBytes: number) =>
  new HttpError(413, "file_too_large", `File is larger than the ${Math.round(maxBytes / 1024 / 1024)} MB limit`);

/**
 * Streams a single-file multipart upload to a temp file while hashing it and
 * keeping its first bytes. Never buffers the whole file in memory. Enforces the
 * size limit both from Content-Length (reject early) and while streaming.
 * The caller owns `tmpPath` on success; on any failure it is removed here.
 */
export async function receiveUpload(req: Request, opts: { tmpDir: string; maxBytes: number }): Promise<ReceivedUpload> {
  const declared = Number(req.headers["content-length"] ?? NaN);
  if (Number.isFinite(declared) && declared > opts.maxBytes + MULTIPART_OVERHEAD) throw tooLarge(opts.maxBytes);
  if (!req.headers["content-type"]?.startsWith("multipart/form-data")) {
    throw new HttpError(400, "invalid_request", "Expected a multipart/form-data upload");
  }

  await mkdir(opts.tmpDir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(opts.tmpDir, `${randomUUID()}.part`);

  return new Promise<ReceivedUpload>((resolve, reject) => {
    let bb: busboy.Busboy;
    try {
      bb = busboy({
        headers: req.headers,
        defParamCharset: "utf8",
        limits: { files: 1, fileSize: opts.maxBytes, fields: 10, fieldSize: 1024, parts: 12 },
      });
    } catch {
      reject(new HttpError(400, "invalid_request", "Malformed multipart upload"));
      return;
    }

    const fields: Record<string, string> = {};
    let fileDone: Promise<{ size: number; sha256: Buffer; head: Buffer; filename: string; truncated: boolean }> | null = null;
    let sawSecondFile = false;

    bb.on("field", (name, value) => {
      fields[name] = value;
    });

    bb.on("file", (name, stream, info) => {
      if (name !== "file" || fileDone) {
        sawSecondFile = sawSecondFile || Boolean(fileDone);
        stream.resume(); // discard
        return;
      }
      const hash = createHash("sha256");
      const headChunks: Buffer[] = [];
      let headLen = 0;
      let size = 0;
      let truncated = false;
      stream.on("limit", () => {
        truncated = true;
      });
      const tap = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          size += chunk.length;
          hash.update(chunk);
          if (headLen < HEAD_BYTES) {
            headChunks.push(chunk.subarray(0, HEAD_BYTES - headLen));
            headLen += Math.min(chunk.length, HEAD_BYTES - headLen);
          }
          cb(null, chunk);
        },
      });
      fileDone = pipeline(stream, tap, createWriteStream(tmpPath, { mode: 0o600 })).then(() => ({
        size,
        sha256: hash.digest(),
        head: Buffer.concat(headChunks),
        filename: info.filename ?? "",
        truncated,
      }));
    });

    const fail = (err: unknown) => {
      void rm(tmpPath, { force: true }).finally(() => reject(err));
    };

    bb.on("error", () => fail(new HttpError(400, "invalid_request", "Malformed multipart upload")));
    bb.on("filesLimit", () => {
      sawSecondFile = true;
    });
    bb.on("close", () => {
      if (!fileDone) return fail(new HttpError(400, "missing_file", "No file was uploaded (expected field \"file\")"));
      fileDone
        .then((f) => {
          if (f.truncated) return fail(tooLarge(opts.maxBytes));
          if (sawSecondFile) return fail(new HttpError(400, "invalid_request", "Upload one file at a time"));
          if (f.size === 0) return fail(new HttpError(400, "empty_file", "The file is empty"));
          resolve({ tmpPath, filename: f.filename, size: f.size, sha256: f.sha256, head: f.head, fields });
        })
        .catch(() => fail(new HttpError(400, "invalid_request", "Upload was interrupted")));
    });

    req.on("aborted", () => fail(new HttpError(400, "invalid_request", "Upload was interrupted")));
    req.pipe(bb);
  });
}
