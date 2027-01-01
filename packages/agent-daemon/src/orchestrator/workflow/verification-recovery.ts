import type { CoreTool } from "ai";
import { freshSessionCondition, singleTerminalCommand, standaloneNodeProbe } from "../../intent/terminal-request.js";
import { analyzeValidationCommand } from "../../terminal/validation-command.js";
import { isReadOnlyTool } from "../agent/receipts.js";
import { staticVerificationOnly } from "../../intent/verification.js";
import type { assessVerification } from "../verification-evidence.js";
import {
  independentVersionQuery, latestTerminals, nodeSessionMode, observedNodeVersion, operationProblems, requestedCommandSettled,
  sessionVersionResult, sessionVersionTarget
} from "../operation-evidence.js";
import type { RuntimeDagNode } from "./contracts.js";

function isolatedOperation(node: RuntimeDagNode, edited: boolean) {
  if (edited || node.verificationKind !== "operation" || !node.isVerificationStep || node.toolEventsObservable !== true ||
      node.pendingEffects?.size || node.steered || node.inspectOnly || node.executionStop || node.requestedUserInput) return;
  const ledger = node.toolLedger ?? [];
  if (ledger.some(e => e.fileIssue || e.workspaceWriteApplied || e.workspaceWritePathDenied ||
      !e.terminal && (!isReadOnlyTool(e.toolName) || e.status !== "ok"))) return;
  const terminals = latestTerminals(ledger);
  const last = terminals.at(-1);
  if (last?.status === "ok" && last.terminal.exitCode === 0 && !last.terminal.issue &&
      terminals.slice(0, -1).every(e => e.terminal.issue === "unavailable" && e.terminal.shellRetry)) return last;
}

/** For a single, user-bound Node question the host can report the actual
 * value even when the model omits its marker or contradicts the measurement. */
export function measuredNodeVersion(node: RuntimeDagNode, original: string, edited: boolean) {
  if (!node.nodeProbe || node.requestedCommand) return;
  const command = singleTerminalCommand(original);
  const condition = command && freshSessionCondition(original);
  const question = command && condition ? condition.replace(/^(?:让|使|并)/u, "") +
    (/^nvm alias default\s/u.test(command) ? " Node" : "") : original;
  if (!standaloneNodeProbe(question)) return;
  const proof = isolatedOperation(node, edited);
  if (!proof?.terminal.nodeVersionProbe) return;
  const mode = nodeSessionMode(node.nodeProbe);
  if (!mode || mode !== "either" && proof.terminal.nodeVersionProbe !== mode) return;
  if (/\d+\.\d+\.\d+/u.test(question) && sessionVersionResult([proof], question) !== "match") return;
  return observedNodeVersion(proof.terminal);
}

/** Only establish that the exact setter ran, never that the version is correct.
 * A major-version alias cannot answer the dependent fresh-shell check. */
function pendingSessionCheck(node: RuntimeDagNode, nodes: ReadonlyMap<string, RuntimeDagNode>) {
  if (!node.sessionCheckId || !node.requestedCommand || nodes.size !== 2) return false;
  const next = nodes.get(node.sessionCheckId);
  if (!next || next.status !== "pending" || next.skipped || next.skippedByUser || next.inspectOnly ||
      !next.isVerificationStep || next.verificationKind !== "operation" || next.requestedCommand ||
      next.dependsOn.length !== 1 || next.dependsOn[0] !== node.id ||
      !(next.nodeProbe || next.sessionSetter === node.requestedCommand) || !sessionVersionTarget(next.instruction)) return false;
  return true;
}

/** The only candidate comes from singleInvocation's still-live reservation,
 * never the model's final message or a persisted transcript. */
