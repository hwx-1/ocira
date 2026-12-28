import { searchTerms } from "../../rag/lexical.js";
import { discriminativeQuery, memoryQuery, singleHanAnchor } from "../intent.js";
import { cosine, MIN_SIMILARITY, type EmbeddingModel } from "../../rag/vector.js";

// A short English noun phrase can be a good match for a Chinese subject
// hidden inside a much longer sentence. Require two independent word pairs in
// distinct spans. Neither a lone cognate nor a high phrase score is enough.
const nounPhrase = /^[a-z]{3,24}(?:[ -][a-z]{3,24}){1,3}$/iu;
const interrogative = /\b(?:how|when|why|where|who|what|can|could|should|would|is|do|does)\b/iu;

export function shortTranslationQuery(input: string) {
  return nounPhrase.test(input) && !interrogative.test(input)
    && !/\b(?:the|for|any|your|you|please|explain|describe|tell|give|show|write)\b/iu.test(input);
}

function supportedTranslation(model: EmbeddingModel, words: Float32Array[], text: string) {
  if (words.length < 2) return false;
  const start = text.slice(0, 16);
  const pairs: Array<{ word: number; offset: number; score: number }> = [];
  for (let offset = 0; offset + 2 <= start.length; offset++) {
    const pair = start.slice(offset, offset + 2);
    if (!/^\p{Script=Han}{2}$/u.test(pair)) continue;
    const vector = model.embed(pair);
    if (!vector) continue;
    words.forEach((w, word) => {
      const score = cosine(w, vector) ?? 0;
      if (score >= .22) pairs.push({ word, offset, score });
    });
  }
  return pairs.some(a => pairs.some(b => a.word !== b.word && Math.abs(a.offset - b.offset) >= 2 && a.score + b.score >= .60));
}

// For a paraphrase with no shared term, compare two short, independent
// spans. A compound split into overlapping bigrams cannot vote twice.
// Keep the weaker result below the normal phrase and document channels.
function pairedTopics(model: EmbeddingModel, question: string, fact: string) {
  const spans = (value: string) => Array.from(value.slice(0, 28).matchAll(/(?=(\p{Script=Han}{2}))/gu),
    match => ({ pos: match.index, term: match[1], vec: model.embed(match[1]) }));
  const left = spans(question);
  const right = spans(fact);
  const pairs: Array<{ a: number; b: number; score: number }> = [];
  for (const a of left) for (const b of right) {
    if (!a.vec || !b.vec || a.term === b.term) continue;
    const score = cosine(a.vec, b.vec) ?? 0;
    if (score >= .32) pairs.push({ a: a.pos, b: b.pos, score });
  }
  const best = pairs.sort((x, y) => y.score - x.score)[0];
  return best && best.score >= MIN_SIMILARITY && pairs.some(p => Math.abs(best.a - p.a) >= 2
    && Math.abs(best.b - p.b) >= 2 && p.score + best.score >= 2 * MIN_SIMILARITY);
}

// A second pair of related words provides a useful signal for a long
// question with a single ambiguous shared word. Never let that word score
// again. Bound both sides even for a 4,000-unit document.
function alignedDetail(model: EmbeddingModel, a: string, b: string) {
  const pairs = (text: string) => [...new Set(Array.from(text.slice(0, 32).matchAll(/(?=(\p{Script=Han}{2}))/gu),
    match => match[1]))].slice(0, 16).flatMap(term => {
    const value = model.embed(term);
    return value ? [value] : [];
  });
  const left = pairs(a);
  return left.length > 0 && pairs(b).some(v => left.some(w => (cosine(w, v) ?? 0) >= MIN_SIMILARITY));
}

/**
 * Blink pools the entire fact. A short question can match a subject closely
 * but get diluted by a long explanation. Score a bounded set of leading
 * Chinese phrases in addition to the document, after the SQL scope filter.
 * These scores and fragments exist for this query only.
 */
