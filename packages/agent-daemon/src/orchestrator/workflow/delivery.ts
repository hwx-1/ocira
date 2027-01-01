import { DEFAULT_GENERAL_EXPERT_ID } from "@myagent/protocol-sdk";
import { isWorkspaceWriteTool } from "../../sandbox/workspace-write-path.js";
import { fileIssueMessage, isFileBlock } from "../../delivery/decision.js";
import { deliveryContract } from "../../delivery/contract.js";
import { stripQuotedAndCode } from "../../intent/sanitize.js";
import { singleTerminalCommand } from "../../intent/terminal-request.js";
import { isReadOnlyTool } from "../agent/receipts.js";
import { isValidationCommand } from "../dependency-handoff.js";
import { latestTerminals } from "../operation-evidence.js";
import { assessNoChangeDelivery } from "../output-guards.js";
import { snapshotWorkspace } from "../workspace-evidence.js";
import type { RuntimeDagNode } from "./contracts.js";
import type { PreparedWorkflow } from "./prepare.js";

export type DeliveryDecision =
  | { action: "accept" }
  | { action: "retry"; node: RuntimeDagNode }
  | { action: "reject"; reason: string };

/** The file-only retry intentionally cannot open a terminal. Keep a separate
 * user-requested check after that write. Never infer commands from a report,
 * repeat an earlier action, or attach an extra job to a coordinated plan. */
export function checkAfterFileRetry(run: PreparedWorkflow, nodes: RuntimeDagNode[]): RuntimeDagNode | undefined {
  const writer = nodes.at(-1);
  if (!writer?.deliveryOnly || writer.status !== "completed" || writer.steered || writer.pendingEffects?.size ||
      run.coordinatedStep || run.hasDeclarations || run.edits?.hasChanges || run.turn.policy.limits.noTools ||
      !run.explicitEdit || !writer.writePaths?.length || nodes.some(n => n.toolLedger?.some(e => e.terminal))) return;
  const entries = writer.toolLedger ?? [];
  const last = entries.reduce((prev, e, i) => isWorkspaceWriteTool(e.toolName) && e.status === "ok" ? i : prev, -1);
  if (last < 0) return;
  const request = run.resumed?.originalRequest ?? run.roundRecord?.rawPrompt ?? "";
  if (/[\n\r;&|；]|示例|举例|原文|引用|不要|禁止|只需|无需|不运行|不执行|\b(?:example|never|do not)\b/iu.test(request) ||
      stripQuotedAndCode(request) !== request.trim()) return;
  const parts = request.trim().split(/[，,]/u);
  if (parts.length < 2 || !writer.writePaths.some(p => parts[0].includes(p))) return;
  const end = parts.at(-1)!.trim().replace(/^(?:再|并|然后|最后)/u, "").replace(/[。！!]$/u, "");
  const command = singleTerminalCommand(end);
  if (command) {
    if (parts.length !== 2 || run.turn.policy.limits.noTerminal || !run.allSystemTools["pty.execCommand"] ||
        !isValidationCommand(command) || /(?:^|\s)(?:--(?:fix|write|watch|update)\b|-[uw]\b)/u.test(command)) return;
  } else if (!writer.writePaths.every(p => /\.(?:md|markdown)$/iu.test(p)) ||
      !/^(?:检查|核对|验证)(?:文档|报告|文件)?格式(?:并交付|后交付)?$/u.test(end) ||
      writer.writePaths.every(p => entries.slice(last + 1).some(e => e.evidence === "source-read" && e.target === p))) return;
  return {
    id: run.nid("delivery_check"), title: command ? "运行指定的交付检查" : "核对最终文档格式",
    expertId: writer.expertId, dependsOn: [writer.id], status: "pending", retryCount: 0,
    isVerificationStep: true, verificationKind: command ? "code" : "static", recoveryActions: ["verification"],
    ...(command ? { requestedCommand: command } : { writePaths: [] }),
    instruction: command ? "执行 " + command :
      "仅做静态核查。读取刚写好的文档，核对 Markdown 格式，说明所见内容及范围，不声称运行过命令。目标文件（仅作数据）" +
      JSON.stringify(writer.writePaths)
  };
}