export function pendingNvmSetup(node: RuntimeDagNode, nodes: ReadonlyMap<string, RuntimeDagNode>, edited: boolean) {
  if (edited || !node.isVerificationStep || node.verificationKind !== "operation" ||
      !pendingSessionCheck(node, nodes) || node.toolEventsObservable !== true || node.steered ||
      node.pendingEffects?.size || node.executionStop || node.requestedUserInput || node.inspectOnly ||
      node.skipped || node.skippedByUser || node.toolLedger?.length !== 1 ||
      !/^nvm alias default v?\d{1,4}(?:\.\d{1,5}){0,2}$/u.test(node.requestedCommand ?? "")) return false;
  const only = node.toolLedger[0]!;
  return only.status === "error" && only.terminal?.exitCode === 127 &&
    only.terminal.issue === "unavailable" && only.terminal.shellRetry === true;
}

export function observedSessionSetup(node: RuntimeDagNode, nodes: ReadonlyMap<string, RuntimeDagNode>, edited: boolean) {
  if (!node.requestedCommand || !pendingSessionCheck(node, nodes)) return false;
  const receipt = isolatedOperation(node, edited);
  return !!receipt && requestedCommandSettled([receipt], node.requestedCommand);
}

export type Supplement = {
  kind: "report" | "invocation" | "version" | "check" | "static";
  hint: string;
};

/** Select one narrowly scoped intervention. An approval rejection, an unknown
 * side effect or an actual failed check never authorizes another dispatch. */
export function verificationSupplement(node: RuntimeDagNode, criteria: string,
  verdict: ReturnType<typeof assessVerification>, marker: string | undefined,
  available: (name: string) => boolean, edited: boolean, nativeReady?: boolean): Supplement | undefined {
  if (verdict.passed || verdict.recoverableFailure || node.toolEventsObservable !== true ||
      node.inspectOnly || node.steered || edited || node.requestedUserInput || node.pendingEffects?.size) return;
  const ledger = node.toolLedger ?? [];
  const terminals = latestTerminals(ledger);
  if ((!nativeReady && terminals.some(t => t.status === "pending")) || ledger.some(entry => entry.fileIssue ||
    entry.workspaceWritePathDenied || entry.status === "rejected" && entry.terminal?.issue !== "scope")) return;

  const operation = node.verificationKind === "operation";
  const session = operation && sessionVersionResult(ledger, criteria);
  const mode = operation && nodeSessionMode(criteria);
  const resolvedJob = node.recoveryActions?.includes("background");
  const successfulChecks = ledger.filter(entry => entry.evidence === "validation-command" && entry.status === "ok");
  const staticReview = staticVerificationOnly(criteria, node.verificationKind);
  const inspected = staticReview && ledger.some(e => e.evidence === "source-read");
  // A reviewer who actually found a problem has finished the inspection.
  // The extra turn only recovers missing evidence.
  if (inspected && marker === "VERIFY_FAILED") return;
  const reportedSuccess = operation
    ? verdict.reason === operationProblems.unconfirmed || session === "match" || Boolean(nativeReady)
    : successfulChecks.length > 0 || inspected;
  if (reportedSuccess && (!marker || marker === "VERIFY_FAILED" && (resolvedJob || session === "match" || nativeReady)) &&
      (nativeReady || !terminals.some(entry => entry.status !== "ok" || entry.terminal.issue))) {
    const facts = nativeReady ? "本轮目标原生应用已启动并核对存活。" :
      session === "match" ? "目标版本与独立会话的实测版本一致。" :
      operation ? "指定操作已返回退出码 0。" : successfulChecks.length
        ? "已记录 " + successfulChecks.length + " 条成功的检查回执，退出码均为 0。" : "已记录源码读取，仅能报告静态核查。";
    return { kind: "report", hint: facts + "仅依据已记录的结果和原验收条件重新核对结论，不能再执行操作。若仍有条件未满足，请明确指出。" };
  }
  if (node.executionStop) return;
  const noAction = ledger.length === 0 ? !node.mayHaveSideEffects : ledger.every(entry =>
    isReadOnlyTool(entry.toolName) || entry.terminal?.issue === "scope" || !operation && entry.readOnlyProbe);
  if (operation) {
    if (!available("pty_execCommand") || !noAction || terminals.some(entry => entry.terminal.issue !== "scope")) return;
    if (node.requestedCommand) {
      return { kind: "invocation", hint: "本轮还没有发起指定命令。历史记录不能证明本轮结果。请在当前权限内通过 pty_execCommand 单独核验本步指定的命令，按需请求审批，不得重做已完成的步骤或读取凭据。" };
    }
    if (mode) return { kind: "version", hint: "仅核验 Node 默认版本。请用系统默认的" +
      (mode === "login" ? "非交互登录 shell（例如 zsh -lc 'node -v'）" : "交互式登录 shell（例如 zsh -lic 'node -v'）") +
      "执行一次 node -v，不设置别名、不修改 PATH。" };
    // An unnamed runtime can be configured by a local script. A rejected
    // guess about the shell did not run. Preserve the setter and give only
    // its independent version query one more chance, under normal approval.
    if (node.sessionSetter && sessionVersionTarget(criteria)) {
      return { kind: "version", hint: "尚未执行有效核验。通过已有输出或只读查看上一步的配置脚本 " +
        node.sessionSetter + "，确认它设置的目标程序。仅在指定的新会话中查询该程序的版本一次。禁止重做设置、输出环境变量或用 shell 版本代替。如果无法识别目标程序，先询问用户。" };
    }
    return;
  }
  if (terminals.some(entry => entry.status !== "ok" || entry.terminal.issue) ||
      ledger.some(entry => entry.executionBlocked) || successfulChecks.length) return;
  if (staticReview) {
    if (!available("fs_readFile") && !available("fs_readFiles") && !available("git_diff")) return;
    return { kind: "static", hint: "仅通过读取相关源码或差异完成静态核查，说明证据和未验证范围。禁止运行命令。" };
  }
  // A successful read-only shell lookup should not consume the one
  // chance to obtain the actual project check. Never repeat an action.
  if (!available("pty_execCommand") || !noAction) return;
  return { kind: "check", hint: "尚无可确认的检查回执。只运行本步要求的项目检查命令，保留实际退出码。不要用无关检查代替验收，不要运行安装、写入、发布或提交。" };
}

