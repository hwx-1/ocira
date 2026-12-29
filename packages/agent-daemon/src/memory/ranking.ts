import path from "node:path";
import { discriminativeQuery, hasHanModifier, installation, memoryQuery, packageManager, preferenceOverride, singleHanAnchor } from "./intent.js";
import { hybridScore } from "../rag/vector.js";
import { compileQuery, scoreText, normalizeText } from "../rag/lexical.js";
import {
  MEMORY_SEARCH_BUCKET,
  isGlobalReplyPreference,
  searchableMemory
} from "./search.js";
import {
  type Scope,
  type MemoryContextCandidate,
  type MemoryContextOptions,
  SCOPES,
  type RankedMemory,
  CONFLICT_NOTICE
} from "./types.js";
import { recordLine } from "./format.js";

// The concatenated legacy prompt has no downstream per-record admission
// step and needs independent serialized-character limits. Typed routes use
// fitMemoryBlocks instead, after the actual model window is known.
const SCOPE_BUDGET: Readonly<Record<Scope, number>> = { global: 780, project: 860, bot: 820 };
// Per scope: three lexical, three semantic, three recent fallback buckets and a
// small explicit preference bucket. Explicit project rules are handled separately.
const MAX_SCOPE_CANDIDATES = 9 * MEMORY_SEARCH_BUCKET + 8;
const MAX_SCOPE_RECORDS = 8;
// Matches on the review template alone (e.g. "这个项目" or "当前版本")
// don't establish that a disputed fact is relevant to the current turn.
const REVIEW_BOILERPLATE = compileQuery(
  "本项目 项目规则 项目决策 项目经验 历史故障 用户明确选择 用户多次说明选择 用户多次说明曾放弃 " +
  "理由是 的根因是 当时的处理方式是 当时的原因是 仅供排查 当前版本需重新验证 不代表当前仍然不可用"
).words;

export function authorizedScope(row: MemoryContextCandidate, options: MemoryContextOptions): boolean {
  if ((row.state && row.state !== "active") || (row.validUntil !== undefined && row.validUntil <= Date.now())) return false;
  if (options.projectOnly && row.scope !== "project") return false;
  switch (row.scope) {
    case "global": return row.projectPath === null && row.botId === null;
    case "project": return Boolean(options.projectPath) && row.projectPath === options.projectPath && row.botId === null;
    case "bot": return Boolean(options.botId) && row.botId === options.botId && row.projectPath === null;
    default: return false;
  }
}

