import {
  formatMemorySummaryInsight, isSingleSourceInsight, memorySummaryFactText, MEMORY_SUMMARY_CHECKS, type MemorySummaryInsight, type MemorySummarySource
} from "@myagent/protocol-sdk";
import { knownChecks, recipeKey } from "./memory-candidates.js";
import { isSafeSummarySource } from "./memory-capture-policy.js";
import { extractProjectFacts, type ProjectFact } from "./memory-summary-extract.js";

export type SummaryExtract = { content: string; sources: MemorySummarySource[]; insight?: MemorySummaryInsight };
export type SummaryTurn = { source: MemorySummarySource; content: string; checks?: string | null };
type Claim = { refs: Map<string, MemorySummarySource>; fact: ProjectFact };

function eligibleClaim({ fact, refs }: Claim) {
  return refs.size >= 2 || (refs.size === 1 && isSingleSourceInsight(fact.insight));
}

function evidence(refs: Map<string, MemorySummarySource>): MemorySummarySource[] {
  return [...refs.values()].sort((a, b) => b.completedAt - a.completedAt).slice(0, 4);
}

/** Evidence may only corroborate the exact same claim. Two turns of a single
 * task cannot vote twice; unrelated checks are not proof of any causal claim. */
export function summarizeProjectEvidence(turns: Iterable<SummaryTurn>, alreadyReviewed?: (fact: MemorySummaryInsight) => boolean): SummaryExtract[] {
  const topics = new Map<string, Map<string, Claim>>();
  const recipes = new Map<string, { refs: Map<string, MemorySummarySource>; disputed: boolean }>();
  for (const { source, content, checks } of turns) {
    const id = source.kind + ":" + source.id;
    for (const fact of extractProjectFacts(content)) {
      // Keep raw disagreements fail-closed. A previously reviewed exact claim
      // is now compared in the review UI, rather than vetoing its successor
      // forever simply because both source conversations are still eligible.
      if (fact.insight && alreadyReviewed?.(fact.insight)) continue;
      let claims = topics.get(fact.topic);
      if (!claims) topics.set(fact.topic, claims = new Map());
      const key = fact.insight ? memorySummaryFactText(fact.insight) : fact.content;
      let claim = claims.get(key);
      // Never invent a symptom or imply that a weaker utterance confirmed
      // the decision. Keep just the directly matching witnesses of the more
      // specific wording when two forms of the same fact compete.
      if (claim && claim.fact.content !== fact.content) {
        if (fact.insight?.kind === "decision" ? !fact.insight.confirmed
          : fact.insight?.kind !== "incident" || fact.insight.symptom !== "ContextBudgetError") continue;
        claim = undefined;
      }
      const current = claim ?? { refs: new Map<string, MemorySummarySource>(), fact };
      const previous = current.refs.get(id);
      if (!previous || source.completedAt > previous.completedAt) current.refs.set(id, source);
      claims.set(key, current);
    }
    // Only use an executor receipt already joined to this exact owner turn.
    // Its command *hash* supplies evidence; neither the prompt nor a runner name
    // can claim a check passed. Apply the privacy gate even for hash-only facts.
    if (source.kind !== "task" || !checks || !isSafeSummarySource(content)) continue;
    let ledger: unknown;
    try { ledger = JSON.parse(checks); } catch { continue; }
    for (const { recipe, passed } of knownChecks(ledger)) {
      const item = recipes.get(recipe) ?? { refs: new Map(), disputed: false };
      if (passed) item.refs.set(id, source);
      else item.disputed = true;
      recipes.set(recipe, item);
    }
  }

  const result: SummaryExtract[] = [];
  for (const group of topics.values()) {
    const claims = [...group.values()];
    if (group.has("")) continue; // ambiguity or negation
    const selections = claims.filter(({ fact }) => fact.insight?.kind !== "ruled-out");
    const exclusions = claims.filter(({ fact }) => fact.insight?.kind === "ruled-out");
    const selected = new Set(selections.map(({ fact }) => fact.value));
    if (selected.size > 1 || exclusions.some(({ fact }) => selected.has(fact.value))) continue;
    const decisions = selections.filter(({ fact }) => fact.insight);
    if (decisions.length > 1) continue; // competing explanations, even if one looks more frequent
    for (const claim of claims) {
      if (!eligibleClaim(claim)) continue;
      const { fact, refs } = claim;
      if (!fact.insight && decisions.some(eligibleClaim)) continue;
      if (fact.insight?.kind === "ruled-out" && exclusions.some(c => c.fact !== fact && c.fact.value === fact.value)) continue;
      result.push({ content: fact.content, sources: evidence(refs), ...(fact.insight && { insight: fact.insight }) });
    }
  }
  const covered = new Set([...recipes].filter(([, r]) => r.disputed).map(([name]) => recipeKey(name)));
  for (const [check, { refs }] of recipes) {
    if (covered.has(recipeKey(check)) || refs.size < 2) continue;
    covered.add(recipeKey(check));
    const insight: MemorySummaryInsight = { kind: "verification", check, purpose: MEMORY_SUMMARY_CHECKS[check] };
    result.push({ content: formatMemorySummaryInsight(insight), sources: evidence(refs), insight });
  }
  return result;
}