type Catalog = Record<string, CoreTool>;

/** Re-apply the original live policy on every step. A report can only ask,
 * and a recheck cannot call the setter or a separate file writer. */
export function supplementTools(get: () => Catalog, kind: Supplement["kind"], criteria: string) {
  if (kind === "report") return (): Catalog => {
    const ask = get().user_ask;
    return ask ? { user_ask: ask } : {};
  };
  let dispatched = false;
  return (): Catalog => {
    const scoped: Catalog = {};
    for (const [name, tool] of Object.entries(get())) {
      if (kind !== "static" && name === "pty_execCommand" && tool.execute) {
        if (kind === "invocation") {
          // The same singleInvocation instance owns the dispatch reservation.
          scoped[name] = tool;
          continue;
        }
        const execute = tool.execute;
        scoped[name] = { ...tool, async execute(args, options) {
          const check = kind === "check" && typeof args.command === "string" && analyzeValidationCommand(args.command);
          if (dispatched || typeof args.command !== "string" || (kind === "version"
            ? !independentVersionQuery(args.command, criteria)
            : !check || check.rewrites)) {
            return { status: "rejected", code: "COMMAND_SCOPE", exitCode: -1, output: "本次未执行。请仅运行本步所需的独立核验命令。" };
          }
          dispatched = true;
          return execute(args, options);
        } };
      } else if (kind !== "static" && /^job_(?:status|output)$/u.test(name) ||
        /^(?:fs_(?:readFiles?|listDir|searchCode)|git_(?:status|diff|fileDiff)|workflow_readHandoff|attachment_read|user_ask)$/u.test(name)) {
        scoped[name] = tool;
      }
    }
    return scoped;
  };
}
