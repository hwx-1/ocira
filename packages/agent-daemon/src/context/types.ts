import type { CompactionLedgerEntry } from "./budget-fitter.js";

/** Runtime-only compaction. Original messages are never deleted from storage. */
export type ContextMessage = { role: string; content: unknown; toolCallId?: string; toolCalls?: Array<{ id: string; name: string; arguments: string }> };
export type LedgerEntry = CompactionLedgerEntry;
export const LIMIT_RATIO = 0.8;
export function contextInputLimit(window: number) { return Math.ceil(window * LIMIT_RATIO) - 1; }

export type ContextBudgetBreakdown = {
  systemTokens: number;
  toolsTokens: number;
  messageTokens: number;
  projectedAssistantMessages: number;
};

/** Local projection/validation failure, never an upstream outage. */
export class ContextBudgetError extends Error {
  readonly code = "CONTEXT_BUDGET_EXCEEDED";
  constructor(message: string, readonly estimatedTokens?: number, readonly contextWindow?: number, readonly breakdown?: ContextBudgetBreakdown) {
    super(message);
    this.name = "ContextBudgetError";
  }
}

/** Only emitted before any summarizer/model call, for a valid request whose
 * mandatory content cannot fit this route. Malformed histories, failures
 * after summarization and provider errors must never opt into re-routing. */
export class WindowAdmissionError extends ContextBudgetError {}

export function isContextBudgetError(error: unknown): error is ContextBudgetError {
  return error instanceof ContextBudgetError;
}

export class ContextSummaryError extends Error {
  constructor(readonly finishReason: string | undefined) {
    super(`上下文摘要未正常完成（${finishReason ?? "缺失结束信号"}），原历史未丢弃`);
  }
}
