import type { FileDelivery } from "@myagent/protocol-sdk";

export type FileIssue = NonNullable<FileDelivery["reason"]>;
export type FileState = "requested" | "approved" | "writing" | "applied" | "denied" | "conflict" | "failed";
export interface FileOperation {
  /** Opaque, stable per physical root and target. Never the display name. */
  key: string;
  state: FileState;
  version?: string;
  reason?: FileIssue;
}

const reasons: Record<FileIssue, string> = {
  policy_denied: "当前任务没有此文件的免审权限，审批策略已自动阻止写入。请从桌面核对原任务的授权范围。",
  user_rejected: "本次文件写入未获用户同意，未执行该操作。",
  review_denied: "自动审阅未通过，未执行本次写入。",
  approval_expired: "审批等待已超时，未执行本次写入。",
  read_only: "目标为只读，文件写入未执行。",
  permission_changed: "任务归属或写入权限已变更，已停止后续操作。",
  out_of_scope: "目标超出本任务允许写入的范围。",
  conflict: "审批期间目标文件已变化，未覆盖现有内容。",
  write_failed: "文件写入未成功，请核对本轮操作记录。",
  write_unknown: "无法确认文件写入是否完成，请先核对目标和操作记录。",
  missing_input: "缺少所需的上游文件或版本，本步骤未执行。",
  missing_output: "未取得本步骤要求的文件变更，未通过交付检查。",
  check_failed: "文件已写入，但仍有检查未通过。"
};

export function fileIssueMessage(reason: FileIssue): string {
  return reasons[reason];
}

export function fileMessage(result: FileDelivery): string {
  const message = result.reason ? reasons[result.reason] : "已核对文件交付。";
  return result.outcome === "partial" ? "仅部分交付。" + message : message;
}

export const isFileBlock = (issue: FileIssue) =>
  issue === "policy_denied" || issue === "user_rejected" || issue === "read_only" ||
  issue === "permission_changed" || issue === "missing_input" || issue === "review_denied" || issue === "approval_expired" ||
  issue === "write_unknown";

export function denialReason(code?: string): FileIssue {
  switch (code) {
    case "READ_ONLY": return "read_only";
    case "PERMISSIONS_CHANGED": return "permission_changed";
    case "APPROVAL_EXPIRED": return "approval_expired";
    case "REVIEW_DENIED": return "review_denied";
    default: return "policy_denied";
  }
}

/** Independent of the model's intent, workspace-wide diff, and overall executor signal.
 * Only a subsequent applied operation on the same target can supersede a known failure.
 * An unfinished mutation must be reconciled, even if a later call succeeded. */
export function decideFiles(operations: readonly FileOperation[], outputs: readonly boolean[]): FileDelivery | undefined {
  if (!operations.length && !outputs.length) return;
  const outstanding = new Map<string, FileIssue>();
  let applied = 0;
  let uncertain = false;
  let pending = false;
  for (const op of operations) {
    if (op.state === "writing") uncertain = true;
    if (op.state === "requested" || op.state === "approved") pending = true;
    if (op.state === "applied") {
      applied++;
      outstanding.delete(op.key);
    } else {
      outstanding.set(op.key, op.reason ?? "write_failed");
    }
  }
  const missing = outputs.filter(ok => !ok).length;
  const counts = { applied, missing, required: outputs.length };
  if (uncertain) return { ...counts, outcome: "uncertain", reason: "write_unknown" };
  const failures = [...outstanding.values()];
  const reason = failures.find(isFileBlock) ?? failures[0] ?? (pending ? "write_failed" : missing ? "missing_output" : undefined);
  if (!reason) return { ...counts, outcome: "satisfied" };
  return { ...counts, reason, outcome: applied || outputs.some(Boolean) ? "partial" : isFileBlock(reason) ? "blocked" : "failed" };
}
