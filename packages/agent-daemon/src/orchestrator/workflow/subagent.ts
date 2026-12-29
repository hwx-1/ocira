import { daemonConfig } from "../../config.js";
import { keepDelegatedFollowUp } from "../../context/compaction.js";
import type { EphemeralAgentSwarm } from "../ephemeral-swarm.js";
import { assessNodeOutput } from "../output-guards.js";
import type { ToolLedgerEntry } from "../dependency-handoff.js";
import { retryStatus } from "../agent/progress.js";
import { runAgent, type AgentModels } from "../agent/runtime.js";
import type { SubagentContext } from "./subagent-context.js";

/** Board ownership, steering acknowledgements and child settlement stay outside the model loop. */
export async function executeSubagent(models: AgentModels, swarm: EphemeralAgentSwarm, context: SubagentContext,
  beforeStep?: () => Promise<void>) {
  const { taskId, workspaceRoot, modelSelection, agent, boardTask, subSignal, controls,
    subSystem, subPrompt, subHandoff, contextSources } = context;
  const ledger: ToolLedgerEntry[] = [];
  const pending: string[] = [];
  const maxSteps = daemonConfig.taskNodeMaxSteps;
  let completed = 0;
  const report = (phase: string, summary: string) => swarm.reportProgress({
    boardTaskId: boardTask.id, agentId: agent.id, phase, summary
  });
  const result = await runAgent(models, {
    request: {
      traceId: taskId, expertId: agent.id, tier: "coding", temperature: 0.2, cwd: workspaceRoot,
      system: subSystem, contextSources, groupHandoff: subHandoff, abortSignal: subSignal, beforeStep
    },
    messages: [{ role: "user", content: subPrompt }],
    selection: modelSelection,
    tools: controls.getStepTools,
    allowWrite: controls.cliWritable,
    expectation: { workspaceWrite: Boolean(boardTask.writePaths?.length) },
    limits: { maxSteps, maxSegments: Math.max(maxSteps * 2, 32) },
    followUp: {
      kind: "append",
      pending: () => swarm.hasSteerInput(boardTask.id),
      take() {
        const updates = swarm.takeSteerInput(boardTask.id);
        if (!updates.length) return;
        const texts = updates.map(update => update.text);
        controls.onSteering(texts);
        pending.push(...updates.map(update => update.requestId));
        return keepDelegatedFollowUp({ role: "user" as const, content:
          "【本机用户追加指令】仅调整此子任务后续工作。保留已完成的结果；不得重做已完成或结果不明的操作，不扩大原有权限或写入范围。\n" + texts.join("\n") });
      }
    },
    observer: {
      onRoute: info => swarm.setSteerSupported(boardTask.id,
        info.toolEventsObservable === true && !info.endpointId.startsWith("provider:")),
      response() {
        if (pending.length) swarm.markSteerDelivered(boardTask.id, pending.splice(0));
      },
      result(_, receipt) {
        if (!receipt) return;
        ledger.push(receipt);
        if (receipt.toolName.replace(".", "_") !== "agent_reportProgress") completed++;
      },
      stepEnd() {
        if (completed && !subSignal.aborted) report("执行记录", `本阶段已收到 ${completed} 次工具调用结果，正在继续处理。`);
        completed = 0;
      },
      onRetry: event => report("自动重试", retryStatus(event)),
      repair: (attempt, limit) => report("自动纠错", `已回传工具校验错误与参数结构，正在重试（${attempt}/${limit}）`)
    }
  });
  swarm.closeSteering(boardTask.id);
  if (result.finishReason === "interrupted") throw new Error(`子 Agent「${agent.name}」连接中断或工具回执不完整，禁止重放`);
  if (!assessNodeOutput(result.finalText, { finishReason: result.finishReason }).ok) {
    throw new Error(`子 Agent「${agent.name}」未产出有效结果或已达到执行上限`);
  }
  if (agent.role === "lead") {
    const children = await swarm.waitTasks({ publisherAgentId: agent.id, signal: subSignal, requireClaimant: true });
    if (!children.completed || children.tasks.some(task => task.status !== "completed")) {
      throw new Error(`子主控「${agent.name}」仍有未成功完成的下发任务`);
    }
  }
  return { output: result.fullOutput, deliverable: result.continuedBody + result.finalText, receipts: ledger };
}
