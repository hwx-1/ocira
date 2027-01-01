import { nodeFailure } from "../dag-failure.js";
import type { PlannedDagNode } from "@myagent/protocol-sdk";
import { authenticationDetail, commandKey, describeTerminalIssue, latestTerminals, operationProblems, operationReceipts } from "../operation-evidence.js";
import type { RuntimeDagNode } from "./contracts.js";

/** A planner may separate reading, interpreting and summarizing the same
 * terminal receipt. All dependents must be reports of that one probe.
 * Never substitute a diagnostic for an installation, repair or deployment. */
export function diagnosticProbe(prompt: string, nodes: PlannedDagNode[], requested: ReadonlyMap<string, string>) {
  if (requested.size !== 1 ||
      !/(?:或|或者|若|如遇|如果|确认|查明).{0,12}(?:阻塞|受阻|阻断|故障|失败原因)|\bor (?:a )?blocker\b/iu.test(prompt) ||
      !/(?:诊断|排查|汇总|分析|说明|报告|给出建议|\b(?:report|diagnos\w*)\b)/iu.test(prompt) ||
      /修复|修改|写入|提交|部署|发布|重装|重启服务|(?:请|执行|运行|完成|继续|帮我)安装|\b(?:install|deploy|publish|commit|update|fix|write|restart)\b/iu.test(prompt) ||
      (prompt.match(/(?:运行|执行|调用)\s*(?:命令|脚本)?\s*[:：]?\s*\x60?[a-zA-Z_./]|\b(?:run|execute)\s+\S/giu)?.length ?? 0) > 1) return;
  const probe = nodes.find(n => requested.has(n.id));
  if (!probe || probe.verificationKind !== "operation" || probe.dependsOn.length || probe.writePaths?.length) return;
  const reports = nodes.filter(n => n !== probe);
  // validateDagDependencies has already rejected cycles and unknown edges.
  // The probe must be the sole root, even when reports depend on one another.
  for (const report of reports) {
    if (!report.dependsOn.length || report.writePaths?.length || report.verificationKind === "code" ||
        !/^(?:汇总|整理|分析|归纳|报告|交付|说明|输出|总结|解读|生成.{0,20}(?:诊断|汇总|结论|建议)|\b(?:summarize|report|analyze)\b)/iu.test(report.title.trim())) return;
    // A suggested action for the user ("是否需要用户在本机进行干预（如重启服务）")
    // is not a command assigned to the reporter. Preserve verbs outside the
    // example and never remove a distinct request from the original prompt.
    const instruction = (report.title + "\n" + report.instruction)
      .replace(/(?:建议|处理步骤|操作清单|用户(?:在本机|手动|自行)?(?:进行)?(?:干预|操作|处理))\s*[（(](?:如|例如|比如)[^()（）\n]{1,100}[）)]/gu, "");
    if (/(?:运行|执行|调用)\s*(?:(?:现有|新的?|其他|项目|服务|验证|检查|终端|提交)){0,3}(?:命令|工具|脚本|测试|[a-z]|[./]+[\w-])|(?:修改|写入|保存|创建|新增|生成|交付).{0,20}(?:文件|\.md\b|\.json\b)|重启服务|部署|提交代码|\b(?:run|execute|build|test|write|commit|deploy)\b/iu.test(instruction)) return;
  }
  return { probe, reports };
}

export function confirmedAuthReport(node: RuntimeDagNode): string | undefined {
  if (!node.diagnoseAuth || !node.requestedCommand || node.requestedUserInput || node.pendingEffects?.size ||
      node.steered || node.toolEventsObservable !== true) return;
  const receipts = latestTerminals(node.toolLedger ?? []);
  const failure = receipts.find(e => e.status === "error" && e.terminal.issue === "authorization" &&
    e.terminal.attempted === commandKey(node.requestedCommand!) &&
    e.terminal.exitCode !== undefined && e.terminal.exitCode > 0 && e.terminal.httpStatus);
  if (!failure || receipts.some(e => e !== failure && !e.terminal.shellRetry)) return;
  const detail = authenticationDetail(failure.terminal);
  return [
    "**已确认访问受阻**",
    `检查命令返回 ${detail}，退出码为 ${failure.terminal.exitCode}。当前结果无法证明安装完成或服务可用。`,
    "请在本机核对目标地址、登录状态和当前账号的访问权限。确认配置生效后再运行检查。无需在对话中发送密码或令牌。"
  ].join("\n\n");
}

/** Produce a separate host-authored partial answer. No failed node text, argv,
 * partial stream, provider exceptions or unverified completion claims. */
export function failureReport(nodes: readonly RuntimeDagNode[], origin: RuntimeDagNode) {
  const done = nodes.filter(n => n.status === "completed" && !n.requestedUserInput);
  const skipped = nodes.filter(n => n.skipped && !n.skippedByUser);
  const writes = nodes.flatMap(n => n.toolLedger ?? []).filter(e => e.workspaceWriteApplied).length;
  const verified = done.filter(n => n.verification).length;
  const terminals = (origin.verificationKind === "operation"
    ? operationReceipts(origin.toolLedger ?? [], origin.requestedCommand ?? origin.environmentSetup?.command)
    : latestTerminals(origin.toolLedger ?? [])).reverse();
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

/** Asking never changes the policy. On resume the sandbox and every tool
 * approval are evaluated again, before any file is touched. */
export function requestWriteSetup(node: RuntimeDagNode) {
  const summary = "当前沙箱或审批策略不允许写入指定文件，本轮尚未修改文件。请在本机核对该项目的写入范围和审批设置。";
  const question = "核对写入权限后继续本步吗？";
  node.requestedUserInput = true;
  node.waitingForSetup = true;
  node.setupIssue = "permission";
  node.askedQuestionsText = summary + "\n\n" + question;
  node.inputSections = [{ nodeId: node.id, summary, questions: [{ question, options: [READY_TO_RESUME, REPORT_ONLY] }] }];
}

/** Only a concrete, observed prerequisite can pause the workflow. The reply
 * carries no credentials or permission and cannot replace a tool approval. */
export function requestLocalSetup(node: RuntimeDagNode) {
  if (node.requestedUserInput) return;
  const receipts = node.verificationKind === "operation"
    ? operationReceipts(node.toolLedger ?? [], node.requestedCommand ?? node.environmentSetup?.command)
    : latestTerminals(node.toolLedger ?? []);
  if (receipts.some(entry => entry.status === "pending") || node.pendingEffects?.size) return;
  // A parallel status check finishing last cannot clear a registry 401.
  // A successful retry of that very command has already replaced the failure.
  const terminal = receipts.reverse().find(entry => entry.terminal.issue === "authorization")?.terminal;
  if (!terminal) return;
  const detail = authenticationDetail(terminal);
  const summary = (detail ? detail + "。" : "") + operationProblems.authorization + "。请在本机处理，不要在对话中粘贴密码或令牌。";
  const question = "完成本机配置后要继续核验吗？";
  node.requestedUserInput = true;
  node.waitingForSetup = true;
  node.setupIssue = "authorization";
  node.askedQuestionsText = summary + "\n\n" + question;
  node.inputSections = [{ nodeId: node.id, summary, questions: [
    { question, options: [READY_TO_RESUME, REPORT_ONLY] }
  ] }];
}
