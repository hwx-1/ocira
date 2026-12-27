import { daemonConfig } from "../../config.js";
import type { AgentLoopInput, AgentLoopResult } from "./contracts.js";
import { retryStatus } from "./progress.js";
import { nodeReporter } from "./node-reporter.js";
import { nodeLimits, runAgent, type AgentModels } from "./runtime.js";

export type { AgentModels } from "./runtime.js";

/** Adapt the public DAG node contract to one runtime invocation. */
export function executeAgentLoop(input: AgentLoopInput, models: AgentModels): Promise<AgentLoopResult> {
  const { taskId, node, expert, signal, progress, structuredHistory } = input;
  const maxSteps = daemonConfig.taskNodeMaxSteps;
  return runAgent(models, {
    request: {
      traceId: taskId, expertId: expert.id, tier: expert.modelPreference.tier,
      temperature: expert.modelPreference.temperature, cwd: input.workspaceRoot,
      readOnlyGroupAnalysis: input.readOnlyGroupAnalysis, abortSignal: signal,
      system: input.systemPrompt, contextSources: input.contextSources, groupHandoff: input.groupHandoff,
      takeSteering() {
        if (node.requestedUserInput || signal?.aborted) return;
        const updates = input.consumeSteeringMessages?.(taskId, signal) ?? [];
        const text = updates.map(s => s.trim()).filter(Boolean).join("\n");
        if (!text) return;
        input.onSteering?.(updates);
        progress("\n🧭 [收到实时引导] 已将用户新指示注入当前执行上下文。\n");
        return "【用户实时纠偏指令】请在保留已完成工作的前提下立即调整后续步骤：\n" + text;
      }
    },
    messages: structuredHistory?.length ? structuredHistory : [{ role: "user", content: input.prompt }],
    selection: input.modelSelection, preferred: expert.modelPreference.preferredModelId,
    tools: input.getStepTools ?? (() => input.tools),
    allowWrite: () => input.allowWrite,
    question: () => node.requestedUserInput ? node.askedQuestionsText : undefined,
    limits: nodeLimits(maxSteps),
    observer: {
      ...nodeReporter(input),
      onRoute: info => { node.toolEventsObservable = info.toolEventsObservable === true; },
      onRetry: event => progress(retryStatus(event), event),
      onCompactingChange: active => input.broadcast({
        type: "dag.node_update", taskId, nodeId: node.id, expertId: expert.id,
        status: "running", chunkKind: "status", contextCompacting: active, timestamp: Date.now()
      }),
      repair: (attempt, limit) => progress(`\n🔧 [自动纠错 ${attempt}/${limit}] 已回传工具校验错误与参数结构，正在重试。\n`),
      summarizing: () => progress("\n⏱ [步数接近上限] 正在汇总当前进展与验证结果...\n")
    }
  });
}
