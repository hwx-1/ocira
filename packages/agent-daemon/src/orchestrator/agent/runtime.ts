import type { CoreMessage, CoreTool } from "ai";
import type { ModelStream, StreamWithFallbackParams } from "../../model-pool/gateway/types.js";
import { MAX_TOOL_ARG_TOTAL_SELF_REPAIRS } from "../../model-pool/tool-arg-repair.js";
import { fileIssueMessage } from "../../delivery/decision.js";
import { isIntroOnlyOutput } from "../output-guards.js";
import { StreamContinuationCapture } from "../stream-continuation.js";
import type { AgentLoopResult, TaskModelSelection } from "./contracts.js";
import { AgentContinuation } from "./continuation.js";
import {
  AgentExecutionGovernor,
  type ExecutionExpectation,
  type ExecutionStopSummary,
  type FallbackRuntimeContext,
  type GovernorDecision,
  type GovernorThresholds
} from "./governor.js";
import { AgentStream, type StreamObserver } from "./stream.js";

export interface AgentModels {
  streamWithFallback(params: StreamWithFallbackParams): ModelStream;
}

type Tools = Record<string, CoreTool>;
type Request = Pick<StreamWithFallbackParams,
  "traceId" | "expertId" | "tier" | "temperature" | "cwd" | "system" | "contextSources" |
  "groupHandoff" | "hostCliTools" | "abortSignal" | "takeSteering" | "beforeStep" | "advisoryReasoningEffort">;

export interface AgentRun {
  request: Request;
  messages: readonly CoreMessage[];
  selection?: TaskModelSelection;
  preferred?: string;
  tools(): Tools;
  allowWrite(tools: Tools): boolean;
  limits: { maxSteps: number; maxSegments: number; summarizeAfter?: number; retryIntro?: boolean };
  expectation?: ExecutionExpectation;
  fallback?: FallbackRuntimeContext;
  governorThresholds?: GovernorThresholds;
  observer: StreamObserver & Pick<StreamWithFallbackParams, "onRoute" | "onRetry" | "onCompactingChange"> & {
    repair?(attempt: number, limit: number): void;
    summarizing?(): void;
    governed?(decision: Exclude<GovernorDecision, { action: "continue" }>): void;
  };
  question?(): string | undefined;
  shouldSummarizeReceipt?(): boolean;
  followUp?: { kind: "revise" | "append"; pending(): boolean; take(): CoreMessage | undefined };
}

const MAX_EXTENSIONS = 3;

/** A request already sent to the model can still propose new actions. Gate
 * each host invocation separately, before entering approval or the sandbox.
 * Never stop or transparently replay a tool that has actually started. */
function stepCatalog(run: AgentRun) {
  const tools = run.tools();
  const { beforeStep, abortSignal } = run.request;
  // Only a replacement supersedes a proposed action. A delegated follow-up
  // appends context after the current tool exchange and must keep its receipt.
  const revision = run.followUp?.kind === "revise" ? run.followUp : undefined;
  if (!beforeStep && !revision) return tools;
  const guarded: Tools = {};
  for (const [name, tool] of Object.entries(tools)) {
    const execute = tool.execute;
    guarded[name] = !execute ? tool : { ...tool, async execute(args, options) {
      await beforeStep?.("tool");
      abortSignal?.throwIfAborted();
      if (revision?.pending()) return { error: "当前步骤的指令已变更，本次调用未执行。请按新指令重新判断。" };
      return execute(args, options);
    } };
  }
  return guarded;
}
export function nodeLimits(maxSteps: number) {
  const summarizeAfter = Math.max(maxSteps * 2, 64);
  const maxSegments = summarizeAfter + MAX_EXTENSIONS + MAX_TOOL_ARG_TOTAL_SELF_REPAIRS + 1;
  return { maxSteps, summarizeAfter, maxSegments, retryIntro: true };
}

