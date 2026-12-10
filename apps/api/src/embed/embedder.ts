import { AutoTokenizer, env, pipeline, type FeatureExtractionPipeline, type PreTrainedTokenizer } from "@huggingface/transformers";

/** Swappable embedding backend. Dimension must match chunks.embedding (vector(384)). */
export interface Embedder {
  readonly dim: number;
  readonly modelId: string;
  /** Loads model + tokenizer; call once before countTokens. */
  ready(): Promise<void>;
  /** Exact token count in the model's own tokenizer (including [CLS]/[SEP]). Requires ready(). */
  countTokens(text: string): number;
  embedDocuments(texts: string[], onBatch?: (done: number, total: number) => void): Promise<number[][]>;
  embedQuery(text: string): Promise<number[]>;
}

export const BGE_SMALL = "Xenova/bge-small-en-v1.5";
/** Pinned Hugging Face commit (used only if a download is allowed); scripts/fetch-model.mjs pins and hash-checks the baked copy. */
export const BGE_SMALL_REVISION = "ea104dacec62c0de699686887e3f920caeb4f3e3";
/** bge's retrieval instruction: applied to queries only, never to passages. */
const QUERY_INSTRUCTION = "Represent this sentence for searching relevant passages: ";
const BATCH = 32;

export interface LocalEmbedderOptions {
  modelDir: string;
  allowRemote: boolean;
  modelId?: string;
}

/** bge-small-en-v1.5 (q8 ONNX) running in-process via transformers.js. CLS pooling + L2 norm, as the model card specifies. */
export class LocalEmbedder implements Embedder {
  readonly dim = 384;
  readonly modelId: string;
  private extractor: FeatureExtractionPipeline | null = null;
  private tokenizer: PreTrainedTokenizer | null = null;
  private loading: Promise<void> | null = null;

  constructor(private readonly opts: LocalEmbedderOptions) {
    this.modelId = opts.modelId ?? BGE_SMALL;
  }

  ready(): Promise<void> {
    this.loading ??= (async () => {
      // Prepared by scripts/fetch-model.mjs as <modelDir>/<modelId>/... (baked into the image).
      env.localModelPath = this.opts.modelDir;
      env.allowLocalModels = true;
      env.allowRemoteModels = this.opts.allowRemote;
      env.cacheDir = `${this.opts.modelDir}/.cache`;
      const revision = this.modelId === BGE_SMALL ? BGE_SMALL_REVISION : "main";
      this.tokenizer = await AutoTokenizer.from_pretrained(this.modelId, { revision });
      this.extractor = (await pipeline("feature-extraction", this.modelId, { dtype: "q8", revision })) as FeatureExtractionPipeline;
    })().catch((err) => {
      this.loading = null;
      throw err;
    });
    return this.loading;
  }

  countTokens(text: string): number {
    if (!this.tokenizer) throw new Error("Embedder not ready");
    return this.tokenizer.encode(text).length;
  }

  async embedDocuments(texts: string[], onBatch?: (done: number, total: number) => void): Promise<number[][]> {
    await this.ready();
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += BATCH) {
      out.push(...(await this.run(texts.slice(i, i + BATCH))));
      onBatch?.(Math.min(i + BATCH, texts.length), texts.length);
    }
    return out;
  }

  async embedQuery(text: string): Promise<number[]> {
    await this.ready();
    return (await this.run([QUERY_INSTRUCTION + text]))[0]!;
  }

  private async run(texts: string[]): Promise<number[][]> {
    // The pipeline truncates to the model's 512-token limit; the chunker keeps embed_text well below it.
    const t = await this.extractor!(texts, { pooling: "cls", normalize: true });
    return t.tolist() as number[][];
  }
}

/** pgvector literal. Only finite numbers are produced, so this can't carry anything but a vector. */
export function toVectorLiteral(v: number[]): string {
  if (!v.every(Number.isFinite)) throw new Error("Non-finite embedding value");
  return `[${v.map((x) => x.toFixed(7)).join(",")}]`;
}

let shared: LocalEmbedder | null = null;
/** One model instance per process (~35 MB, ~1-7 s to load). */
export function sharedEmbedder(opts: LocalEmbedderOptions): LocalEmbedder {
  shared ??= new LocalEmbedder(opts);
  return shared;
}
