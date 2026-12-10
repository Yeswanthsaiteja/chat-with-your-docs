// Downloads the pinned embedding model, verifies it, and lays it out for offline use:
//   <dir>/Xenova/bge-small-en-v1.5/{config.json,tokenizer.json,tokenizer_config.json,onnx/model_quantized.onnx}
// The running app loads from that local path with remote downloads disabled.
// (transformers.js caches a pinned revision under <model>/<revision>/, but doesn't
// read that cache back when remote models are disabled, so we copy it out.)
import { createHash } from "node:crypto";
import { cpSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { env, pipeline } from "@huggingface/transformers";

const MODEL = "Xenova/bge-small-en-v1.5";
const REVISION = "ea104dacec62c0de699686887e3f920caeb4f3e3";
const SHA256 = {
  "onnx/model_quantized.onnx": "6c9c6101a956d62dfb5e7190c538226c0c5bb9cb27b651234b6df063ee7dbfe4",
  "tokenizer.json": "d241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66",
};
const FILES = ["config.json", "tokenizer.json", "tokenizer_config.json", "onnx/model_quantized.onnx"];

const dir = resolve(process.argv[2] ?? "./.models");
const cacheDir = join(dir, ".download");
env.cacheDir = cacheDir;
env.allowRemoteModels = true;
await pipeline("feature-extraction", MODEL, { dtype: "q8", revision: REVISION });

const from = join(cacheDir, MODEL, REVISION);
const to = join(dir, MODEL);
for (const f of FILES) cpSync(join(from, f), join(to, f));
rmSync(cacheDir, { recursive: true, force: true });

for (const [file, want] of Object.entries(SHA256)) {
  const got = createHash("sha256").update(readFileSync(join(to, file))).digest("hex");
  if (got !== want) {
    console.error(`checksum mismatch for ${file}: ${got}`);
    process.exit(1);
  }
}

// Prove it loads with downloads disabled, exactly as the app will.
env.allowRemoteModels = false;
env.localModelPath = dir;
const offline = await pipeline("feature-extraction", MODEL, { dtype: "q8" });
const out = await offline(["smoke test"], { pooling: "cls", normalize: true });
if (out.dims[1] !== 384) throw new Error(`unexpected dimension ${out.dims[1]}`);
console.log(`model ready in ${to}`);