const prompts = {
  length: "输出因长度限制中断。请从中断处继续完成原任务，不要重复已完成或结果不明的操作。",
  intro: "上一段只有开场白。请沿用已取得的工具结果，继续完成本节点任务，不要重复有副作用的操作。完成后直接给出精炼结论。",
  missingCall: "本轮没有收到可执行的工具调用。请只根据已提供的资料和已确认的结果直接回答原问题，不要调用工具。缺少必要依据时说明限制，不得声称已执行未确认的操作。",
  emptyAfterTools: "本步骤已完成前序工具调用，但尚未输出最终结论。请不要再调用工具，直接基于已有工具回执简洁给出已完成项、验证结果（如有）与剩余阻塞。",
  summary: "本轮已接近工具步数上限。请停止调用新工具，立即基于已有结果简明总结：已完成项、验证结果（如有）以及尚未完成的下一步。"
};

/** A segment is one gateway stream. Providers may finish several tool steps in it.
 * The transcript, route, budget and observations belong to this invocation alone. */
export async function runAgent(models: AgentModels, run: AgentRun): Promise<AgentLoopResult> {
  const { request, observer, limits } = run;
  const { abortSignal } = request;
  const messages = [...run.messages];
  const continuation = new AgentContinuation(run.selection, run.preferred);
  const governor = new AgentExecutionGovernor(run.expectation, run.governorThresholds, run.fallback);
  const output = new AgentStream(observer);
  let continuedBody = "";
  let extensions = 0;
  let introRetried = false;
  let toolRounds = 0;
  let closing: "summary" | "receipt" | "missing-call" | undefined;
  let executionStop: ExecutionStopSummary | undefined;
  let observable = false;

  for (let segment = 0; segment < limits.maxSegments; segment++) {
    if (request.beforeStep) await request.beforeStep();
    abortSignal?.throwIfAborted();
    const followUp = closing === "missing-call" ? undefined : run.followUp?.take();
    if (followUp) {
      if (closing === "receipt") closing = undefined;
      messages.push(followUp);
      // Preserve the working transcript and receipts, but deliver only the new answer.
      output.fullOutput = continuedBody = "";
      extensions = 0;
      executionStop = undefined;
      governor.reset();
    }
    const capture = new StreamContinuationCapture();
    const tools = closing ? {} : stepCatalog(run);
    let compacting = false;
    let result;
    try {
      const stream = models.streamWithFallback({
        ...request, messages, tools,
        ...continuation.routing(route => {
          observable = route.toolEventsObservable === true;
          observer.onRoute?.(route);
        }),
        getStepTools: closing ? undefined : () => stepCatalog(run),
        allowWrite: !closing && run.allowWrite(tools),
        contextManagedSteps: true, maxSteps: limits.maxSteps,
        lastInputTokens: output.lastInputTokens,
        onContextCompacted: () => { output.lastInputTokens = undefined; },
        onCompactingChange: active => {
          compacting = active;
          observer.onCompactingChange?.(active);
        },
        onRetry: event => {
          if (compacting) return;
          observer.flush?.();
          observer.onRetry?.(event);
        }
      });
      result = await output.consume(stream, capture, abortSignal);
    } catch (error) {
      abortSignal?.throwIfAborted();
      const budget = continuation.repair(error, capture, messages, tools);
      observer.flush?.();
      observer.repair?.(budget.consecutive, budget.maxConsecutive);
      continue;
    } finally {
      observer.flush?.();
    }

    abortSignal?.throwIfAborted();
    if (request.beforeStep) await request.beforeStep();
    if (result.blocked) throw new Error(fileIssueMessage(result.blocked));
    const reason = continuation.finish(capture, result.sawFinish, result.finishReason);
    const text = capture.lastText;
    const finish = (finishReason = reason, finalText = text) => ({
      fullOutput: output.fullOutput,
      continuedBody,
      finalText,
      finishReason,
      ...(executionStop ? { executionStop } : {}),
      executionTelemetry: governor.telemetry()
    });
    if (reason === "interrupted") return finish();
    const question = run.question?.();
    if (question && (reason === "stop" || reason === "tool-calls")) {
      if (!text.includes(question)) {
        observer.text?.(question, true);
        observer.flush?.();
        output.fullOutput = [output.fullOutput, question].filter(Boolean).join("\n\n");
      }
      return finish("stop", text.includes(question) ? text : question);
    }
    // Some compatible providers emit an empty tool_calls finish after
    // rejecting a malformed call. There is no tool exchange to replay.
    // Allow one locked, text-only answer, never retry an ambiguous operation.
    if (reason === "stop" && run.followUp?.pending()) {
      if (closing === "missing-call") closing = undefined;
      messages.push(...capture.messages);
      continue;
    }
    if (closing === "missing-call") return reason === "tool-calls" ? finish("interrupted") : finish();
    if (reason === "tool-calls" && !capture.lastStepHadTools) {
      if (!observable || result.sawToolCall || text.trim() || closing || !Object.keys(tools).length ||
          segment + 1 >= limits.maxSegments) return finish("interrupted");
      closing = "missing-call";
      messages.push({ role: "user", content: prompts.missingCall });
      continue;
    }
    if (reason === "tool-calls") {
      if (closing) return finish();
      continuedBody = "";
      messages.push(...capture.messages);
      const steering = request.takeSteering?.();
      if (!steering && run.shouldSummarizeReceipt?.()) {
        closing = "receipt";
        messages.push({ role: "user", content: "指定命令已有最终回执。仅根据本次退出码和输出简洁报告实际结果，保留关键输出，不推测额外操作。末行单独写 [VERIFY_PASSED] 或 [VERIFY_FAILED]。" });
        continue;
      }
      const nextRounds = ++toolRounds;
      if ((limits.summarizeAfter !== undefined && nextRounds >= limits.summarizeAfter) || segment + 2 >= limits.maxSegments) {
        closing = "summary";
        executionStop = governor.stopSummary("step-limit", "达到单节点工具步数上限");
        const content = [steering, prompts.summary].filter(Boolean).join("\n\n");
        messages.push({ role: "user", content });
        observer.summarizing?.();
        continue;
      }
      const decision = governor.evaluate(capture.messages, Object.keys(run.tools()));
      if (decision.action === "stop") {
        closing = "summary";
        executionStop = governor.stopSummary(decision.reason, decision.message);
        const content = [steering, decision.message].filter(Boolean).join("\n\n");
        messages.push({ role: "user", content });
        observer.governed?.(decision);
        observer.summarizing?.();
      } else if (decision.action === "fallback") {
        const content = [steering, decision.plan.modelGuidance].filter(Boolean).join("\n\n");
        messages.push({ role: "user", content });
        observer.governed?.(decision);
      } else if (decision.action === "nudge") {
        const content = [steering, decision.message].filter(Boolean).join("\n\n");
        messages.push({ role: "user", content });
        observer.governed?.(decision);
      } else if (steering) {
        messages.push({ role: "user", content: steering });
      }
      continue;
    }
    // Some models/proxies emit an empty text turn with finishReason="stop" right
    // after executing tools. Give one tool-free summary turn instead of failing the node.
    if (!closing && observable && reason === "stop" && !text.trim() &&
        (toolRounds > 0 || result.sawToolCall || continuedBody.trim().length > 0) &&
        segment + 1 < limits.maxSegments) {
      closing = "summary";
      messages.push(...capture.messages, { role: "user", content: prompts.emptyAfterTools });
      observer.summarizing?.();
      continue;
    }
    const intro = limits.retryIntro && !introRetried && observable && reason === "stop"
      && !result.sawToolCall && Object.keys(tools).length > 0 && isIntroOnlyOutput(text);
    if ((intro || reason === "length") && extensions < MAX_EXTENSIONS) {
      if (intro) introRetried = true;
      else continuedBody += text;
      extensions++;
      messages.push(...capture.messages, { role: "user", content: intro ? prompts.intro : prompts.length });
      continue;
    }
    return finish();
  }
  return {
    fullOutput: output.fullOutput,
    continuedBody,
    finalText: "",
    finishReason: "tool-calls",
    executionStop: executionStop ?? governor.stopSummary("step-limit", "达到单节点执行分段上限"),
    executionTelemetry: governor.telemetry()
  };
}
