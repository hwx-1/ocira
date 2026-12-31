import fs from "node:fs";
import path from "node:path";
import { createTwoFilesPatch } from "diff";
import type { FileIssue } from "../delivery/decision.js";
import { engineSettings } from "../system/settings.js";
import type { ApprovalDecision } from "./approvals.js";
import { sandboxSignal } from "./runtime/instance-pool.js";
import { withFileLock } from "./file-locks.js";
import { contentVersion, fingerprint } from "./file-version.js";
import type { ResolvedPath } from "./fs-safe.js";
import { fullAccessAutoApproval, readOnlyWriteDenial } from "./policy.js";
import { checkWriteTarget } from "./write-scope.js";

export type FileAccess = "allowed" | "approval" | "by-path" | "blocked" | "read-only";
export interface FileDecision extends ApprovalDecision {
  beforeWrite?: (before: string | null) => boolean;
  onBlocked?: (reason: FileIssue) => void;
  onApplied?: (version: string) => boolean;
}
export type ApprovalRequester = (params: {
  taskId: string;
  riskLevel: "medium" | "high";
  actionType: "fs.writeFile";
  summary: string;
  payload: { filePath: string; policyPath: string; unifiedDiff: string; rootPath?: string; rootName?: string; externalOutput?: true; outputBytes?: number };
}, newTextBytes?: number) => Promise<FileDecision>;

export interface WorkspaceAuthority {
  approve: ApprovalRequester;
  access: () => FileAccess;
  preflightFailure: (root: string, target: string, reason: "write_failed" | "read_only") => void;
  isGitIgnored?: (root: string, policyPath: string) => boolean;
  /** 文件真实落盘且校验完成后触发，供宿主持久化/实时向客户端广播 fs.changed */
  onWritten?: (info: { fullPath: string; rootPath: string; relativePath: string; created: boolean }) => void;
}

type Change =
  | { kind: "file"; content: string; expectedBefore?: string | null }
  | { kind: "edit"; apply: (text: string) => { ok: true; nextContent: string; replacements: number } | { ok: false; error: string } }
  | { kind: "asset"; content: Buffer; mime: string };

const policyDenial = (error: string, code = "READ_ONLY") => ({ status: "denied" as const, code, error });
const stale = () => policyDenial("执行上下文或授权已变化，未写入文件", "PERMISSIONS_CHANGED");
const conflict = (decision: FileDecision) => {
  decision.onBlocked?.("conflict");
  return { status: "conflict" as const, message: "文件在审批期间已变化，未覆盖现有内容。请重新读取并核对。" };
};
const uncertain = () => ({ status: "failed" as const, code: "WRITE_UNKNOWN", error: "无法核实写入回执，请先核对文件现状。" });

function prepare(target: ResolvedPath, change: Change) {
  const { root, fullPath } = target;
  const policyPath = path.relative(root.path, fullPath);
  checkWriteTarget(root.path, fullPath);
  if (change.kind === "asset") {
    const before = fingerprint(root.path, policyPath);
    const oldText = before ? "（已有文件 " + fs.statSync(fullPath).size + " 字节）" : "";
    const newText = "（新素材 " + change.content.length + " 字节 · " + change.mime + "）";
    return { before, oldText, newText, content: change.content, title: "写入素材",
      details: { bytes: change.content.length, mimeType: change.mime } };
  }
  const previous = fs.existsSync(fullPath) ? fs.readFileSync(fullPath) : null;
  const before = previous && contentVersion(previous);
  const oldText = previous?.toString("utf8") ?? "";
  if (change.kind === "file") {
    return { before, oldText, newText: change.content, content: change.content, title: "修改文件" };
  }
  if (!previous) return { error: "目标文件不存在，若需创建请改用 fs.writeFile" };
  if (!Buffer.from(oldText).equals(previous)) return { error: "不能按 UTF-8 文本编辑二进制文件" };
  const edited = change.apply(oldText);
  if (!edited.ok) return { error: edited.error };
  return { before, oldText, newText: edited.nextContent, content: edited.nextContent, title: "编辑文件",
    details: { editsApplied: edited.replacements } };
}

/** A single mutation boundary for edits, complete files and binary assets.
 * Wait for the reviewer outside the lock. Recheck identity, content and grant inside it. */
