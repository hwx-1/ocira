import type { PlannedDagNode, TaskCheckReceipt } from "@myagent/protocol-sdk";
import { operationVerification } from "../intent/terminal-request.js";
import { staticVerificationOnly } from "../intent/verification.js";
import { isWorkspaceWriteTool } from "../sandbox/workspace-write-path.js";
import type { ToolLedgerEntry } from "./dependency-handoff.js";
import { describeTerminalIssue, evaluateOperation, latestTerminals, operationProblems, requestedCommandSettled,
  type TerminalObservation } from "./operation-evidence.js";

/** These messages cross the event boundary. Never embed argv, file contents
 * or the provider's error body in a public verification failure. */
export const verificationProblems = {
  missing: "没有观察到通过的检查命令，本步尚未执行要求的测试或构建",
  readOnly: "没有观察到通过的检查命令，当前步骤没有终端执行权限",
  onlyRead: "本步仅读取了源码，尚未运行要求的测试或构建",
  unmatched: "已运行终端命令，但未取得可核实的检查退出码，请单独运行要求的检查",
  static: "静态核查缺少源码或有效差异，请读取相关文件后复核",
  findings: "静态核查未通过，请查看本步列出的问题",
  stale: "检查后文件已变化，需针对最新内容重新检查",
  snapshot: "无法核对检查结果与当前文件版本，请复核工作区和检查记录",
  target: "尚无与目标匹配的检查命令回执"
} as const;

/** A workspace snapshot can invalidate an observed command, never supply
 * one. Join only keys actually seen by the node or a direct dependency. */
function projectChecks(checks?: readonly TaskCheckReceipt[]) {
  const historical = new Set<string>();
  const current = new Map<string, TaskCheckReceipt[]>();
  for (const check of checks ?? []) {
    if (check.superseded) historical.add(check.key);
    else {
      const rows = current.get(check.key) ?? [];
      rows.push(check);
      current.set(check.key, rows);
    }
  }
  const active = (entry: ToolLedgerEntry) => entry.evidence === "validation-command" &&
    (!entry.checkKey || !historical.has(entry.checkKey) || current.has(entry.checkKey));
  function problem(entries: readonly ToolLedgerEntry[], inherited = false) {
    for (const entry of entries) {
      if (entry.status !== "ok") continue;
      const rows = entry.checkKey ? current.get(entry.checkKey) : undefined;
      if (!rows) {
        if (inherited && checks) return verificationProblems.snapshot;
        continue;
      }
      for (const row of rows) {
        if (row.status === "pending") return operationProblems.pending;
        if (row.status === "stale") return verificationProblems.stale;
        if (row.status === "failed") return "验证命令失败";
        // A standalone exit still proves that the command ran. It cannot
        // attest the bytes read by a separate verifier if hashing failed.
        if (row.status === "blocked" && (inherited || !row.unhashedPass)) return verificationProblems.snapshot;
      }
    }
  }
  function inherited(entries: readonly ToolLedgerEntry[]) {
    const relevant = entries.filter(active);
    const latest = new Map(relevant.map(entry => [entry.checkKey ?? entry.target, entry]));
    if (!latest.size) return;
    if (latestTerminals(relevant).some(entry => entry.status === "pending")) {
      return { passed: false, reason: operationProblems.pending };
    }
    if ([...latest.values()].some(entry => entry.status !== "ok")) return;
    const reason = problem(relevant, true);
    return { passed: !reason, reason };
  }
  return { active, problem, inherited };
}

const STATUS_LINE = /^(?:\s*(?:\*\*)?)\[(VERIFY_PASSED|VERIFY_FAILED)\](?:\*\*)?(?:$|[\s:：])/u;

