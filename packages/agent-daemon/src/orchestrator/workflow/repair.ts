import { randomUUID } from "node:crypto";
import { DEFAULT_GENERAL_EXPERT_ID } from "@myagent/protocol-sdk";
import type { RuntimeDagNode, WorkflowHost } from "./contracts.js";
import type { WorkflowEdits } from "./revisions.js";
import { GENERAL_ASSISTANT_EXPERT } from "./expert-prompts.js";
import { isTransientModelLinkError } from "./failure-policy.js";
import { isFileBlock } from "../../delivery/decision.js";

export function spawnAutoFixLoop(
  host: Pick<WorkflowHost, "hooks" | "maxFixRetries" | "services">,
  taskId: string,
  failedNode: RuntimeDagNode,
  errorDetail: string,
  nodeMap: Map<string, RuntimeDagNode>,
  edits?: WorkflowEdits
): boolean {
  if (failedNode.toolLedger?.some(entry => entry.fileIssue && isFileBlock(entry.fileIssue))) return false;
  // 禁止对修复节点/复测节点本身再次套娃触发自动修复
  if (failedNode.id.startsWith("fix_") || failedNode.id.startsWith("reverify")) {
    return false;
  }
  // 模型调用 / 鉴权 / 网络 / 配额异常不是代码缺陷，不应派发代码修复节点
  if (!failedNode.isVerificationStep && /(API|401|403|404|429|500|502|503|timeout|ETIMEDOUT|ECONNREFUSED|ENOTFOUND|rate.?limit|quota|unauthorized|model.*not|没有可用模型|未配置模型)/i.test(errorDetail)) {
    return false;
  }
  // 连接被上游重置（ECONNRESET 等）同上：派代码修复节点只会白跑一轮
  if (!failedNode.isVerificationStep && isTransientModelLinkError(errorDetail)) {
    return false;
  }
  if (failedNode.retryCount >= host.maxFixRetries) {
    host.hooks.broadcast({
      type: "dag.node_update",
      taskId,
      nodeId: failedNode.id,
      expertId: failedNode.expertId,
      status: "failed",
      outputChunk: `\n🛑 [自愈终止] 已达到最大自动修复次数 (${host.maxFixRetries} 次)，请人工介入检查。\n`
    });
    return false;
  }

  const originalExpert = failedNode.expertId === DEFAULT_GENERAL_EXPERT_ID
    ? GENERAL_ASSISTANT_EXPERT
    : host.services.experts.getExpert(failedNode.expertId);
  const autoExperts = typeof host.services.experts.listAutoRoutableExperts === "function"
    ? host.services.experts.listAutoRoutableExperts()
    : host.services.experts.listExperts().filter((expert) => expert.invocationMode === "auto");
  const fixCandidates = autoExperts.filter((expert) => host.services.hasCapability(expert, "code"));
  const fixerExpert =
    (originalExpert && host.services.hasCapability(originalExpert, "code") ? originalExpert : undefined)
    ?? host.services.rankExperts(fixCandidates, `修复 ${failedNode.title} ${errorDetail.slice(-1000)}`, 1)[0]?.expert
    ?? fixCandidates[0]
    ?? GENERAL_ASSISTANT_EXPERT;

  const fixNodeId = `fix_${failedNode.id}${randomUUID().slice(0, 4)}`;
  const reverifyNodeId = `reverify${failedNode.id}_${randomUUID().slice(0, 4)}`;

  const fixNode: RuntimeDagNode = {
    id: fixNodeId,
    recoveryStage: "repair",
    title: `修复「${failedNode.title}」`,
    expertId: fixerExpert.id,
    instruction: `定位「${failedNode.title}」未通过的原因，在授权范围内完成修复并交给下一步复测。`,
    repairDiagnostic: errorDetail.slice(-4000),
    dependsOn: [...failedNode.dependsOn],
    isVerificationStep: false,
    status: "pending",
    retryCount: failedNode.retryCount + 1
  };

  const reverifyNode: RuntimeDagNode = {
    id: reverifyNodeId,
    recoveryStage: "retest",
    expertId: failedNode.expertId,
    isVerificationStep: true,
    ...(failedNode.verificationKind && { verificationKind: failedNode.verificationKind }),
    ...(failedNode.requestedCommand && { requestedCommand: failedNode.requestedCommand }),
    instruction: failedNode.instruction,
    title: `复测「${failedNode.title}」`,
    dependsOn: [...failedNode.dependsOn, fixNodeId],
    status: "pending",
    retryCount: failedNode.retryCount + 1
  };

  failedNode.recoveredBy = reverifyNodeId;
  edits?.inherit(failedNode, [fixNode, reverifyNode]);
  nodeMap.set(fixNodeId, fixNode);
  nodeMap.set(reverifyNodeId, reverifyNode);

  // Publish both steps before dispatch. A repair is triggered by (but must
  // never wait for success of) the failed verification. Keep raw errors private.
  for (const node of [fixNode, reverifyNode]) {
    host.hooks.broadcast({
      type: "dag.node_update", taskId, nodeId: node.id, expertId: node.expertId,
      title: node.title, status: "pending", chunkKind: "status", timestamp: Date.now(),
      recovery: { kind: node.recoveryStage, forNode: failedNode.id, dependsOn: node.dependsOn, instruction: node.instruction },
      ...(node === fixNode && { outputChunk: `\n🔄 [触发自动修复闭环] 已动态插入修复节点 (${fixNodeId}) -> 复测节点 (${reverifyNodeId})\n` })
    });
  }
  return true;
}
