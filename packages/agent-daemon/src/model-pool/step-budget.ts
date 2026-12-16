import { compactContext, ContextBudgetError, isContextBudgetError, type ContextMessage } from "./context-compaction.js";
import { budgetGroupHandoff, handoffWindow, type GroupHandoff } from "./handoff-budget.js";
import { timing } from "./turn-timing.js";

/** Operates on the actual wire history of this step. No ambient text/markup is
 * treated as optional. Drop whole sidecar records before touching tool receipts;
 * an admission failure happens outside all transport retries and tool executors. */
export async function prepareContextStep<T extends ContextMessage>(
  params: Parameters<typeof compactContext<T>>[0] & {
    groupHandoff?: GroupHandoff;
    maxSystemChars?: number;
  }
) {
  const { groupHandoff, maxSystemChars, ...request } = params;
  const contextWindow = handoffWindow(request.contextWindow);
  let omittedDetails = 0;
  let omittedMessages = 0;
  try {
    const handoff = groupHandoff && budgetGroupHandoff(
      groupHandoff, { window: contextWindow, maxSystemChars },
      request.system, request.messages, request.toolsDescription
    );
    if (handoff) {
      omittedDetails = (groupHandoff?.details?.length ?? 0) - handoff.includedDetails;
      omittedMessages = handoff.omitted;
    }
    const system = handoff?.system ?? request.system;
    if (maxSystemChars !== undefined && system.length > maxSystemChars) {
      throw new ContextBudgetError("系统提示超过当前模型接口的长度上限，请精简角色或技能配置。");
    }
    const result = await compactContext({
      ...request, contextWindow, system, messages: handoff?.messages ?? request.messages,
      // Discussion history is already sliced by exact public-turn boundaries.
      // Never summarize that slice from stale usage: that would change the next
      // request's historyLength boundary and could hide the current user turn.
      lastInputTokens: groupHandoff?.historyLength === undefined ? request.lastInputTokens : undefined
    });
    timing()?.context(contextWindow, result.estimatedTokens, omittedDetails, omittedMessages,
      result.compacted ? "compacted" : "fit");
    return { ...result, system, omittedMessages };
  } catch (error) {
    if (isContextBudgetError(error)) {
      timing()?.context(contextWindow, error.estimatedTokens, omittedDetails, omittedMessages, "rejected");
    }
    throw error;
  }
}
