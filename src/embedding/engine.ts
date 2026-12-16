import { pipeline } from "@huggingface/transformers";
import type { MemoryConfig } from "../shared/config.ts";
import type { EmbeddingEngine, EmbeddingResult } from "./types.ts";

export function createEmbeddingEngine(config: MemoryConfig): EmbeddingEngine {
  // biome-ignore lint/suspicious/noExplicitAny: transformers pipeline type is complex and internal
  let pipe: any = null;
  let ready = false;

  const initialize = async (): Promise<void> => {
    if (ready) return;
    // "auto" is what the library does when no dtype is given — the model's own configured dtype,
    // else the device default (fp32 on CPU) — minus the "dtype not specified" warning that every
    // CLI call printed to stderr. Same vectors (checked). A fixed "fp32" would override a model
    // that ships its own dtype setting.
    pipe = await pipeline("feature-extraction", config.embeddingModel, {
      dtype: "auto",
    });
    ready = true;
  };

  const embed = async (text: string): Promise<EmbeddingResult> => {
    if (!ready) {
      await initialize();
    }
    const output = await pipe(text, { pooling: "mean", normalize: true });
    const vector = new Float32Array(output.data);
    return {
      text,
      vector,
      dimensions: config.embeddingDimensions,
    };
  };

  /**
   * One model call per chunk instead of one per text. Mean pooling uses the attention mask, so
   * padding a short text to the longest one in its chunk does not change its vector — but the
   * padding is still computed. Texts are therefore chunked in order of length (a chunk holds
   * texts of similar length) and the results are put back in input order. Unsorted, a store
   * mixing short notes and long entries got no faster from batching at all (#15).
   */
  const BATCH_CHUNK = 16;
  const embedBatch = async (texts: string[]): Promise<EmbeddingResult[]> => {
    if (texts.length === 0) return [];
    if (!ready) {
      await initialize();
    }
    const order = texts
      .map((text, index) => ({ index, length: text.length }))
      .sort((a, b) => a.length - b.length)
      .map((item) => item.index);
    const results: EmbeddingResult[] = new Array(texts.length);
    for (let start = 0; start < order.length; start += BATCH_CHUNK) {
      const indices = order.slice(start, start + BATCH_CHUNK);
      const chunk = indices.map((i) => texts[i] as string);
      const output = await pipe(chunk, { pooling: "mean", normalize: true });
      const data = output.data as Float32Array;
      const dim = data.length / chunk.length;
      indices.forEach((original, n) => {
        results[original] = {
          text: texts[original] as string,
          vector: new Float32Array(data.slice(n * dim, (n + 1) * dim)),
          dimensions: config.embeddingDimensions,
        };
      });
    }
    return results;
  };

  const isReady = (): boolean => {
    return ready;
  };

  const dimensions = (): number => {
    return config.embeddingDimensions;
  };

  return {
    initialize,
    embed,
    embedBatch,
    isReady,
    dimensions,
  };
}
