import { scoreCandidate, type RetrievalQuery } from "./hybrid.js";

/** Rank bounded passages. Keep the best two in document order if both fit.
 * A title-only hit may fall back to the summary. Do not attach unrelated body lines. */
export function rankMarkdown(topic: string, title: string, text: string, query: RetrievalQuery) {
  const heading = Math.max(scoreCandidate(topic, query), scoreCandidate(title, query));
  const passages: { line: string; score: number; ordinal: number }[] = [];
  let ordinal = 0;
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    for (let start = 0; start < line.length; start += 200) {
      // Keep Unicode pairs intact at both boundaries of an overlapping window.
      const chunk = line.slice(start, start + 240).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/gu, "");
      const score = scoreCandidate(chunk, query);
      if (score) passages.push({ line: chunk, ordinal, score });
      if (++ordinal >= 160 || start + 240 >= line.length) break;
    }
    if (ordinal >= 160) break;
  }
  const best = passages.sort((a, b) => b.score - a.score || a.ordinal - b.ordinal).slice(0, 2);
  const score = 2 * heading + (best[0]?.score ?? 0);
  if (!score) return;
  const [first, second] = best;
  if (!second || first.line.length + second.line.length + 1 > 300 || first.line === second.line) {
    return { score, excerpt: first?.line ?? "" };
  }
  const excerpt = first.ordinal < second.ordinal ? first.line + " " + second.line : second.line + " " + first.line;
  return { score, excerpt };
}
