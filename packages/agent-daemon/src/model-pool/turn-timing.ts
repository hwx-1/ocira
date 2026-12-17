import { AsyncLocalStorage } from "node:async_hooks";
import type { SourceCounts } from "./context-sources.js";
import type { ContextBudgetBreakdown } from "./context-compaction.js";

/**
 * A single volatile scope per answer, not per account/model. Never retain messages, IDs,
 * model names, paths, raw stream frames or provider errors. All durations are monotonic,
 * relative to THIS process. An SDK step is a call; reconnects are attempts within it.
 */
const scope = new AsyncLocalStorage<TurnTiming>();
export function timing() { return scope.getStore(); }

export class TurnTiming {
  private readonly start: number;
  private readonly metrics: Partial<Record<"queueMs" | "preparedMs" | "firstAttemptMs" | "firstSignalMs" |
    "contextWindow" | "contextEstimatedTokens" | "contextOmittedDetails" | "contextOmittedMessages" |
    "contextInputLimit" | "contextSystemTokens" | "contextToolsTokens" | "contextMessageTokens" | "contextProjectedAssistantMessages" |
    "firstTextMs" | "relayPrepareMs" | "relayFirstMs" | "relayAttempts", number>> = {};
  private loadedSources?: SourceCounts;
  sources(counts?: SourceCounts) { this.loadedSources = counts; }
  private readonly counts = { calls: 0, attempts: 0, retries: 0, retryWaitMs: 0, fallbacks: 0,
    contextCompactions: 0, contextRejections: 0, summaries: 0, plans: 0, planMs: 0, compactionMs: 0 };
  private compactSince?: number;
  private activeCompactions = 0;

  constructor(private readonly now = () => performance.now()) { this.start = now(); }
  run<T>(work: () => T): T { return scope.run(this, work); }
  private elapsed() { return Math.max(0, Math.round(this.now() - this.start)); }
  mark(stage: "queueMs" | "preparedMs" | "firstAttemptMs" | "firstSignalMs" | "firstTextMs") {
    this.metrics[stage] ??= this.elapsed();
  }
  /** Latest step of this answer, never a sum of unrelated model windows. */
  context(window: number, estimate: number | undefined, details: number, messages: number, outcome: "fit" | "compacted" | "rejected",
    split?: ContextBudgetBreakdown, inputLimit?: number) {
    this.metrics.contextWindow = window;
    const set = (key: keyof typeof this.metrics, value: number | undefined) => {
      if (value !== undefined && Number.isSafeInteger(value) && value >= 0) this.metrics[key] = value;
      else delete this.metrics[key];
    };
    set("contextEstimatedTokens", estimate);
    set("contextInputLimit", inputLimit);
    set("contextSystemTokens", split?.systemTokens);
    set("contextToolsTokens", split?.toolsTokens);
    set("contextMessageTokens", split?.messageTokens);
    set("contextProjectedAssistantMessages", split?.projectedAssistantMessages);
    this.metrics.contextOmittedDetails = details;
    this.metrics.contextOmittedMessages = messages;
    if (outcome === "compacted") this.counts.contextCompactions++;
    if (outcome === "rejected") this.counts.contextRejections++;
  }
  call() { this.counts.calls++; }
  attempt() { this.counts.attempts++; this.mark("firstAttemptMs"); }
  fallback() { this.counts.fallbacks++; }
  summary() { this.counts.summaries++; }
  retry() {
    this.counts.retries++;
    const start = this.now();
    return () => { this.counts.retryWaitMs += Math.max(0, Math.round(this.now() - start)); };
  }
  plan() {
    this.counts.plans++;
    const start = this.now();
    return () => { this.counts.planMs += Math.max(0, Math.round(this.now() - start)); };
  }
  compact(active: boolean) {
    if (active) {
      if (this.activeCompactions++ === 0) this.compactSince = this.now();
    } else if (this.activeCompactions > 0 && --this.activeCompactions === 0 && this.compactSince !== undefined) {
      this.counts.compactionMs += Math.max(0, Math.round(this.now() - this.compactSince));
      this.compactSince = undefined;
    }
  }
  // Only accept our fixed integer fields from the first stream with usable relay headers.
  relay(header?: string) {
    if (!header || typeof header !== "string" || header.length > 512 || this.metrics.relayFirstMs !== undefined) return;
    const match = /(?:^|,\s*)ocira-prep;dur=(\d{1,7}),\s*ocira-first;dur=(\d{1,7}),\s*ocira-attempts;desc="(\d{1,4})"(?=,|$)/.exec(header);
    if (!match) return;
    this.metrics.relayPrepareMs = Number(match[1]);
    this.metrics.relayFirstMs = Number(match[2]);
    this.metrics.relayAttempts = Number(match[3]);
  }
  snapshot() { return { ...this.counts, ...this.metrics, ...this.loadedSources, engineMs: this.elapsed() }; }
}
