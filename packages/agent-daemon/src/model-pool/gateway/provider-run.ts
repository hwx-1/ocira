import type { CoreMessage, CoreTool } from "ai";
import { providerContextMessage } from "../../context/compaction.js";
import { copyTaskHistoryMessage } from "../../context/history-projection.js";
import type { ContextSource } from "../../context/sources.js";
import type { GroupHandoff } from "../../context/handoff-budget.js";
import type { SummaryScope } from "../../context/summary-cache.js";
import { runProviderTask } from "../../model-provider-runtime/task-runner.js";
import type { RetryListener } from "../model-retry.js";
import type { ProviderRouteEndpoint } from "./types.js";
import type { ModelPoolState } from "./state.js";
import { routeWindow } from "./route-context.js";
import { markSuccess, recordUsage } from "./usage.js";

export async function runProviderCandidate(pool: ModelPoolState, ep: ProviderRouteEndpoint, params: {
  onRetry?: RetryListener;
  onBufferedReplay?: () => void;
  system: string;
  prompt?: string;
  messages?: CoreMessage[];
  temperature?: number;
  tools?: Record<string, CoreTool>;
  getStepTools?: () => Record<string, CoreTool>;
  takeSteering?: () => string | undefined;
  beforeStep?: () => Promise<void>;
  maxSteps?: number;
  abortSignal?: AbortSignal;
  traceId: string;
  expertId: string;
  onText?: (delta: string) => void;
  onCommit?: () => void;
  onStepFinish?: (replacement?: string) => void;
  onToolEvent?: (event: { type: "tool-call" | "tool-result"; toolCallId: string; toolName: string; args?: unknown; result?: unknown }) => void;
  onCompactingChange?: (active: boolean) => void;
  onContextCompacted?: (estimatedTokens: number) => void;
  startedAt?: number;
  summaryScope?: SummaryScope;
  groupHandoff?: GroupHandoff;
  contextSources?: readonly ContextSource[];
}): Promise<{ text: string; usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number }; sawUsage: boolean }> {
  const providerMessages = params.messages
    ? params.messages.map(message => providerContextMessage(message, copyTaskHistoryMessage(message, {
        role: message.role,
        content: typeof message.content === "string" ? message.content : JSON.stringify(message.content)
      })))
    : undefined;
  const usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
  let sawUsage = false;
  const output = await runProviderTask({
    logicalModelId: ep.logicalModelId,
    system: params.system,
    prompt: params.prompt ?? "",
    ...(providerMessages ? { messages: providerMessages } : {}),
    tools: params.tools ?? {},
    getStepTools: params.getStepTools,
    takeSteering: params.takeSteering,
    beforeStep: params.beforeStep,
    temperature: params.temperature,
    taskId: params.traceId,
    abortSignal: params.abortSignal,
    onRetry: params.onRetry,
    onBufferedReplay: params.onBufferedReplay,
    onText: params.onText ?? (() => undefined),
    onToolCall: params.onCommit,
    onStepFinish: params.onStepFinish,
    onToolEvent: params.onToolEvent,
    contextWindow: routeWindow(pool, ep),
    contextSources: params.contextSources,
    groupHandoff: params.groupHandoff,
    summaryScope: params.summaryScope,
    onCompactingChange: params.onCompactingChange,
    onContextCompacted: params.onContextCompacted,
    // Provider keeps its own exact tool-message history; extend its total budget instead of replaying calls.
    maxSteps: params.maxSteps && params.maxSteps > 1 ? params.maxSteps * 4 : params.maxSteps,
    recordUsage: false,
    onUsage: (value) => {
      usage.inputTokens += value.inputTokens;
      usage.outputTokens += value.outputTokens;
      usage.cachedInputTokens += value.cachedInputTokens ?? 0;
      sawUsage = true;
    }
  });
  markSuccess(ep);
  if (sawUsage) {
    recordUsage(ep, {
      traceId: params.traceId,
      expertId: params.expertId,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cachedInputTokens: usage.cachedInputTokens || undefined,
      latencyMs: Date.now() - (params.startedAt ?? Date.now()),
      success: true
    });
  }
  return { text: output, usage, sawUsage };
}