export function workspaceWriter(taskId: string, authority: ApprovalRequester | WorkspaceAuthority,
  multiRoot: boolean, taskSignal?: AbortSignal) {
  const approve = typeof authority === "function" ? authority : authority.approve;
  const preflightFailure = typeof authority === "function" ? undefined : authority.preflightFailure;
  const isGitIgnored = typeof authority === "function" ? undefined : authority.isGitIgnored;
  const onWritten = typeof authority === "function" ? undefined : authority.onWritten;
  const cancelled = () => ({ status: "cancelled" as const, message: "任务已取消，写入未执行" });
  function readOnly(root: string, target: string, message: string) {
    preflightFailure?.(root, target, "read_only");
    return policyDenial(message);
  }
  function invalid(target: ResolvedPath | undefined, error: string) {
    if (target) preflightFailure?.(target.root.path, path.relative(target.root.path, target.fullPath), "write_failed");
    return { error, status: "failed" as const, code: "INVALID_WRITE_PROPOSAL" };
  }

  async function write(target: ResolvedPath, filePath: string, reason: string, change: Change) {
    const signal = sandboxSignal(taskId, taskSignal);
    const { root, fullPath } = target;
    if (signal?.aborted) return cancelled();
    if (root.role === "reference") return readOnly(root.path, path.relative(root.path, fullPath), "只读参考根禁止写入，请在任务工作树内修改");
    let plan;
    try { plan = prepare(target, change); }
    catch { return invalid(target, "无法读取目标文件或目标路径已变化，请核对后再试。"); }
    if (plan.error !== undefined) return invalid(target, plan.error);
    const { before, oldText, newText, content, title, details } = plan;
    if (change.kind === "file" && change.expectedBefore !== undefined && before !== change.expectedBefore) {
      return { status: "conflict" as const, message: "目标文件已变化，未覆盖已有内容。" };
    }
    const policyPath = path.relative(root.path, fullPath);
    const decision = await approve({
      taskId, riskLevel: "medium", actionType: "fs.writeFile",
      summary: (multiRoot ? "[" + root.name + "] " : "") + title + " " + filePath + ": " + reason,
      payload: { filePath, policyPath, rootPath: root.path, rootName: root.name,
        unifiedDiff: createTwoFilesPatch(filePath, filePath, oldText, newText) }
    }, change.kind === "file" && before === null && root.role === "primary" && !newText.includes("\0")
      ? Buffer.byteLength(newText) : undefined);
    if (decision.blockedByPolicy) {
      return policyDenial(decision.feedback ?? "执行策略已阻止文件写入", decision.denialCode ?? "POLICY_DENIED");
    }
    if (!decision.approved) return { status: "rejected" as const,
      message: "用户拒绝了此次文件写入操作" + (decision.feedback ? "，审阅意见为\n" + decision.feedback : "") };

    // Only a human-reviewed text proposal can have selected hunks replaced.
    const final = typeof content === "string" && !decision.reviewedNewFile && typeof decision.content === "string"
      ? decision.content : content;
    return withFileLock(fullPath, () => {
      if (signal?.aborted) return cancelled();
      const denial = readOnlyWriteDenial();
      if (denial) {
        decision.onBlocked?.("read_only");
        return policyDenial(denial);
      }
      let current;
      try { current = fingerprint(root.path, policyPath); }
      catch (error) {
        // Preserve the sandbox's path diagnostics, including links introduced during review.
        decision.onBlocked?.("conflict");
        throw error;
      }
      if (current !== before) return conflict(decision);
      const settings = engineSettings.get();
      const guardian = settings.sandbox.mode === "workspace-write" && settings.approval.policy === "by-risk" &&
        settings.approval.reviewer === "codex-guardian";
      if ((decision.autoLocal && !fullAccessAutoApproval(settings)) || (decision.reviewedNewFile && !guardian) ||
          (decision.conversationGrantCurrent && !decision.conversationGrantCurrent()) ||
          (decision.beforeWrite && !decision.beforeWrite(current))) {
        decision.onBlocked?.("permission_changed");
        return stale();
      }

      let crossed = false;
      try {
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        checkWriteTarget(root.path, fullPath);
        const flags = (fs.constants.O_NOFOLLOW ?? 0) | fs.constants.O_WRONLY |
          (current === null ? fs.constants.O_CREAT | fs.constants.O_EXCL : 0);
        const fd = fs.openSync(fullPath, flags, decision.reviewedNewFile ? 0o600 : 0o666);
        crossed = current === null;
        try {
          const stat = fs.fstatSync(fd);
          const target = fs.lstatSync(fullPath);
          if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== target.dev || stat.ino !== target.ino) {
            return crossed ? uncertain() : conflict(decision);
          }
          crossed = true;
          if (current !== null) fs.ftruncateSync(fd, 0);
          fs.writeFileSync(fd, final);
        } finally { fs.closeSync(fd); }
        const after = fingerprint(root.path, policyPath);
        if (!after || after !== contentVersion(final) || (decision.onApplied && !decision.onApplied(after))) return uncertain();
        try {
          onWritten?.({ fullPath, rootPath: root.path, relativePath: policyPath.replaceAll("\\", "/"), created: current === null });
        } catch {
          /* 广播通知异常不影响已落盘结果 */
        }
        const gitIgnored = isGitIgnored?.(root.path, policyPath.replaceAll("\\", "/")) === true;
        return {
          status: "applied" as const,
          filePath,
          root: root.name,
          ...details,
          ...(gitIgnored && {
            gitIgnored: true as const,
            warning: "该路径被仓库 .gitignore 忽略，不会随任务分支自动提交或传递到下游步骤；如需纳入分支交付，请改写到未被忽略的目录或调整 .gitignore。"
          })
        };
      } catch (error) {
        // After creation or truncation even an exception may leave changed bytes. Never replay.
        if (crossed) return uncertain();
        if ((error as NodeJS.ErrnoException).code === "EEXIST") return conflict(decision);
        decision.onBlocked?.("write_failed");
        return { status: "failed" as const, code: "WRITE_FAILED", error: "无法打开写入目标，请核对路径与系统权限。" };
      }
    });
  }
  return { approve, write, invalid, readOnly };
}
