import { timing } from "../../context/turn-timing.js";
import { randomUUID } from "node:crypto";
import type { CoreMessage } from "ai";
import { estimateContextTokens, isContextBudgetError } from "../../context/compaction.js";
import { currentContextSources, fitContextSources, requiredSystem, sourceCounts, withPolicyDiagnostic, type ContextSource } from "../../context/sources.js";
import { budgetGroupHandoff, handoffWindow, type GroupHandoff } from "../../context/handoff-budget.js";
import type { SummaryScope } from "../../context/summary-cache.js";
import { providerRegistry } from "../../model-provider-runtime/global.js";
import { cloudSession } from "../../system/cloud-session.js";
import { isAntigravityCli } from "../local-cli-runner.js";
import { type ProviderEndpoint, type CandidateEndpoint, type StreamWithFallbackParams, isProviderRoute } from "./types.js";
import type { ModelPoolState } from "./state.js";
import { personalWindow } from "./model-options.js";

export function contextId(pool: ModelPoolState, object: object) {
  let id = pool.contextIds.get(object);
  if (!id) pool.contextIds.set(object, id = randomUUID());
  return id;
}

export function summaryScope(pool: ModelPoolState, ep: CandidateEndpoint, params: StreamWithFallbackParams): SummaryScope | undefined {
  const owner = params.contextOwner ?? (params.ociraSessionId ? ["chat", params.ociraSessionId] :
    params.contextManagedSteps && params.messages ? ["node", params.traceId, contextId(pool, params.messages)] : undefined);
  if (!owner) return;
  const account = cloudSession.status();
  const route = isProviderRoute(ep)
    ? providerRegistry.getByLogicalModel(ep.logicalModelId)
    : ep;
  if (!route) return;
  const official = !isProviderRoute(ep) && ep.providerType === "official-cloud"
    ? pool.cloudModels.get(ep.logicalModelId) : undefined;
  return {
    cache: pool.summaries,
    identity: [
      account.cloudUrl, account.userId, owner, params.expertId,
      ep.logicalModelId, ep.endpointId,
      isProviderRoute(ep) ? ep.providerModel.actualModelName : ep.actualModelName,
      official ? [official.protocol, official.upstream_model_ids] : contextId(pool, route),
      "reasoningEffort" in params ? params.reasoningEffort : undefined
    ]
  };
}

export function routeWindow(pool: ModelPoolState, ep: CandidateEndpoint): number {
  if (isProviderRoute(ep)) return handoffWindow(ep.providerModel.contextWindow);
  const model = pool.logicalModels.get(ep.logicalModelId);
  if (!model) return handoffWindow();
  if (model.id.startsWith("personal-")) return handoffWindow(personalWindow(ep, model));
  // Generic imported OpenAI-compatible local runtimes have no fixed capacity.
  if (["ollama", "lm-studio"].includes(ep.extraConfig?.localAppKind ?? "")) return handoffWindow();
  return handoffWindow(model.contextWindow);
}

/** Resolve the physical route first. Never resume group handoffs. Direct chat
 * may resume only with the same host fingerprint and identical fitted sources. */
export function prepareCliContext(pool: ModelPoolState, ep: ProviderEndpoint, handoff: GroupHandoff | undefined, system: string, messages: CoreMessage[],
    sources?: readonly ContextSource[]) {
  const stdin = ep.extraConfig?.cliKind === "codex" ||
    (ep.extraConfig?.cliKind === "antigravity" && isAntigravityCli(ep.extraConfig.cliPath ?? ""));
  const window = routeWindow(pool, ep);
  const maxPromptBytes = !stdin ? (process.platform === "win32" ? 22_000 : 96_000) : undefined;
  try {
    sources = currentContextSources(sources);
    const result = budgetGroupHandoff(handoff ?? { core: "" }, {
      window, opaqueCli: true, maxPromptBytes
    }, requiredSystem(system, sources), messages, []);
    const fitted = fitContextSources({
      sources, system: result.system, messages: result.messages, window, tools: [],
      maxPromptBytes, allowIndex: false, group: true
    });
    timing()?.sources(sources?.length ? fitted.counts : undefined);
    timing()?.context(window, estimateContextTokens([fitted.system, [], result.messages]),
      (handoff?.details?.length ?? 0) - result.includedDetails, result.omitted, "fit");
    return { ...result, system: fitted.system };
  } catch (error) {
    if (isContextBudgetError(error)) {
      timing()?.sources(sources?.length ? sourceCounts(sources) : undefined);
      timing()?.context(window, error.estimatedTokens, 0, 0, "rejected");
    }
    throw withPolicyDiagnostic(error, sources);
  }
}
