import { compactContext } from "./compaction.js";
import { contextInputLimit, ContextBudgetError, isContextBudgetError, type ContextMessage } from "./types.js";
import { measureContextRequest } from "./measurement.js";
import { budgetGroupHandoff, handoffWindow, type GroupHandoff } from "./handoff-budget.js";
import { currentContextSources, fitContextSources, requiredSystem, sourceCounts, withPolicyDiagnostic, type ContextSource } from "./sources.js";
import { timing } from "./turn-timing.js";

/** Operates on the actual wire history of this step. No ambient text/markup is
 * treated as optional. Drop whole sidecar records before touching tool receipts;
 * an admission failure happens outside all transport retries and tool executors. */
export async function prepareContextStep<T extends ContextMessage>(
  params: Parameters<typeof compactContext<T>>[0] & {
    groupHandoff?: GroupHandoff;
    maxSystemChars?: number;
    contextSources?: readonly ContextSource[];
  }
) {
  const { groupHandoff, maxSystemChars, contextSources, ...request } = params;
  const contextWindow = handoffWindow(request.contextWindow);
  let omittedDetails = 0;
  let omittedMessages = 0;
  const inputLimit = groupHandoff ? Math.max(0, Math.floor(contextWindow * 0.8) - 64) : contextInputLimit(contextWindow);
  try {
    const required = requiredSystem(request.system, currentContextSources(contextSources));
    const handoff = groupHandoff && budgetGroupHandoff(
      groupHandoff, { window: contextWindow, maxSystemChars },
      required, request.messages, request.toolsDescription
    );
    if (handoff) {
      omittedDetails = (groupHandoff?.details?.length ?? 0) - handoff.includedDetails;
      omittedMessages = handoff.omitted;
    }
    const system = handoff?.system ?? required;
    const messages = handoff?.messages ?? request.messages;
    if (maxSystemChars !== undefined && system.length > maxSystemChars) {
      const { estimatedTokens, breakdown } = measureContextRequest(system, request.toolsDescription, messages);
      throw new ContextBudgetError("系统提示超过当前模型接口的长度上限，请精简角色或技能配置。", estimatedTokens, contextWindow, breakdown);
    }
    const result = await compactContext({
      ...request, contextWindow, system, messages,
      // Discussion history is already sliced by exact public-turn boundaries.
      // Never summarize that slice from stale usage: that would change the next
      // request's historyLength boundary and could hide the current user turn.
      lastInputTokens: groupHandoff?.historyLength === undefined ? request.lastInputTokens : undefined
    });
    // The handoff builder appends to the mandatory prefix. Keep its exact
    // history boundary and recompute only host-provided sources after awaits.
    const suffix = system.slice(required.length);
    const fit = () => {
      const live = currentContextSources(contextSources);
      const prefix = requiredSystem(request.system, live) + suffix;
      return fitContextSources({
        sources: live, system: prefix, messages: result.messages, tools: request.toolsDescription, window: contextWindow,
        estimatedTokens: prefix === system ? result.estimatedTokens : undefined, maxSystemChars, group: !!groupHandoff,
        allowIndex: Array.isArray(request.toolsDescription)
          && request.toolsDescription.some(tool => tool?.name === "skill_host_read")
      });
    };
    const fitted = fit();
    const final = fitted.system === system ? result : {
      ...result, ...measureContextRequest(fitted.system, request.toolsDescription, result.messages)
    };
    if (fitted.system !== system && final.estimatedTokens > contextInputLimit(contextWindow)) {
      throw new ContextBudgetError("补充资料超出上下文预算，未发送请求。", final.estimatedTokens, contextWindow, final.breakdown);
    }
    timing()?.sources(contextSources?.length ? fitted.counts : undefined);
    timing()?.context(contextWindow, final.estimatedTokens, omittedDetails, omittedMessages,
      result.compacted ? "compacted" : "fit", final.breakdown, contextInputLimit(contextWindow));
    const refreshSystem = contextSources?.some(s => "refresh" in s && s.refresh) ? () => fit().system : undefined;
    return { ...final, ...fitted, omittedMessages, refreshSystem };
  } catch (error) {
    if (isContextBudgetError(error)) {
      timing()?.sources(contextSources?.length ? sourceCounts(contextSources) : undefined);
      timing()?.context(contextWindow, error.estimatedTokens, omittedDetails, omittedMessages, "rejected", error.breakdown,
        error.breakdown ? contextInputLimit(contextWindow) : inputLimit);
    }
    throw withPolicyDiagnostic(error, contextSources);
  }
}
