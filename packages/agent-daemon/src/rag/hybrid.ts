import { compileQuery, scoreText, type LexicalQuery } from "./lexical.js";
import { localModel } from "./model.js";
import { cosine, embedQuery, hybridScore, type EmbeddingModel } from "./vector.js";

export type RetrievalQuery = LexicalQuery & {
  similarity?(text: string): number | undefined;
};

/** Non-persistent sources share a single lazy query vector. File bodies and
 * catalog entries are embedded only after the source has granted access. */
export function compileRetrieval(input: string, model: () => EmbeddingModel | undefined = localModel): RetrievalQuery {
  const lexical = compileQuery(input);
  let encoder: EmbeddingModel | undefined;
  let query: Float32Array | null | undefined;
  return {
    ...lexical,
    similarity(text) {
      if (!text || query === null) return;
      if (query === undefined) {
        encoder = model();
        query = encoder ? embedQuery(encoder, input) ?? null : null;
      }
      if (!query || !encoder) return;
      const document = encoder.embed(text);
      return document && cosine(query, document);
    }
  };
}

export function scoreCandidate(text: string, query: RetrievalQuery) {
  return hybridScore(scoreText(text, query), query.similarity?.(text));
}
