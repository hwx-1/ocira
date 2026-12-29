import { randomUUID } from "node:crypto";
import { isWorkspaceWriteTool } from "../../sandbox/workspace-write-path.js";
import type { TaskInput } from "@myagent/protocol-sdk";
import { assessOutcome } from "../assess-outcome.js";
import type { ToolLedgerEntry } from "../dependency-handoff.js";
import { nodeFailure, unresolvedNodes } from "../dag-failure.js";
import { composeFinalAnswer } from "../final-answer.js";
import { resolveTurnFollowUp } from "../turn-follow-up.js";
import { checkDelivery } from "./delivery.js";
import type { RuntimeDagNode, WorkflowHost } from "./contracts.js";
import { throwIfAborted } from "./failure-policy.js";
import { emitFinalAnswer, emitNodeStatus } from "./events.js";
import type { PreparedWorkflow } from "./prepare.js";

function summarizeToolLedger(entries: ToolLedgerEntry[]): string {
  if (entries.length === 0) return "";
  const reads: string[] = [];
  const writes: string[] = [];
  const commands: string[] = [];
  const others: string[] = [];
  for (const entry of entries) {
    const name = entry.toolName.replaceAll("_", ".");
    const label = entry.target ? `${name}(${entry.target})` : name;
    const suffix = entry.status === "ok" ? "" : ` [${entry.status}]`;
    if (name.startsWith("fs.readFile") || name.startsWith("fs.list") || name.startsWith("fs.search") || name.startsWith("git.")) {
      reads.push(`${label}${suffix}`);
    } else if (isWorkspaceWriteTool(name)) {
      writes.push(`${label}${suffix}`);
    } else if (name === "pty.execCommand") {
      commands.push(`${label}${suffix}`);
    } else if (name !== "plan.update") {
      others.push(`${label}${suffix}`);
    }
  }
  const parts: string[] = [];
  if (reads.length > 0) parts.push(`查阅(${reads.length}): ${[...new Set(reads)].slice(0, 8).join(", ")}`);
  if (writes.length > 0) parts.push(`修改(${writes.length}): ${writes.slice(0, 12).join(", ")}`);
  if (commands.length > 0) parts.push(`命令(${commands.length}): ${commands.slice(0, 8).join("; ")}`);
  if (others.length > 0) parts.push(`其他(${others.length}): ${others.slice(0, 6).join(", ")}`);
  return parts.join("\n");
}

type Outcome =
  | { status: "completed" }
  | { status: "waiting_input"; input: TaskInput }
  | { status: "failed"; error: Error; origin?: RuntimeDagNode };

/** Resolve the latest graph, including any repair, re-verification and delivery retry.
 * No final answer is visible until a single outcome has been selected. */
async function resolveOutcome(host: WorkflowHost, run: PreparedWorkflow,
  retryDelivery: (node: RuntimeDagNode) => Promise<void>): Promise<Outcome> {
  const { nodeMap, round, taskId, abortSignal } = run;
  let retried = false;
  for (;;) {
    throwIfAborted(abortSignal);
    const failed = unresolvedNodes(nodeMap);
    if (failed.length) {
      const origin = failed.find(n => !n.skipped) ?? failed[0];
      const cause = origin.error ? "。原因：" + origin.error.slice(0, 500) : "";
      const names = failed.map(node => node.title).join("、");
      const connection = failed.length === 1 ? origin.connectionError : undefined;
      return { status: "failed", origin,
        error: connection ?? new Error(`本轮存在未完成节点（${failed.length} 个）：${names}${cause}`) };
    }
    const nodes = [...nodeMap.values()];
    const sections = nodes.flatMap(node => node.inputSections ?? []);
    if (sections.length) {
      const question = assessOutcome({ status: "waiting_input", round, input: { requestId: randomUUID(), round, sections } });
      return question.input ? { status: "waiting_input", input: question.input }
        : { status: "failed", error: new Error(question.error) };
    }
    const decision = await checkDelivery(run, nodes, retried);
    throwIfAborted(abortSignal);
    if (decision.action === "accept") return { status: "completed" };
    if (decision.action === "reject") return { status: "failed", error: new Error(decision.reason) };
    const retry = decision.node;
    retried = true;
    nodeMap.set(retry.id, retry);
    emitNodeStatus(host, taskId, retry, "\n↪ [继续执行] 本轮尚未产生实际改动，将在原权限范围内再尝试一次。\n");
    await retryDelivery(retry);
    throwIfAborted(abortSignal);
    if (retry.status !== "completed" && retry.status !== "failed") {
      return { status: "failed", error: new Error("尝试继续执行后仍未完成，请检查节点错误和权限") };
    }
  }
}