export function topicMatcher(encoder: EmbeddingModel, query: Float32Array, input: string) {
  if (!encoder.version.startsWith("blink-v1:") || input.length > 120) return;
  // Candidate phrases repeat across hits. Never retain them beyond this
  // request or compute word alignments for a strong whole-document hit.
  const cache = new Map<string, Float32Array | undefined>([[input, query]]);
  const model: EmbeddingModel = {
    version: encoder.version, dimensions: encoder.dimensions,
    embed(text) {
      if (cache.has(text)) return cache.get(text);
      const result = encoder.embed(text);
      if (cache.size < 256) cache.set(text, result);
      return result;
    }
  };
  const question = input.replace(/帐(?:号|户)|账号|帐號|账户/gu, "用户")
    .replace(/登陆/gu, "登录")
    .replace(/(?:请问|帮我|之前|现在|历史|怎么|一般|如何|问题|原因|是什么|为什么|什么|方式|哪里|一下|[了呀吗吧？。])/gu, " ").trim();
  const compact = question.length >= 2 && question !== input ? model.embed(question) : undefined;
  const terms = searchTerms(input).words;
  const chinese = /\p{Script=Han}/u.test(input);
  const relevant = chinese && discriminativeQuery(memoryQuery(input)).words;
  const single = relevant && relevant.size === 1;
  const foreignQuestion = !chinese && interrogative.test(input);
  const translate = shortTranslationQuery(input);
  let words: Float32Array[] | undefined;
  function wordVectors() {
    return words ??= [...new Set(input.toLowerCase().split(/[ -]/u))].flatMap(word => {
      const vector = model.embed(word);
      return vector ? [vector] : [];
    });
  }
  return (text: string, similarity: number, full: Float32Array) => {
    if (similarity >= .60 || !/^\p{Script=Han}/u.test(text)) return;
    const lead = text.slice(0, 32).split(/[：。，:!！；?？]|曾|支持|采用|选用|需要|优先|保留|使用|必须|要求|仅在|保存|按照|提前|统一|负责|暂时|通过|默认|取决于|在|由|按|是|为|将|的/u, 1)[0].trim();
    const phrases = new Set([lead, text.slice(0, 4), text.slice(0, 6)]);
    let best = compact ? Math.max(similarity, cosine(compact, full) ?? 0) : similarity;
    const subjects: Float32Array[] = [];
    for (const phrase of phrases) {
      if (phrase === text || !/^\p{Script=Han}{2,16}$/u.test(phrase)) continue;
      const part = model.embed(phrase);
      if (!part) continue;
      subjects.push(part);
      best = Math.max(best, cosine(query, part) ?? 0, compact ? cosine(compact, part) ?? 0 : 0);
    }
    // An isolated ambiguous term ("桌面", "时间"...) often dominates
    // both channels. For marginal hits require independent evidence from
    // the rest of the question. Never change the raw cosine.
    const combined = (best + similarity) / 2;
    if (combined < .36 && translate && (best >= .32 || similarity >= .18)
      && supportedTranslation(model, wordVectors(), text)) return combined;
    // Use token count rather than UTF-16 length for mixed scripts.
    const shared = [...terms].filter(term => text.includes(term));
    if (combined < (terms.size >= 7 ? .34 : .30)) {
      if (chinese && !shared.length && similarity >= .28 && pairedTopics(model, question, text)) return similarity / 2;
      return;
    }
    // A shared noun may be explicitly excluded or explain most of the
    // similarity by itself. Compare the residual topics before accepting a
    // strong raw score. Null vetoes the semantic channel for this candidate.
    const noun = relevant && relevant.size > 2 && singleHanAnchor(input, relevant, text);
    if (noun) {
      if (input.includes(noun + "以外") || input.includes(noun + "之外")) return null;
      const remainder = question.replaceAll(noun, " ").replace(/(?:的|哪些|一下|怎么|方法|请问|什么时候|怎样|处理|找谁)/gu, " ").trim();
      const detail = text.slice(0, 128).replaceAll(noun, " ");
      const unique = [...remainder].filter(c => /\p{Script=Han}/u.test(c));
      const qualifier = input.includes(noun + "的") || input.includes(noun + "中");
      // A prefix can change the meaning of a shared head noun. Check it
      // against the rest of the stored fact, not against that noun again.
      const prefix = question.slice(0, Math.max(0, question.indexOf(noun)));
      const qualifiedHead = similarity < MIN_SIMILARITY && text.startsWith(noun) && /\p{Script=Han}{2}$/u.test(prefix);
      const dominated = qualifiedHead || similarity >= MIN_SIMILARITY && unique.length >= 6
        || (qualifier || noun.length > 2) && unique.length >= 4;
      if (dominated && !unique.some(c => detail.includes(c)) && similarity < .50) {
        const q = model.embed(remainder), d = model.embed(detail);
        const residual = q && d ? cosine(q, d) ?? 0 : 0;
        if (residual < .25 && !alignedDetail(model, remainder, detail)) return null;
      }
    }
    const commonSubject = shared.length === 1 && input.startsWith(shared[0]) && text.startsWith(shared[0]);
    // A single Chinese character inside two unrelated compounds, or a
    // weak cross-script neighbour, is not enough to infer a translation.
    if (!shared.length && single && similarity < MIN_SIMILARITY) {
      const overlap = new Set([...question].filter(c => /\p{Script=Han}/u.test(c) && text.includes(c)));
      if (overlap.size === 1) return;
    }
    if (foreignQuestion && !shared.length && combined < MIN_SIMILARITY) return;
    if (shared.length === 1 && terms.size > 2 && !commonSubject && similarity < MIN_SIMILARITY) {
      const rest = model.embed(input.replaceAll(shared[0], " "));
      if (!rest) return;
      const support = cosine(rest, full) ?? 0;
      // Check the remaining context independently. Even a very strong
      // match on the shared phrase alone can represent a different sense.
      if (terms.size > 5 && similarity >= .30 && support < .20) {
        // A short subject may sit inside the sentence. Test the surrounding
        // clause separately after masking the shared word on both sides.
        const at = text.indexOf(shared[0]);
        const end = at + shared[0].length;
        const neighbors = [text.slice(Math.max(0, at - 4), at), text.slice(end, end + 4)];
        const locallySupported = neighbors.some(fragment => {
          const v = fragment.length >= 2 && model.embed(fragment);
          return v && (cosine(rest, v) ?? 0) >= .20;
        });
        if (locallySupported || support >= .10 && alignedDetail(model,
          question.replaceAll(shared[0], " "), text.replaceAll(shared[0], " "))) return combined;
      }
      if (support < .10) return;
      if (terms.size > 5 && support < .20) {
        const anchored = text.startsWith(shared[0]) && similarity >= .34 && best >= .50;
        if (!anchored || !subjects.some(part => (cosine(rest, part) ?? 0) >= .20)) return;
      }
    }
    if (combined >= MIN_SIMILARITY || similarity >= .23 && input.length <= 32) return combined;
  };
}
