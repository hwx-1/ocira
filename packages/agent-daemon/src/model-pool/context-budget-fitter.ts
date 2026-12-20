/**
 * 上下文压缩预算适配管线（纯函数、无副作用）。
 *
 * 将「压缩后的摘要 + 工具台账 + 尾部消息」按固定、可预测的阶段逐步收敛到模型窗口预算内：
 * 1. full：完整摘要 + 完整工具台账
 * 2. slim-ledger：保留 pinned 项，裁剪非 pinned 台账的冗长参数与结果
 * 3. refit-receipts：对尾部成对工具回执重新按剩余预算裁剪
 * 4. bounded-summary-and-ledger：保留全部 pinned 项 + 最近 8 条极简台账，按窗口比例收紧摘要并重算回执
 */

export interface CompactionLedgerEntry {
  id: string;
  name: string;
  arguments: string;
  result: string;
  evidence?: Record<string, unknown>;
  pinned?: boolean;
}

export type BudgetFitStage =
  | "full"
  | "slim-ledger"
  | "refit-receipts"
  | "bounded-summary-and-ledger";

export interface BudgetFitResult<T> {
  messages: T[];
  summary: string;
  estimatedTokens: number;
  stage: BudgetFitStage;
  fits: boolean;
}

export interface BudgetFitterHooks<T> {
  limit: number;
  window: number;
  summary: string;
  ledger: readonly CompactionLedgerEntry[];
  buildMessages: (summary: string, ledger: CompactionLedgerEntry[]) => T[];
  measureTokens: (messages: T[]) => number;
  refitReceipts: (messages: T[]) => { messages: T[]; estimatedTokens: number } | undefined;
}

function slimLedgerEntries(ledger: readonly CompactionLedgerEntry[]): CompactionLedgerEntry[] {
  return ledger.map((entry) =>
    entry.pinned
      ? entry
      : {
          ...entry,
          arguments: entry.arguments.slice(0, 120),
          result: entry.result.slice(0, 160)
        }
  );
}

function emergencyLedgerEntries(ledger: readonly CompactionLedgerEntry[]): CompactionLedgerEntry[] {
  const pinned = ledger.filter((entry) => entry.pinned);
  const recentUnpinned = ledger
    .filter((entry) => !entry.pinned)
    .slice(-8)
    .map((entry) => ({
      ...entry,
      arguments: "",
      result: entry.result.slice(0, 60)
    }));
  return [...pinned, ...recentUnpinned];
}

function clampSummaryToWindow(summary: string, window: number): string {
  const maxChars = Math.max(240, Math.min(summary.length, Math.floor(window * 0.08)));
  return summary.length > maxChars ? `${summary.slice(0, maxChars)}…` : summary;
}

/**
 * 依次执行 4 个确定性预算适配阶段，一旦满足 `estimatedTokens < limit` 即停止，
 * 否则返回整个管线中 token 占用最小的候选结果。
 */
export function fitCompactedBudget<T>(hooks: BudgetFitterHooks<T>): BudgetFitResult<T> {
  const { limit, window, ledger, buildMessages, measureTokens, refitReceipts } = hooks;
  const fullLedger = [...ledger];

  // Stage 1: 完整摘要 + 完整台账
  let best: BudgetFitResult<T> = (() => {
    const messages = buildMessages(hooks.summary, fullLedger);
    const estimatedTokens = measureTokens(messages);
    return {
      messages,
      summary: hooks.summary,
      estimatedTokens,
      stage: "full",
      fits: estimatedTokens < limit
    };
  })();
  if (best.fits) return best;

  const adopt = (candidate: BudgetFitResult<T>) => {
    if (candidate.estimatedTokens < best.estimatedTokens) best = candidate;
  };

  // Stage 2: 裁剪非 pinned 台账的冗长参数与结果
  if (fullLedger.length > 0) {
    const slimMessages = buildMessages(hooks.summary, slimLedgerEntries(fullLedger));
    const slimTokens = measureTokens(slimMessages);
    adopt({
      messages: slimMessages,
      summary: hooks.summary,
      estimatedTokens: slimTokens,
      stage: "slim-ledger",
      fits: slimTokens < limit
    });
    if (best.fits) return best;
  }

  // Stage 3: 对当前最优结果中的尾部工具回执做预算重适配
  const refitted = refitReceipts(best.messages);
  if (refitted) {
    adopt({
      messages: refitted.messages,
      summary: best.summary,
      estimatedTokens: refitted.estimatedTokens,
      stage: "refit-receipts",
      fits: refitted.estimatedTokens < limit
    });
    if (best.fits) return best;
  }

  // Stage 4: 保留全部 pinned 项 + 最近 8 条极简台账 + 窗口比例收紧摘要 + 回执重适配
  const boundedSummary = clampSummaryToWindow(hooks.summary, window);
  const boundedMessages = buildMessages(boundedSummary, emergencyLedgerEntries(fullLedger));
  const boundedRefitted = refitReceipts(boundedMessages);
  const finalMessages = boundedRefitted ? boundedRefitted.messages : boundedMessages;
  const finalTokens = boundedRefitted ? boundedRefitted.estimatedTokens : measureTokens(boundedMessages);
  adopt({
    messages: finalMessages,
    summary: boundedSummary,
    estimatedTokens: finalTokens,
    stage: "bounded-summary-and-ledger",
    fits: finalTokens < limit
  });

  return best;
}
