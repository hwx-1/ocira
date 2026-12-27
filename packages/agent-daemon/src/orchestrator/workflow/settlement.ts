import { randomUUID } from "node:crypto";
import { DEFAULT_GENERAL_EXPERT_ID, type TaskInput } from "@myagent/protocol-sdk";
import { assessNoChangeDelivery } from "../output-guards.js";
import type { ToolLedgerEntry } from "../dependency-handoff.js";
import { nodeFailure, unresolvedNodes } from "../dag-failure.js";
import { composeFinalAnswer } from "../final-answer.js";
import { snapshotWorkspace } from "../workspace-evidence.js";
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
    } else if (name === "fs.editFile" || name === "fs.writeFile") {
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

export async function settleWorkflow(host: WorkflowHost, run: PreparedWorkflow,
  retryDelivery: (node: RuntimeDagNode) => Promise<void>) {
  const { taskId, round, nodeMap, delegationAttemptId, nid, abortSignal, hasDeclarations, userPrompt,
    forcedExpertId, evidenceRoots, evidenceBefore, turn } = run;
  const { intent } = turn;
  // Any unrecovered failure means the requested workflow did not complete.
  // A successful repair counts only when its explicit re-verification succeeded.
  const workNodes = Array.from(nodeMap.values());
  const pendingInput = (): TaskInput | undefined => {
    const sections = workNodes.flatMap(node => node.inputSections ?? []);
    return sections.length ? { requestId: randomUUID(), round, sections } : undefined;
  };
  const collectTurnRecord = () => {
    // 用户只看到一份收口答案：取「收口节点」最后一步的正文并清洗编排元信息，
    // 不再把所有节点 output 拼接给用户（过程仍在节点时间线里可查）。
    const answer = composeFinalAnswer(workNodes);
    const ledger = workNodes.flatMap((n) => n.toolLedger ?? []);
    return {
      assistantOutput: answer.finalAnswer,
      finalAnswerNodeId: answer.sourceNodeId,
      toolSummary: summarizeToolLedger(ledger)
    };
  };
  const failed = unresolvedNodes(nodeMap);
  if (failed.length > 0) {
    const rec = collectTurnRecord();
    const origin = failed.find(n => !n.skipped) ?? failed[0];
    const cause = origin.error;
    const failureAnswer = rec.assistantOutput || (cause ? `执行失败：${cause}` : "本轮执行未完成");
    host.hooks.onTurnCompleted?.({
      taskId, signal: abortSignal,
      round,
      status: "failed",
      assistantOutput: failureAnswer,
      toolSummary: rec.toolSummary
    });
    const connectionError = failed.length === 1 ? failed[0].connectionError : undefined;
    if (!connectionError) {
      host.hooks.broadcast({
        type: "dag.node_update", taskId, nodeId: nid("orchestrator-failed"),
        expertId: "system-orchestrator", title: "本轮未完成", status: "failed", failure: nodeFailure(origin),
        outputChunk: `\n❌ [本轮未完成] ${failed.length} 个节点失败或被跳过：${failed.map((n) => n.title).join("、")}\n`
      });
    }
    emitFinalAnswer(host, taskId, round, "failed", failureAnswer, rec.finalAnswerNodeId, delegationAttemptId);
    if (connectionError) throw connectionError;
    throw new Error(`本轮存在未完成节点（${failed.length} 个）：${failed.map((n) => n.title).join("、")}${cause ? "。原因：" + cause.slice(0, 500) : ""}`);
  }

  const waitingForUser = intent === "clarify" || workNodes.some((node) => node.requestedUserInput === true);
  const hasWriteCapableNode = workNodes.some((node) => node.canWriteWorkspace !== false);
  if (evidenceBefore && !waitingForUser && hasWriteCapableNode) {
    let evidenceAfter = await snapshotWorkspace(evidenceRoots, abortSignal);
    const ledgerHadAppliedEdit = workNodes.some((n) =>
      (n.toolLedger ?? []).some((e) => {
        const normalized = e.toolName.replaceAll("_", ".");
        return (normalized === "fs.editFile" || normalized === "fs.writeFile") && e.workspaceWriteApplied === true;
      })
    );
    if (!evidenceBefore.ok || !evidenceAfter.ok) {
      // 大型仓库超过 20,000 文件或 256 MiB 核验上限时，若已观察到真实写入工具执行成功，允许放行而非误报失败。
      if (!ledgerHadAppliedEdit) {
        throw new Error("无法核验本轮工作区的文件改动（目录不可读或超过核验上限），未将任务标记为完成；请检查工作区后重试");
      }
    } else if (evidenceBefore.digest === evidenceAfter.digest) {
      let noChangeVerdict = assessNoChangeDelivery(workNodes);
      if (noChangeVerdict.decision === "retry" && workNodes.every((node) => node.toolEventsObservable === true && !node.mayHaveSideEffects)) {
        if (hasDeclarations) throw new Error("声明范围内未观察到实际修改，不扩大写入权限重试");
        // Allow one delivery attempt after known local reads. Shell, writes, plugins and opaque CLI calls are never replayed.
        const priorOutput = workNodes.map((node) => `【${node.title}】${node.output ?? ""}`).join("\n").slice(-8000);
        const retry: RuntimeDagNode = {
          id: nid("delivery_retry"), title: "继续执行并交付实际修改", expertId: forcedExpertId ?? workNodes[0]?.expertId ?? DEFAULT_GENERAL_EXPERT_ID,
          instruction: `原始任务：${userPrompt}\n\n此前的输出：${priorOutput}\n\n系统未观察到本轮文件改动。请沿用已查明的事实和已确认的选择，避免重复提问。请实际使用可用工具（优先 fs.editFile / fs.writeFile）完成用户要求，不要只输出计划。如果确实需要用户拍板决策，请调用 user.ask；如果需求已满足或缺少权限，请明确给出证据，不得虚报完成。`,
          dependsOn: [], isVerificationStep: false, status: "pending", retryCount: 0
        };
        nodeMap.set(retry.id, retry);
        workNodes.push(retry);
        emitNodeStatus(host, taskId, retry, "\n↪ [继续执行] 本轮尚未产生实际改动，将在原权限范围内再尝试一次。\n");
        await retryDelivery(retry);
        throwIfAborted(abortSignal);
        if (retry.status !== "completed") throw new Error("尝试继续执行后仍未完成，请检查节点错误和权限");
        if (retry.requestedUserInput) {
          const rec = collectTurnRecord();
          host.hooks.onTurnCompleted?.({ taskId, round, signal: abortSignal, status: "waiting_input", input: pendingInput(), assistantOutput: rec.assistantOutput, toolSummary: rec.toolSummary });
          host.hooks.broadcast({
            type: "dag.node_update",
            taskId,
            nodeId: nid("summary"),
            expertId: "system-orchestrator",
            title: "编排汇总",
            status: "completed",
            outputChunk: "\n等待用户回答。\n"
          });
          emitFinalAnswer(host, taskId, round, "waiting_input", rec.assistantOutput, rec.finalAnswerNodeId, delegationAttemptId);
          return "waiting_input" as const;
        }
        evidenceAfter = await snapshotWorkspace(evidenceRoots, abortSignal);
        if (!evidenceAfter.ok) throw new Error("继续执行后无法核验工作区改动，未将任务标记为完成");
        noChangeVerdict = assessNoChangeDelivery(workNodes);
      }
      if (evidenceBefore.digest === evidenceAfter.digest && noChangeVerdict.decision !== "allow") {
        const detail = noChangeVerdict.reason === "write-failed"
          ? "写入工具执行失败或被拒绝，且未检测到本轮工作区的文件改动"
          : noChangeVerdict.reason === "false-edit-claim"
            ? "未检测到本轮工作区的文件改动，不能声称已完成文件修改"
            : "未检测到本轮工作区的文件改动，不能仅凭文字标记任务完成；若原代码已满足需求，请提供检查证据并与用户确认";
        throw new Error(detail);
      }
    }
  }
  const finalRecord = collectTurnRecord();
  if (!waitingForUser && !turn.limits.noWrite) {
    const notice = await host.hooks.finalizeDocuments?.(taskId, finalRecord.assistantOutput, abortSignal);
    throwIfAborted(abortSignal);
    if (notice) finalRecord.assistantOutput = [finalRecord.assistantOutput, notice].filter(Boolean).join("\n\n");
  }
  host.hooks.onTurnCompleted?.({
    taskId, signal: abortSignal,
    round,
    status: waitingForUser ? "waiting_input" : "completed",
    input: waitingForUser ? pendingInput() : undefined,
    assistantOutput: finalRecord.assistantOutput,
    toolSummary: finalRecord.toolSummary
  });
  host.hooks.broadcast({
    type: "dag.node_update",
    taskId,
    nodeId: nid("summary"),
    expertId: "system-orchestrator",
    title: "编排汇总",
    status: "completed",
    outputChunk: waitingForUser ? "\n等待用户回答。\n" : "\n🏁 [任务执行完毕]\n"
  });
  // 时序：流式增量 →（节点状态横幅）→ 唯一一份最终答案 → 终态事件（task.finished）。
  emitFinalAnswer(host,
    taskId,
    round,
    waitingForUser ? "waiting_input" : "completed",
    finalRecord.assistantOutput,
    finalRecord.finalAnswerNodeId,
    delegationAttemptId
  );
  if (waitingForUser) return "waiting_input" as const;
}
