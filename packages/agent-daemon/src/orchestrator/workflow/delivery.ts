import { DEFAULT_GENERAL_EXPERT_ID } from "@myagent/protocol-sdk";
import { isWorkspaceWriteTool } from "../../sandbox/workspace-write-path.js";
import { fileIssueMessage, isFileBlock } from "../../delivery/decision.js";
import { assessNoChangeDelivery } from "../output-guards.js";
import { snapshotWorkspace } from "../workspace-evidence.js";
import type { RuntimeDagNode } from "./contracts.js";
import type { PreparedWorkflow } from "./prepare.js";

export type DeliveryDecision =
  | { action: "accept" }
  | { action: "retry"; node: RuntimeDagNode }
  | { action: "reject"; reason: string };

/** Evidence evaluation never publishes events, edits the graph or starts an agent. */
export async function checkDelivery(
  run: PreparedWorkflow, nodes: RuntimeDagNode[], retried: boolean
): Promise<DeliveryDecision> {
  const { evidenceBefore, evidenceRoots, abortSignal, turn } = run;
  const blocked = nodes.flatMap(n => n.toolLedger ?? []).find(r => r.fileIssue && isFileBlock(r.fileIssue));
  if (blocked?.fileIssue) return { action: "reject", reason: fileIssueMessage(blocked.fileIssue) };
  if (!evidenceBefore || turn.policy.limits.noWrite || !nodes.some(n => n.canWriteWorkspace !== false)) {
    return { action: "accept" };
  }
  const after = await snapshotWorkspace(evidenceRoots, abortSignal);
  if (!evidenceBefore.ok || !after.ok) {
    // A large workspace can exceed the snapshot limit. Only an observed applied edit counts.
    const applied = nodes.some(node => node.toolLedger?.some(entry =>
      isWorkspaceWriteTool(entry.toolName) && entry.workspaceWriteApplied === true));
    if (!retried && applied) return { action: "accept" };
    return { action: "reject", reason: retried ? "继续执行后无法核验工作区改动，未将任务标记为完成"
      : "无法核验本轮工作区的文件改动（目录不可读或超过核验上限），未将任务标记为完成。请检查工作区后重试" };
  }
  if (evidenceBefore.digest !== after.digest) return { action: "accept" };
  const verdict = assessNoChangeDelivery(nodes);
  if (verdict.decision === "allow") return { action: "accept" };
  // Only a single retry after observable, read-only work can be safe.
  if (verdict.decision === "retry" && !retried && nodes.every(n => n.toolEventsObservable === true && !n.mayHaveSideEffects)) {
    if (run.hasDeclarations) return { action: "reject", reason: "声明范围内未观察到实际修改，不扩大写入权限重试" };
    // The synthetic delivery retry replays the original request and has no
    // step identity. It cannot safely supersede an edited plan.
    if (run.edits?.hasChanges) return { action: "reject", reason: "步骤已修改，未观察到项目文件变化。请核对执行记录后再继续。" };
    const prior = nodes.map(node => `【${node.title}】${node.output ?? ""}`).join("\n").slice(-8000);
    return { action: "retry", node: {
      id: run.nid("delivery_retry"), title: "继续执行并交付实际修改",
      expertId: run.forcedExpertId ?? nodes[0]?.expertId ?? DEFAULT_GENERAL_EXPERT_ID,
      instruction: `原始任务：${run.userPrompt}\n\n此前的输出：${prior}\n\n` +
        "系统未观察到本轮文件改动。请沿用已查明的事实和已确认的选择，避免重复提问。请实际使用可用工具（优先 fs.editFile / fs.writeFile）" +
        "完成用户要求，不要只输出计划。如果确实需要用户拍板决策，请调用 user.ask。如果需求已满足或缺少权限，请明确给出证据，不得虚报完成。",
      dependsOn: [], isVerificationStep: false, status: "pending", retryCount: 0
    } };
  }
  const reason = verdict.reason === "write-failed"
    ? "文件操作未成功，未检测到本轮工作区的文件改动。请查看该工具的执行记录。"
    : verdict.reason === "false-edit-claim"
      ? "未检测到本轮工作区的文件改动，不能声称已完成文件修改"
      : verdict.reason === "shell-only-no-change"
        ? "本轮仅执行了终端命令而未产生任何工作区文件改动，未将任务标记为完成"
        : verdict.reason === "unexecuted-plan"
          ? "本轮仅输出了修改方案而未实际改写文件，未将任务标记为完成"
          : "未检测到本轮工作区的文件改动，不能仅凭文字标记任务完成。若原代码已满足需求，请提供检查证据并与用户确认";
  return { action: "reject", reason };
}