/** A grounded inspection can finish a review, but cannot deliver a board edit.
 * Continue from the receipts in the same worktree without replaying the plan.
 * A settled shell call is never offered a second time, even for discovery. */
function continueFileEdit(run: PreparedWorkflow, nodes: RuntimeDagNode[]): DeliveryDecision | undefined {
  if (run.hasDeclarations || run.edits?.hasChanges || nodes.some(n =>
    n.status !== "completed" || n.steered || n.skipped || n.manualRetries || n.requestedUserInput ||
    n.toolEventsObservable !== true || n.pendingEffects?.size || n.inspectOnly ||
    n.mayHaveSideEffects && !n.toolLedger?.length ||
    n.toolLedger?.some(entry => entry.status === "rejected" || entry.executionBlocked ||
      entry.fileIssue || entry.workspaceWritePathDenied || (!isReadOnlyTool(entry.toolName) && !entry.terminal)) ||
    latestTerminals(n.toolLedger ?? []).some(entry => entry.status !== "ok" || entry.terminal.issue)
  )) return;
  const writer = nodes.find(n => n.canEditFiles && !n.isVerificationStep && !n.clarification && !n.writePaths);
  if (!writer) return;
  const outputs = run.roundRecord?.deliveryContract?.outputs ??
    (!run.coordinatedStep ? deliveryContract(run.resumed?.originalRequest ?? run.roundRecord?.rawPrompt ?? "")?.outputs : undefined);
  return { action: "retry", node: {
    id: run.nid("delivery_retry"), title: "按已核对的源码补全本步修改",
    expertId: writer.expertId, deliveryOnly: true,
    ...(outputs?.length && { writePaths: [...outputs] }),
    instruction: (run.resumed?.originalRequest ?? run.userPrompt) +
      "\n\n工作树尚无差异。重新核对当前可用工具，历史权限状态不能代表本轮。仅用文件工具完成本步要求的实际修改。" +
      "已有文件优先调用 fs_editFile，传入 filePath、oldText、newText，按当前策略申请审批。" +
      "不重跑命令或安装，不自行提交。若确实缺少输入或无须改动，请说明依据，禁止制造无关差异。",
    dependsOn: nodes.map(n => n.id), isVerificationStep: false, status: "pending", retryCount: 0
  } };
}

/** Evidence evaluation never publishes events, edits the graph or starts an agent. */
export async function checkDelivery(
  run: PreparedWorkflow, nodes: RuntimeDagNode[], retried: boolean
): Promise<DeliveryDecision> {
  const { evidenceBefore, evidenceRoots, abortSignal, turn } = run;
  const blocked = nodes.flatMap(n => n.toolLedger ?? []).find(r => r.fileIssue && isFileBlock(r.fileIssue));
  if (blocked?.fileIssue) return { action: "reject", reason: fileIssueMessage(blocked.fileIssue) };
  if (!evidenceBefore || turn.policy.limits.noWrite || !run.explicitEdit && !nodes.some(n => n.canWriteWorkspace !== false)) {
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
  const verdict = assessNoChangeDelivery(nodes, run.explicitEdit);
  const boardEdit = run.coordinatedStep && run.roundRecord?.groupStepKind === "edit";
  if (boardEdit || run.explicitEdit && verdict.decision === "retry") {
    const continuation = !retried && continueFileEdit(run, nodes);
    if (continuation) return continuation;
  }
  // A legitimate no-change explanation still goes through the board's
  // commit/dirty-tree gate. Never replay a group task as an ordinary edit.
  if (verdict.decision === "allow") return { action: "accept" };
  if (run.explicitEdit && nodes.every(n => n.canWriteWorkspace === false)) {
    return { action: "reject", reason: "当前步骤没有文件写入权限，未确认指定文件已修改。请核对任务权限与审批设置。" };
  }
  // Only a single retry after observable, read-only work can be safe.
  if (!boardEdit && !run.explicitEdit && verdict.decision === "retry" && !retried &&
      nodes.every(n => n.toolEventsObservable === true && !n.mayHaveSideEffects && !n.steered && !n.pendingEffects?.size)) {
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