export function extractVerificationMarker(result: string): "VERIFY_PASSED" | "VERIFY_FAILED" | undefined {
  let fenced = false;
  let found: "VERIFY_PASSED" | "VERIFY_FAILED" | undefined;
  for (const rawLine of result.replace(/\r\n?/gu, "\n").split("\n")) {
    const trimmed = rawLine.trim();
    if (/^```/u.test(trimmed)) {
      fenced = !fenced;
      continue;
    }
    if (fenced || !trimmed) continue;
    const match = STATUS_LINE.exec(trimmed);
    if (match) found = match[1] as "VERIFY_PASSED" | "VERIFY_FAILED";
  }
  return found;
}

/** Evidence gates command-based verification but never asserts the test suite is exhaustive. */
export function assessVerification(
  result: string,
  instruction: string,
  entries: readonly ToolLedgerEntry[],
  options?: { checks?: readonly TaskCheckReceipt[]; upstreamChecks?: readonly ToolLedgerEntry[]; kind?: PlannedDagNode["verificationKind"]; requestedCommand?: string;
    terminalAvailable?: boolean; nativeReady?: TerminalObservation }
): {
  passed: boolean; evidence?: "command" | "static" | "operation"; recoverableFailure?: boolean; reason?: string;
} {
  const marker = extractVerificationMarker(result);
  let lastDeniedWrite = -1;
  let correctedWrite = -1;
  let lastWrite = -1;
  for (const [index, entry] of entries.entries()) {
    if (entry.workspaceWriteApplied) lastWrite = index;
    if (entry.workspaceWritePathDenied) {
      lastDeniedWrite = index;
      correctedWrite = -1;
    } else if (lastDeniedWrite >= 0 && entry.workspaceWriteApplied) {
      correctedWrite = index;
    }
  }
  if (lastDeniedWrite >= 0 && correctedWrite < 0) {
    return {
      passed: false,
      reason: "验证文件写入被工作区路径限制拒绝。若任务允许，改用本节点允许的工作区内相对路径并重新验证",
      recoverableFailure: false
    };
  }
  if (options?.kind !== "static" && operationVerification(instruction, options?.kind)) {
    const reason = evaluateOperation(entries.slice(correctedWrite + 1), instruction, marker, options?.requestedCommand, options?.nativeReady);
    if (reason) return { passed: false, reason, recoverableFailure: false };
    return { passed: true, evidence: "operation" };
  }
  // Respect the same final-revision projection at the node and task boundary.
  // A pending dispatch remains outstanding until its own terminal observation.
  const projection = projectChecks(options?.checks);
  const activeCheck = projection.active;
  const checks = entries.filter(activeCheck);
  // Each background dispatch has its own identity. A second launch of the
  // same command cannot supply the missing exit status of the first.
  if (latestTerminals(checks).some(entry => entry.status === "pending")) {
    return { passed: false, reason: operationProblems.pending, recoverableFailure: false };
  }
  const checksAfterCorrection = lastWrite < 0 ? checks : entries.slice(lastWrite + 1)
    .filter(activeCheck);
  const checkedAfterCorrection = checksAfterCorrection.some((entry) => entry.status === "ok");
  if (correctedWrite >= 0 && checksAfterCorrection.length === 0) {
    return { passed: false, reason: "已改用工作区内路径写入验证文件，但未观察到写入后的验证命令", recoverableFailure: false };
  }
  const indexedChecks = checks.map((entry, idx) => ({ entry, idx }));
  const latestChecks = new Map(indexedChecks.map((item) => [item.entry.checkKey ?? item.entry.target, item]));
  const lastPassedIdx = indexedChecks.reduce((max, item) => (item.entry.status === "ok" ? Math.max(max, item.idx) : max), -1);
  // A failed check must have the same meaning whether the model supplied the
  // right marker or not. Include a real pending/blocked reason before asking
  // for more evidence. Never rerun a check which may still be running.
  const unresolved = [...latestChecks.values()].filter(({ entry, idx }) =>
    entry.status === "pending" || entry.status === "error" && !entry.executionBlocked ||
    (entry.status === "rejected" || entry.executionBlocked) && idx > lastPassedIdx);
  if (unresolved.length) {
    const hadFailures = unresolved.some(({ entry }) => entry.status === "error" && !entry.executionBlocked);
    const outstanding = unresolved.some(({ entry }) => entry.status === "pending" || entry.status === "rejected" || entry.executionBlocked);
    const failure = unresolved.find(({ entry }) => entry.status === "pending")?.entry ??
      unresolved.find(({ entry }) => entry.terminal?.issue)?.entry ?? unresolved.at(-1)?.entry;
    return {
      passed: false,
      reason: failure?.terminal?.issue || failure?.status === "pending" ? describeTerminalIssue(failure)
        : hadFailures ? "验证命令失败" : operationProblems.rejected,
      recoverableFailure: marker !== "VERIFY_PASSED" && hadFailures && !outstanding && !failure?.terminal?.issue &&
        checksAfterCorrection.some(entry => entry.status === "error" && !entry.executionBlocked)
    };
  }
  const problem = projection.problem(checksAfterCorrection);
  if (problem) return { passed: false, reason: problem, recoverableFailure: false };
  if (options?.requestedCommand && !requestedCommandSettled(checksAfterCorrection.filter(entry => entry.status === "ok"), options.requestedCommand)) {
    return { passed: false, reason: verificationProblems.target, recoverableFailure: false };
  }
  const staticOnly = staticVerificationOnly(instruction, options?.kind);
  const lastRead = entries.reduce((last, e, i) => e.evidence === "source-read" && e.status === "ok" ? i : last, -1);
  const inspected = lastRead >= 0;
  if (marker === "VERIFY_FAILED") {
    const observed = latestTerminals(entries).reverse().find(entry => describeTerminalIssue(entry));
    const reason = observed ? describeTerminalIssue(observed) : !staticOnly ? operationProblems.failed :
      inspected ? verificationProblems.findings : verificationProblems.static;
    return { passed: false, reason, recoverableFailure: false };
  }
  if (!staticOnly && checkedAfterCorrection && (marker === "VERIFY_PASSED" ||
      checksAfterCorrection.some(entry => entry.status === "ok" && entry.terminal?.exitCode === 0))) {
    return { passed: true, evidence: "command" };
  }
  // A source review is evidence only for a static objective. A separate
  // verification step may inherit direct-dependency checks that are still
  // verified on the current final revision, without redundantly reading files.
  const cleanForReview = latestChecks.size === 0 && lastWrite < 0 &&
    !entries.some((e, i) => isWorkspaceWriteTool(e.toolName) || e.terminal && !e.readOnlyProbe ||
      e.status !== "ok" && !(e.missingSource && i < lastRead));
  const review = inspected && cleanForReview;
  if (staticOnly) {
    return review && result.trim()
      ? { passed: true, evidence: "static" }
      : { passed: false, reason: verificationProblems.static };
  }
  if (cleanForReview && result.trim() && options?.upstreamChecks?.length) {
    const inherited = projection.inherited(options.upstreamChecks);
    if (inherited?.passed) return { passed: true, evidence: "command" };
    if (inherited?.reason) return { passed: false, reason: inherited.reason };
  }
  const terminals = latestTerminals(entries);
  const reason = lastWrite >= 0 && checks.length ? verificationProblems.stale :
    options?.terminalAvailable === false ? verificationProblems.readOnly :
    terminals.length ? describeTerminalIssue(terminals.at(-1)!) ?? verificationProblems.unmatched :
    inspected ? verificationProblems.onlyRead : verificationProblems.missing;
  return { passed: false, reason };
}