export function rankMemoryContext(rows: readonly MemoryContextCandidate[], options: MemoryContextOptions = {}) {
  const scoped = { ...options, projectPath: options.projectPath ? path.resolve(options.projectPath) : undefined };
  const query = discriminativeQuery(memoryQuery(options.query));
  const overridden = preferenceOverride(options.query);
  const installing = installation.test(query.text);
  const multipleTopics = /(?:、|以及|和|还有|[,，;；\n]|\band\b)/iu.test(query.text);
  const directed = query.words.size > 0 || query.signals.size > 0;
  let relatedConflict = false;
  const conflictQuery = { ...query, words: new Set([...query.words].filter(word => !REVIEW_BOILERPLATE.has(word))) };
  type Ranked = { row: MemoryContextCandidate; relevance: number; preference: boolean; direct: boolean };
  const byScope: Record<Scope, Ranked[]> = { global: [], project: [], bot: [] };
  for (const row of rows) {
    // Defense in depth: storage querying by scope is required, but a caller
    // without a project or Bot can never receive one even if storage misbehaves.
    if (row.provenance?.supersededAt !== undefined || !authorizedScope(row, scoped) || byScope[row.scope].length >= MAX_SCOPE_CANDIDATES) continue;
    if (row.source !== "manual" && row.source !== "automatic") continue;
    const content = row.content.trim();
    if (!searchableMemory(content)) continue;
    const rawSimilarity = row.semanticSuppressed ? undefined : row.similarity;
    if (row.provenance?.conflict?.state === "unresolved") {
      // DB compares *all* active approvals, including peers outside the hit
      // bucket. Neither freshness nor an ordinary pin resolves a disagreement.
      if (row.scope === "project" && hybridScore(scoreText(content, conflictQuery), rawSimilarity)) relatedConflict = true;
      continue;
    }
    const preference = row.scope === "global" && isGlobalReplyPreference(content);
    if (preference && overridden(content)) continue;
    const lexical = scoreText(content, query);
    const dependency = row.scope === "project" && installing && packageManager.test(content);
    // A lone bigram in a longer question (e.g. "窗口") is too weak on
    // its own. Keep short exact queries, diagnostic signals and semantic hits.
    const anchor = (lexical === 2 || lexical === 4) && query.words.size > 2
      ? singleHanAnchor(query.text, query.words, content) : undefined;
    const weak = lexical <= 2 && query.words.size > 2 || lexical === 4 && query.words.size >= 5 && !!anchor;
    const score = dependency ? Math.max(lexical, 18) : weak ? 0 : lexical;
    const similarity = Math.max(rawSimilarity ?? 0, row.topicSimilarity ?? 0);
    const relevance = hybridScore(score, similarity) || row.topicSimilarity
      || (weak && !row.commonTermsOnly && anchor && hasHanModifier(query, content, anchor) ? 0.15 : 0);
    byScope[row.scope].push({ row: { ...row, content }, relevance, preference, direct: multipleTopics && lexical >= 6 });
  }

  const selected: RankedMemory = { global: [], project: [], bot: [] };
  for (const scope of SCOPES) {
    const priority = ({ row, relevance, preference }: Ranked) =>
      row.pinned ? 0 : row.source === "manual" && (preference || relevance) ? 1 : preference ? 2
        : relevance ? 3 : 4;
    byScope[scope].sort((a, b) => priority(a) - priority(b)
      || Number(b.preference) - Number(a.preference)
      || b.relevance - a.relevance
      || (b.row.importance ?? 0.5) - (a.row.importance ?? 0.5)
      || b.row.updatedAt - a.row.updatedAt
      || a.row.id.localeCompare(b.row.id));
    const strongest = byScope[scope].reduce((best, item) => Math.max(best, item.relevance), 0);
    const seen = new Set<string>();
    let marginal = false;
    let fallback = 0;
    let automatic = 0;
    let outputLength = 2; // JSON array brackets
    let count = 0;
    // Reserve one fixed string after pins but before optional history. Never
    // serialize a competing value, its topic or a source reference as a warning.
    const reserveNotice = () => {
      if (scope !== "project" || !relatedConflict || selected.projectConflict || count >= MAX_SCOPE_RECORDS) return;
      const size = CONFLICT_NOTICE.length + (count ? 1 : 0);
      if (!options.routeBudget && outputLength + size > SCOPE_BUDGET.project) return;
      selected.projectConflict = true;
      outputLength += size;
      count++;
    };
    for (const { row, relevance, preference, direct } of byScope[scope]) {
      if (!row.pinned) reserveNotice();
      if (count >= MAX_SCOPE_RECORDS) break;
      // Recency is not evidence for a directed question. Unrelated manual
      // facts (e.g. another record's number) can be mistaken for the answer.
      // A match for the first part of a compound question should not
      // suppress a clear lexical answer to an independent second topic.
      if (!row.pinned && !preference && !direct && (query.words.size > 2 || relevance < 1)
        && relevance < strongest * 0.55) continue;
      // A weak semantic match is a fallback only. Never fill the context
      // with every marginal neighbour when the strongest signal is weak.
      if (!row.pinned && !preference && relevance > 0 && relevance < 1 && marginal) continue;
      if (!row.pinned && row.source === "automatic" && ((!relevance && !preference) || automatic >= 3)) continue;
      if (!row.pinned && row.source === "manual" && !relevance && !preference &&
          (directed || row.provenance?.sources?.length || row.provenance?.historicalCheck || fallback >= 2)) continue;
      const normalized = normalizeText(row.content);
      if (seen.has(normalized)) continue;
      const size = recordLine(row).length + (count ? 1 : 0);
      if (!options.routeBudget && outputLength + size > SCOPE_BUDGET[scope]) continue;
      outputLength += size;
      count++;
      selected[scope].push(row);
      seen.add(normalized);
      if (relevance > 0 && relevance < 1) marginal = true;
      if (!row.pinned && row.source === "automatic") automatic++;
      if (!row.pinned && row.source === "manual" && !relevance && !preference) fallback++;
    }
    reserveNotice(); // Also handle a project with only conflicts or pins.
  }
  return selected;
}
