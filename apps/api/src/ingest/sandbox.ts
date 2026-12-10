import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { UnprocessableDocument, type ParseKind, type ParsedDocument } from "./types.js";

export interface SandboxOptions {
  maxPages: number;
  timeoutMs: number;
  maxHeapMb: number;
  /** Absolute path of a compiled parse-thread.js to use when running from TypeScript sources. */
  threadJs?: string;
  onProgress?: (done: number, total: number) => void;
}

/**
 * Locates the thread entry: dist/parse-thread.js when built. Under tsx/vitest
 * (TypeScript sources) the thread boots through a small JS shim that registers
 * tsx's loader first: `execArgv: ["--import", "tsx"]` does not apply the
 * loader to a worker's entry file on Node 22.
 */
function threadEntry(threadJs?: string): { entry: string | URL; eval: boolean } {
  const built = new URL("./parse-thread.js", import.meta.url);
  if (existsSync(fileURLToPath(built))) return { entry: built, eval: false };
  // Running from TypeScript sources but with a compiled thread available (the eval runner builds one).
  // Preferred: a tsx-loaded parse thread can stall after the ONNX embedder has run in the main thread
  // (AI_LOG, milestone j), and the compiled thread is what production runs anyway.
  if (threadJs && existsSync(threadJs)) return { entry: pathToFileURL(threadJs), eval: false };
  const source = new URL("../parse-thread.ts", import.meta.url).href;
  const tsxApi = import.meta.resolve("tsx/esm/api");
  const shim = `import(${JSON.stringify(tsxApi)}).then((m) => { m.register(); return import(${JSON.stringify(source)}); });`;
  return { entry: shim, eval: true };
}

/** A transient failure inside the sandbox (worth retrying). Carries only an error class name. */
export class SandboxError extends Error {
  constructor(name: string) {
    super(name);
    this.name = `Sandbox${name}`;
  }
}

/**
 * Parses an untrusted file in a separate thread with a heap cap and timeout.
 * Out-of-memory and timeouts become UnprocessableDocument (retrying would hit
 * the same limit); anything else is a transient SandboxError.
 */
export function parseInSandbox(kind: ParseKind, data: Buffer, opts: SandboxOptions): Promise<ParsedDocument> {
  const thread = threadEntry(opts.threadJs);
  // Copy into a standalone buffer we can transfer (zero-copy) to the thread.
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);

  return new Promise((resolve, reject) => {
    let settled = false;
    const worker = new Worker(thread.entry, {
      eval: thread.eval,
      // A compiled entry needs no TypeScript loader: don't inherit tsx's flags into the sandbox.
      ...(thread.eval ? {} : { execArgv: [] }),
      workerData: { kind, data: copy, maxPages: opts.maxPages },
      transferList: [copy.buffer],
      resourceLimits: { maxOldGenerationSizeMb: opts.maxHeapMb, maxYoungGenerationSizeMb: 64 },
      stdout: true,
      stderr: true, // swallow library console noise (could include document text)
    });
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker.terminate();
      fn();
    };
    const timer = setTimeout(
      () => done(() => reject(new UnprocessableDocument("This document took too long to process. Try splitting it into smaller files."))),
      opts.timeoutMs,
    );

    worker.on("message", (msg: { type: string; [k: string]: unknown }) => {
      if (msg.type === "progress") opts.onProgress?.(msg.done as number, msg.total as number);
      else if (msg.type === "result") done(() => resolve(msg.doc as ParsedDocument));
      else if (msg.type === "error") {
        done(() =>
          reject(
            msg.permanent
              ? new UnprocessableDocument(String(msg.message), msg.status as "failed" | "unsupported")
              : new SandboxError(String(msg.name)),
          ),
        );
      }
    });
    worker.on("error", (err: Error & { code?: string }) => {
      if (err.code === "ERR_WORKER_OUT_OF_MEMORY") {
        done(() => reject(new UnprocessableDocument("This document is too large or complex to process.")));
      } else {
        done(() => reject(new SandboxError(err.name || "Error")));
      }
    });
    worker.on("exit", (code) => done(() => reject(new SandboxError(`Exit${code}`))));
  });
}
