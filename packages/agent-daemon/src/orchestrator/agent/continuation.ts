import type { CoreMessage, CoreTool } from "ai";
import type { StreamWithFallbackParams } from "../../model-pool/gateway/types.js";
import {
  TOOL_CALL_NOT_EXECUTED_RESULT, ToolArgSelfRepairTracker, appendToolArgSelfRepairInstruction,
  buildToolArgSelfRepairMessage, isToolCallFormatError
} from "../../model-pool/tool-arg-repair.js";
import type { TaskModelSelection } from "./contracts.js";
import type { StreamContinuationCapture } from "../stream-continuation.js";

type Route = Parameters<NonNullable<StreamWithFallbackParams["onRoute"]>>[0];

/** One instance per node or claim. Neither routing nor repair state crosses turns. */
export class AgentContinuation {
  private current?: Route;
  private readonly repairs = new ToolArgSelfRepairTracker();

  constructor(private readonly selection?: TaskModelSelection, private readonly preferred?: string) {}

  routing(onRoute: (route: Route) => void) {
    const selection = this.selection;
    const locked = this.current;
    const auto = selection?.strict === false;
    return {
      preferredModelId: locked?.logicalModelId ?? selection?.preferredModelId ?? this.preferred,
      reasoningEffort: selection?.reasoningEffort,
      logicalModelId: locked?.logicalModelId ?? selection?.logicalModelId ??
        (selection?.endpointId?.startsWith("provider:") ? selection.endpointId : undefined),
      strict: locked ? true : selection?.strict,
      endpointId: locked?.endpointId ?? (auto ? undefined : selection?.endpointId),
      actualModelName: locked || auto ? undefined : selection?.actualModelName,
      source: locked ? undefined : selection?.source,
      onRoute: (route: Route) => { this.current = route; onRoute(route); }
    };
  }

  repair(error: unknown, capture: StreamContinuationCapture, messages: CoreMessage[], tools: Record<string, CoreTool>) {
    if (!isToolCallFormatError(error)) throw error;
    const budget = this.repairs.tryConsume(error);
    if (!budget.allowed) throw budget.failure;
    const partial = capture.closeUnfinishedStep(TOOL_CALL_NOT_EXECUTED_RESULT);
    // Never retry if the model stream can't account for the operations already observed.
    if (!capture.safe) throw new Error("工具调用与回执无法配对，已停止自动纠错以免重复执行。", { cause: error });
    messages.push(...capture.messages, ...partial);
    appendToolArgSelfRepairInstruction(messages, buildToolArgSelfRepairMessage({ error, tools }));
    return budget;
  }

  finish(capture: StreamContinuationCapture, finished: boolean, reason?: string) {
    this.repairs.recordSuccess();
    capture.finishStep();
    if (!finished || !capture.safe) return "interrupted";
    return capture.lastStepHadTools && reason === "stop" ? "tool-calls" : reason;
  }
}
