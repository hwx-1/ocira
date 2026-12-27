import { endianness } from "node:os";

const nativeLE = endianness() === "LE";

/** One model version names the entire vector space, including preprocessing. */
export interface EmbeddingModel {
  readonly version: string;
  readonly dimensions: number;
  embed(text: string): Float32Array | undefined;
}

export function normalize(vector: Float32Array): Float32Array | undefined {
  let squared = 0;
  for (const value of vector) squared += value * value;
  if (!Number.isFinite(squared) || !squared) return;
  const scale = 1 / Math.sqrt(squared);
  for (let i = 0; i < vector.length; i++) vector[i] *= scale;
  return vector;
}

/** Inputs are unit vectors. Reject invalid stored values instead of ranking NaN. */
export function cosine(query: Float32Array, document: Float32Array) {
  if (!query.length || query.length !== document.length) return;
  let dot = 0;
  let norm = 0;
  for (let i = 0; i < query.length; i++) {
    dot += query[i] * document[i];
    norm += document[i] * document[i];
  }
  if (!Number.isFinite(dot) || Math.abs(norm - 1) > 1e-4) return;
  return Math.max(-1, Math.min(1, dot));
}

export function encodeVector(vector: Float32Array) {
  if (nativeLE) return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
  const bytes = Buffer.allocUnsafe(vector.length * 4);
  for (let i = 0; i < vector.length; i++) bytes.writeFloatLE(vector[i], i * 4);
  return bytes;
}

export function decodeVector(bytes: Uint8Array, dimensions: number) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== dimensions * 4) return;
  if (nativeLE && bytes.byteOffset % 4 === 0) {
    return new Float32Array(bytes.buffer, bytes.byteOffset, dimensions);
  }
  // SQLite drivers may return unaligned slices. The on-disk format is fixed LE.
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const vector = new Float32Array(dimensions);
  for (let i = 0; i < dimensions; i++) vector[i] = view.getFloat32(i * 4, true);
  return vector;
}

// Calibrated for normalized Blink embeddings. Keep weak neighbors out of
// automatic recall, even if they are the only documents in a scope.
export const MIN_SIMILARITY = 0.42;

/** Exact matches and diagnostic codes retain priority over a semantic hit. */
export function hybridScore(lexical: number, similarity?: number) {
  if (similarity === undefined || !Number.isFinite(similarity) || similarity < MIN_SIMILARITY || similarity > 1) return lexical;
  return lexical + 4 + 20 * (similarity - MIN_SIMILARITY);
}

export function embedQuery(model: EmbeddingModel, query: string) {
  const text = query.trim();
  if (!/[\p{L}\p{N}]/u.test(text)) return;
  return model.embed(text.length > 3000 ? text.slice(0, 1800) + "\n" + text.slice(-1200) : text);
}
