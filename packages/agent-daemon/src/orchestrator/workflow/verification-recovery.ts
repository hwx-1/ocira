import type { CoreTool } from "ai";
import { isReadOnlyTool } from "../agent/receipts.js";
import {
  isValidationCommand, staticVerificationOnly, type assessVerification
} from "../dependency-handoff.js";
import {
  independentVersionQuery, latestTerminals, nodeSessionMode, operationProblems, sessionVersionResult
} from "../operation-evidence.js";
import type { RuntimeDagNode } from "./contracts.js";

export type Supplement = {
  kind: "report" | "invocation" | "version" | "check" | "static";
  hint: string;
};

/** Select one narrowly scoped intervention. An approval rejection, an unknown
 * side effect or an actual failed check never authorizes another dispatch. */
export function verificationSupplement(node: RuntimeDagNode, criteria: string,
  verdict: ReturnType<typeof assessVerification>, marker: string | undefined,
  available: (name: string) => boolean, edited: boolean): Supplement | undefined {
  if (verdict.passed || verdict.recoverableFailure || node.toolEventsObservable !== true ||
      node.inspectOnly || node.steered || edited || node.requestedUserInput || node.pendingEffects?.size) return;
  const ledger = node.toolLedger ?? [];
  const terminals = latestTerminals(ledger);
  if (terminals.some(t => t.status === "pending") || ledger.some(entry => entry.fileIssue ||
    entry.workspaceWritePathDenied || entry.status === "rejected" && entry.terminal?.issue !== "scope")) return;

  const operation = node.verificationKind === "operation";
  const session = operation && sessionVersionResult(ledger, criteria);
  const mode = operation && nodeSessionMode(criteria);
  const resolvedJob = node.recoveryActions?.includes("background");
  const successfulChecks = ledger.filter(entry => entry.evidence === "validation-command" && entry.status === "ok");
  const reportedSuccess = operation
    ? verdict.reason === operationProblems.unconfirmed || session === "match"
    : successfulChecks.length > 0 || staticVerificationOnly(criteria) && ledger.some(e => e.evidence === "source-read");
  if (reportedSuccess && (!marker || marker === "VERIFY_FAILED" && (resolvedJob || session === "match")) &&
      !terminals.some(entry => entry.status !== "ok" || entry.terminal.issue)) {
    const facts = session === "match" ? "目标版本与独立会话的实测版本一致。" :
      operation ? "指定操作已返回退出码 0。" : successfulChecks.length
        ? "已记录 " + successfulChecks.length + " 条成功的检查回执，退出码均为 0。" : "已记录源码读取，仅能报告静态核查。";
    return { kind: "report", hint: facts + "仅依据已记录的结果和原验收条件重新核对结论，不能再执行操作。若仍有条件未满足，请明确指出。" };
  }
  if (node.executionStop) return;
  const noAction = !node.mayHaveSideEffects || ledger.length > 0 && ledger.every(entry =>
    isReadOnlyTool(entry.toolName) || entry.terminal?.issue === "scope");
  if (operation) {
    if (!available("pty_execCommand") || !noAction || terminals.some(entry => entry.terminal.issue !== "scope")) return;
    if (node.requestedCommand) {
      return { kind: "invocation", hint: "本轮还没有发起指定命令。历史记录不能证明本轮结果。请在当前权限内通过 pty_execCommand 单独核验本步指定的命令，按需请求审批，不得重做已完成的步骤或读取凭据。" };
    }
    if (mode) return { kind: "version", hint: "仅核验 Node 默认版本。请用系统默认的" +
      (mode === "login" ? "非交互登录 shell（例如 zsh -lc 'node -v'）" : "交互式登录 shell（例如 zsh -lic 'node -v'）") +
      "执行一次 node -v，不设置别名、不修改 PATH。" };
    return;
  }
  if (terminals.some(entry => entry.status !== "ok" || entry.terminal.issue) ||
      ledger.some(entry => entry.executionBlocked) || successfulChecks.length) return;
  if (staticVerificationOnly(criteria)) {
    if (!available("fs_readFile") && !available("fs_readFiles") && !available("git_diff")) return;
    return { kind: "static", hint: "仅通过读取相关源码或差异完成静态核查，说明证据和未验证范围。禁止运行命令。" };
  }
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
          if (typeof args.command !== "string" || (kind === "version"
            ? dispatched || !independentVersionQuery(args.command, criteria)
            : !isValidationCommand(args.command))) {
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