export async function settleWorkflow(host: WorkflowHost, run: PreparedWorkflow,
  retryDelivery: (node: RuntimeDagNode) => Promise<void>) {
  const outcome = await resolveOutcome(host, run, retryDelivery);
  const { taskId, round, abortSignal, delegationAttemptId, nid } = run;
  const nodes = [...run.nodeMap.values()];
  const answer = composeFinalAnswer(nodes);
  let assistantOutput = answer.finalAnswer;
  if (outcome.status === "failed") {
    // A failed evidence check must not publish the model's unsupported success claim.
    assistantOutput = outcome.origin ? assistantOutput || outcome.origin.error || "本轮执行未完成" : outcome.error.message;
  } else if (outcome.status === "completed" && !run.turn.policy.limits.noWrite) {
    const notice = await host.hooks.finalizeDocuments?.(taskId, assistantOutput, abortSignal);
    if (notice) assistantOutput = [assistantOutput, notice].filter(Boolean).join("\n\n");
  }
  const taskRecord = host.services.tasks.getTask(taskId);
  const interactiveTask = !run.coordinatedStep && !taskRecord?.untrustedEvent && !taskRecord?.parentTaskId;
  const followUp = interactiveTask
    ? resolveTurnFollowUp({
        status: outcome.status,
        nodes,
        sourceNodeId: answer.sourceNodeId,
        finalAnswer: assistantOutput,
        generatedWorkflow: run.generated && run.roundRecord?.autoWorkflow === true,
        intent: run.turn.intent
      })
    : undefined;
  throwIfAborted(abortSignal);
  host.hooks.onTurnCompleted?.({
    taskId, signal: abortSignal, round, status: outcome.status, assistantOutput, followUp, sourceNodeId: answer.sourceNodeId,
    input: outcome.status === "waiting_input" ? outcome.input : undefined,
    toolSummary: summarizeToolLedger(nodes.flatMap(n => [...n.previousLedger ?? [], ...n.toolLedger ?? []]))
  });
  if (outcome.status !== "failed") {
    host.hooks.broadcast({
      type: "dag.node_update", taskId, nodeId: nid("summary"), expertId: "system-orchestrator",
      title: "编排汇总", status: "completed",
      outputChunk: outcome.status === "waiting_input" ? "\n等待用户回答。\n" :
        host.hooks.deferFinalAnswer ? "\n正在核对交付结果。\n" : "\n🏁 [任务执行完毕]\n"
    });
  } else if (outcome.origin && !outcome.origin.connectionError) {
    host.hooks.broadcast({
      type: "dag.node_update", taskId, nodeId: nid("orchestrator-failed"),
      expertId: "system-orchestrator", title: "本轮未完成", status: "failed", failure: nodeFailure(outcome.origin),
      outputChunk: "\n❌ [本轮未完成] " + outcome.origin.title + "\n"
    });
  }
  if (!host.hooks.deferFinalAnswer) {
    emitFinalAnswer(host, taskId, round, outcome.status, assistantOutput, answer.sourceNodeId, delegationAttemptId, followUp);
  }
  if (outcome.status === "failed") throw outcome.error;
  if (outcome.status === "waiting_input") return outcome.status;
}
