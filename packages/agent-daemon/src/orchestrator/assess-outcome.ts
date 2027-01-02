import { TaskInputSchema, type TaskCheckReason, type TaskInput, type TaskCheckReceipt } from "@myagent/protocol-sdk";
import type { TaskOutcome } from "../system/task-outcomes.js";

interface Facts {
  status: TaskOutcome;
  round: number;
  cli?: boolean;
  cliResult?: import("../workers/cli-result.js").CliResult;
  reviewed?: boolean;
  input?: TaskInput;
  error?: string;
  reportError?: string | null;
  checks?: TaskCheckReceipt[];
  /** Strict mode for contracted runs or verify-only steps where environment-blocked checks also block delivery. */
  strictChecks?: boolean;
  unverifiable?: boolean;
}

export interface AssessedOutcome {
  status: TaskOutcome;
  error?: string;
  input?: TaskInput;
  evidence?: "executor" | "user_review";
  unverifiable?: boolean;
  checks?: TaskCheckReceipt[];
}

const RECOVERABLE_BLOCK_REASONS = new Set<TaskCheckReason>([
  "timeout",
  "command_not_found",
  "execution_error",
  "missing_exit_code",
  "snapshot_race"
]);

export function describeCheckReason(check: TaskCheckReceipt): string {
  const runner = check.checkLabel || check.runner || "检查命令";
  if (check.status === "stale") return `检查时的文件与交付版本不一致（${runner}），请重新检查`;
  if (check.status === "failed") {
    const code = typeof check.exitCode === "number" ? `，退出码 ${check.exitCode}` : "";
    return `检查失败（${runner}${code}），请查看执行记录`;
  }
  if (check.status === "pending") return `检查尚未结束（${runner}）`;
  switch (check.reason) {
    case "timeout": return `检查命令超时（${runner}）`;
    case "command_not_found": return `未找到检查命令（${runner}，退出码 127）`;
    case "permission_denied": return check.exitCode === 126
      ? `检查命令无执行权限（${runner}，退出码 126）`
      : `检查命令被系统沙箱或权限边界拦截（${runner}${typeof check.exitCode === "number" ? `，退出码 ${check.exitCode}` : ""}）`;
    case "rejected": return `检查命令未获执行授权（${runner}）`;
    case "cancelled": return `检查命令已取消（${runner}）`;
    case "killed": return `检查进程被终止（${runner}）`;
    case "snapshot_limit": return `工作区超出文件核验上限（${runner}）`;
    case "snapshot_race": return `核验期间工作区文件持续变化（${runner}）`;
    case "snapshot_failed": return `工作区快照核验失败（${runner}）`;
    case "missing_exit_code": return `未取得检查退出码（${runner}）`;
    default: return `无法核对检查结果（${runner}）`;
  }
}

export function isBlockingCheck(check: TaskCheckReceipt, strict = false): boolean {
  if (check.superseded || check.status === "passed") return false;
  if (check.status === "failed" || check.status === "stale" || check.status === "pending") return true;
  // Environment/approval/snapshot blocks on normal tasks do not kill delivery or freeze the worker;
  // strict contracted runs and verify-only steps still require cryptographic passing receipts.
  return strict;
}

export function isRecoverableCheckInLoop(check: TaskCheckReceipt): boolean {
  if (check.superseded || check.unhashedPass || check.status === "passed") return false;
  if (check.status === "stale" || check.status === "pending" || check.status === "failed") return true;
  return Boolean(check.reason && RECOVERABLE_BLOCK_REASONS.has(check.reason));
}

/** The agent proposes an outcome. Only a genuine question can pause, only a verified finish can deliver. */
export function assessOutcome(facts: Facts): AssessedOutcome {
  const { status, round, checks, error, unverifiable } = facts;
  if (status === "waiting_input") {
    const input = TaskInputSchema.safeParse(facts.input);
    if (!input.success || input.data.round !== round) {
      return { status: "failed", unverifiable: true, error: "未收到本轮可回答的问题，请核对执行记录。" };
    }
    return { status, input: input.data };
  }
  if (status !== "completed") return { status, error, unverifiable, checks };
  if (facts.reportError) return { status: "failed", error: facts.reportError, checks };
  const completedByCli = facts.cliResult?.exitCode === 0 && facts.cliResult.text.trim();
  if (unverifiable || (facts.cli && !facts.reviewed && !completedByCli)) {
    return { status: "failed", unverifiable: true, error: error || "缺少本轮验收凭据，草稿已保留。" };
  }
  const problem = checks?.find(check => isBlockingCheck(check, !!facts.strictChecks));
  if (problem) {
    return {
      status: "failed",
      checks,
      error: describeCheckReason(problem) + "，未自动提交。",
      // Deterministic check issues come from a cleanly settled executor; do not mark unverifiable or pause the worker.
      unverifiable: false
    };
  }
  return { status, evidence: facts.reviewed ? "user_review" : "executor", checks };
}
