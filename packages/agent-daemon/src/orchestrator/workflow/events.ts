import { nodeFailure } from "../dag-failure.js";
import type { ModelRetryEvent, TurnFollowUp } from "@myagent/protocol-sdk";
import type { RuntimeDagNode, WorkflowHost } from "./contracts.js";

/**
 * 下发本轮唯一一份最终答案。
 *
 * 语义（对齐 Codex 终态替换）：只在收口时下发一次，携带完整正文；客户端应「替换」答案区域，
 * 不得把它追加进节点正文（节点自己的流式增量仍走 dag.node_update/chunkKind=text）。
 * 空答案不下发，客户端继续沿用既有回退逻辑，因此老客户端完全不受影响。
 */
export function emitFinalAnswer(host: Pick<WorkflowHost, "hooks" | "services">,
  taskId: string,
  round: number,
  status: "completed" | "failed" | "waiting_input",
  finalAnswer: string,
  sourceNodeId?: string,
  attemptId?: string,
  followUp?: TurnFollowUp
) {
  const content = finalAnswer.trim();
  if (!content) return;
  host.hooks.broadcast({
    type: "task.final_answer",
    ...(attemptId && { attemptId }),
    taskId,
    round,
    status,
    finalAnswer: content,
    ...(followUp ? { followUp } : {}),
    ...(sourceNodeId ? { sourceNodeId } : {}),
    timestamp: Date.now()
  });
}

export function emitNodeStatus(host: Pick<WorkflowHost, "hooks" | "services">, taskId: string, node: RuntimeDagNode, chunk?: string, modelRetry?: ModelRetryEvent) {
  host.services.tasks.upsertDagNode({
    id: `${taskId}:${node.id}`,
    taskId,
    expertId: node.expertId,
    status: node.status,
    outputPayload: node.output ?? node.error
  });

  host.hooks.broadcast({
    type: "dag.node_update",
    taskId,
    nodeId: node.id,
    expertId: node.expertId,
    title: node.title,
    status: node.status,
    chunkKind: "status",
    outputChunk: chunk,
    ...(node.status === "failed" && { failure: nodeFailure(node) }),
    ...(node.skipped && { skipped: true }),
    ...(node.skippedByUser && { skippedByUser: true }),
    ...(node.autoSkipped && { autoSkipped: true }),
    timestamp: Date.now(),
    ...(modelRetry && { modelRetry })
  });
}
