import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import manifest from "./model.json" with { type: "json" };
import { normalize, type EmbeddingModel } from "./vector.js";
import { wordPiece } from "./wordpiece.js";

const dimensions = 256;
const vocabularySize = 250_000;
const modelVersion = "blink-v1:" + manifest.bundle;

export function loadBlink(file: URL | string): EmbeddingModel {
  const packed = readFileSync(file);
  if (createHash("sha256").update(packed).digest("hex") !== manifest.bundle) {
    throw new Error("RAG 向量模型校验失败");
  }
  const offset = 8 + Number(packed.readBigUInt64LE());
  const size = dimensions * vocabularySize;
  const weights = new Int8Array(packed.buffer, packed.byteOffset + offset, size);
  const tokenize = wordPiece(packed.toString("utf8", offset + size).split("\n"));
  return {
    version: modelVersion, dimensions,
    embed(text) {
      const tokens = tokenize(text);
      if (!tokens.length) return;
      const vector = new Float32Array(dimensions);
      // Mean pooling followed by L2 normalization cancels the token count
      // and shared scale. Pool eight rows per write. Even at the 8192-token
      // cap, every int8 partial sum is an exactly representable Float32.
      let t = 0;
      for (; t + 8 <= tokens.length; t += 8) {
        const a = tokens[t] * dimensions, b = tokens[t + 1] * dimensions;
        const c = tokens[t + 2] * dimensions, d = tokens[t + 3] * dimensions;
        const e = tokens[t + 4] * dimensions, f = tokens[t + 5] * dimensions;
        const g = tokens[t + 6] * dimensions, h = tokens[t + 7] * dimensions;
        for (let i = 0; i < dimensions; i++) {
          vector[i] += weights[a + i] + weights[b + i] + weights[c + i] + weights[d + i] +
            weights[e + i] + weights[f + i] + weights[g + i] + weights[h + i];
        }
      }
      for (; t < tokens.length; t++) {
        const start = tokens[t] * dimensions;
        for (let i = 0; i < dimensions; i++) vector[i] += weights[start + i];
      }
      return normalize(vector);
    }
  };
}

let loaded: EmbeddingModel | null | undefined;

/** Immutable weights only. Never cache queries, file contents or account data. */
export function localModel(): EmbeddingModel | undefined {
  if (loaded === undefined) {
    try {
      const embedded = (globalThis as { __ociraRagModel?: string }).__ociraRagModel;
      loaded = loadBlink(embedded ?? new URL("../../models/blink.bin", import.meta.url));
    } catch {
      loaded = null;
      console.warn("[rag] 本地向量模型缺失或损坏，使用关键词检索。请重新构建或运行 pnpm --filter @myagent/daemon rag:prepare 后重启。");
    }
  }
  return loaded ?? undefined;
}
