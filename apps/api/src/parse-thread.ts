import { parentPort, workerData } from "node:worker_threads";
import { parseByKind } from "./ingest/parse.js";
import { UnprocessableDocument, type ParseKind } from "./ingest/types.js";

/**
 * Entry point of the parser sandbox thread. Untrusted files are parsed here,
 * under a heap limit and a wall-clock timeout enforced by the parent, so a
 * hostile or pathological file can only kill this thread.
 */
const { kind, data, maxPages } = workerData as { kind: ParseKind; data: Uint8Array; maxPages: number };

parseByKind(kind, Buffer.from(data.buffer, data.byteOffset, data.byteLength), {
  maxPages,
  onProgress: (done, total) => parentPort!.postMessage({ type: "progress", done, total }),
})
  .then((doc) => parentPort!.postMessage({ type: "result", doc }))
  .catch((err: unknown) => {
    if (err instanceof UnprocessableDocument) {
      parentPort!.postMessage({ type: "error", permanent: true, status: err.status, message: err.message });
    } else {
      // Only the error class crosses back: parser messages may quote document text.
      parentPort!.postMessage({ type: "error", permanent: false, name: (err as Error)?.name ?? "Error" });
    }
  });
