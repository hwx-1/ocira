import { nodeFailure } from "../dag-failure.js";
import { authenticationDetail, describeTerminalIssue, latestTerminals, operationProblems } from "../operation-evidence.js";
import type { RuntimeDagNode } from "./contracts.js";

/** Produce a separate host-authored partial answer. No failed node text, argv,
 * partial stream, provider exceptions or unverified completion claims. */
export function failureReport(nodes: readonly RuntimeDagNode[], origin: RuntimeDagNode) {
  const done = nodes.filter(n => n.status === "completed" && !n.requestedUserInput);
  const skipped = nodes.filter(n => n.skipped && !n.skippedByUser);
  const writes = nodes.flatMap(n => n.toolLedger ?? []).filter(e => e.workspaceWriteApplied).length;
  const verified = done.filter(n => n.verification).length;
  const terminals = latestTerminals(origin.toolLedger ?? []).reverse();
  // Match the verification gate: an early PATH probe can be superseded by a real passing check.
  const lastPass = origin.isVerificationStep && origin.verificationKind !== "operation"
    ? terminals.findIndex(entry => entry.evidence === "validation-command" && entry.status === "ok")
    : -1;
  const problem = terminals.find((entry, index) =>
    !(entry.terminal.issue === "unavailable" && lastPass >= 0 && index > lastPass) && describeTerminalIssue(entry));
  const summary = nodeFailure(origin).summary;
  const detail = problem && summary !== operationProblems.mismatch && describeTerminalIssue(problem);
  return [
    "**本轮未完成**",
    [...new Set([summary, detail, problem && authenticationDetail(problem.terminal)].filter(Boolean))].join("。") + "。",
    [
      done.length ? "已完成 " + done.length + "/" + nodes.length + " 个步骤" : "",
      verified ? "其中 " + verified + " 项已核验" : "",
      writes ? "已记录 " + writes + " 次文件写入，请核对当前内容" : "",
      skipped.length ? skipped.length + " 个步骤因前置条件未满足而未执行" : ""
    ].filter(Boolean).join("，"),
    problem?.terminal.issue === "authorization" ? "请在本机完成认证后继续，无需在对话中发送密钥。" :
      origin.mayHaveSideEffects ? "继续时先核对已执行的操作，避免重复写入、提交或发送。" : ""
  ].filter(Boolean).join("\n\n");
}

export const READY_TO_RESUME = "已在本机处理，继续核验";
export const REPORT_ONLY = "只汇总已有结果，停止后续操作";

/** Only a concrete, observed prerequisite can pause the workflow. The reply
 * carries no credentials or permission and cannot replace a tool approval. */
export function requestLocalSetup(node: RuntimeDagNode) {
  const terminal = latestTerminals(node.toolLedger ?? []).at(-1)?.terminal;
  if (node.requestedUserInput || terminal?.issue !== "authorization") return;
  const detail = authenticationDetail(terminal);
  const summary = (detail ? detail + "。" : "") + operationProblems.authorization + "。请在本机处理，不要在对话中粘贴密码或令牌。";
  const question = "完成本机配置后要继续核验吗？";
  node.requestedUserInput = true;
  node.waitingForSetup = true;
  node.askedQuestionsText = summary + "\n\n" + question;
  node.inputSections = [{ nodeId: node.id, summary, questions: [
    { question, options: [READY_TO_RESUME, REPORT_ONLY] }
  ] }];
}
