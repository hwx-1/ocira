/**
 * 任务 ↔ 分支/工作树映射（RFC-001 §4.2）。
 * - 协同层只读映射 `tasks.branch_name` / `tasks.worktree_path`，不重命名既有分支；
 * - 临时集成分支命名：`orica/integ/<operationId 前 12 位>`（仅合并执行器内部使用）；
 * - 分支名合法性只做只读校验 `git check-ref-format --branch`。
 */
import fs from "node:fs";
import path from "node:path";
import {
  TEMP_INTEGRATION_BRANCH_PREFIX,
  type WorktreeSource
} from "@myagent/protocol-sdk";
import { GitCollabError } from "./errors.js";
import { runGitResult } from "./exec.js";

export interface TaskBranchRow {
  id: string;
  title?: string | null;
  status?: string;
  worktreeState?: string | null;
  worktreePath?: string | null;
  branchName?: string | null;
  baseRef?: string | null;
}

export interface TaskWorktreeEntry {
  taskId: string;
  taskTitle?: string;
  branch: string;
  /** realpath（解析失败时保留原值） */
  worktreePath: string;
  baseRef?: string;
  status?: string;
  worktreeState?: string | null;
  source: WorktreeSource;
  /** 运行中/排队中任务禁止手动提交/合并/丢弃（沿用 task-worktrees.ts 规则） */
  blocksManualWrite: boolean;
}

export interface TaskBranchMap {
  /** realpath worktreePath → 任务映射（供 discoverWorktrees / 状态聚合） */
  byWorktree: Map<string, { taskId: string; taskTitle?: string; baseRef?: string }>;
  /** branch → 任务（供分支清单标注 taskId） */
  byBranch: Map<string, TaskWorktreeEntry>;
  /** taskId → 条目 */
  byTaskId: Map<string, TaskWorktreeEntry>;
  entries: TaskWorktreeEntry[];
}

function realOrRaw(target: string): string {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return path.resolve(target);
  }
}

const WRITE_BLOCKING_STATUS = new Set(["running", "queued", "claimed"]);

export function isTaskBlockingManualWrite(task: Pick<TaskBranchRow, "status">): boolean {
  return Boolean(task.status && WRITE_BLOCKING_STATUS.has(task.status));
}

/** 由任务行列表构建映射（纯函数，不访问数据库与 Git）。 */
export function buildTaskBranchMap(tasks: readonly TaskBranchRow[]): TaskBranchMap {
  const byWorktree = new Map<string, { taskId: string; taskTitle?: string; baseRef?: string }>();
  const byBranch = new Map<string, TaskWorktreeEntry>();
  const byTaskId = new Map<string, TaskWorktreeEntry>();
  const entries: TaskWorktreeEntry[] = [];
  for (const task of tasks) {
    const branch = task.branchName?.trim();
    const worktreePath = task.worktreePath?.trim();
    if (!branch || !worktreePath) continue;
    const entry: TaskWorktreeEntry = {
      taskId: task.id,
      ...(task.title ? { taskTitle: task.title } : {}),
      branch,
      worktreePath: realOrRaw(worktreePath),
      ...(task.baseRef ? { baseRef: task.baseRef } : {}),
      ...(task.status ? { status: task.status } : {}),
      worktreeState: task.worktreeState ?? null,
      source: "orica_task",
      blocksManualWrite: isTaskBlockingManualWrite(task)
    };
    entries.push(entry);
    byTaskId.set(task.id, entry);
    byBranch.set(branch, entry);
    byWorktree.set(entry.worktreePath, {
      taskId: task.id,
      ...(task.title ? { taskTitle: task.title } : {}),
      ...(task.baseRef ? { baseRef: task.baseRef } : {})
    });
  }
  return { byWorktree, byBranch, byTaskId, entries };
}

/** 兼容既有会话/摘要：同一工作树被多个任务共用时（少见），按更新时间靠后的优先。 */
export function mergeTaskRowsById(latestFirst: readonly TaskBranchRow[]): TaskBranchRow[] {
  const seen = new Set<string>();
  const result: TaskBranchRow[] = [];
  for (const task of latestFirst) {
    if (seen.has(task.worktreePath?.trim() ?? "") && task.worktreePath?.trim()) continue;
    seen.add(task.worktreePath?.trim() ?? "");
    result.push(task);
  }
  return result;
}

/** 任务分支 → taskId（无映射返回 undefined，不猜测）。 */
export function taskIdForBranch(map: TaskBranchMap, branch: string): string | undefined {
  return map.byBranch.get(branch)?.taskId;
}

/** 工作树路径 → 任务（内部做 realpath 归一）。 */
export function taskForWorktree(map: TaskBranchMap, worktreePath: string): TaskWorktreeEntry | undefined {
  return map.byWorktree.get(realOrRaw(worktreePath))
    ? map.byTaskId.get(map.byWorktree.get(realOrRaw(worktreePath))!.taskId)
    : undefined;
}

/** 运行中任务占用工作树 → `TARGET_BUSY`（RFC §4.4）。 */
export function assertTaskNotBlocking(map: TaskBranchMap, worktreePath: string): void {
  const entry = taskForWorktree(map, worktreePath);
  if (!entry) return;
  if (entry.blocksManualWrite) {
    throw new GitCollabError("TARGET_BUSY", "该工作树归属的任务仍在执行中，请等待完成后再操作");
  }
  if (entry.worktreeState && entry.worktreeState !== "active") {
    throw new GitCollabError(
      entry.worktreeState === "applied" ? "NOTHING_TO_COMMIT" : "UNSUPPORTED_BY_SOURCE",
      entry.worktreeState === "applied" ? "该任务工作树已应用，无可提交变更" : "该任务工作树已丢弃，不可再操作"
    );
  }
}

/* ------------------------------------------------------------------ */
/* 分支命名                                                            */
/* ------------------------------------------------------------------ */

/** 与 `sandbox/git-worktree.ts` 的 `sanitizeBranch` 同口径（模板渲染后净化）。 */
export function renderTaskBranch(template: string, taskId: string): string {
  const raw = template.replace(/\{taskId\}/g, taskId);
  const cleaned = raw
    .replace(/[\s~^:?*[\\\x00-\x1f]+/g, "-")
    .replace(/\/{2,}/g, "/")
    .replace(/^[./-]+|[./-]+$/g, "")
    .replace(/-+$/g, "");
  if (!cleaned) throw new GitCollabError("INVALID_PARAMS", "分支命名模板渲染结果非法");
  return cleaned;
}

/** 临时集成分支名：`orica/integ/<operationId 前 12 位>`（§4.2）。 */
export function tempIntegrationBranch(operationId: string): string {
  const prefix = operationId.replace(/^op_/, "").replace(/[^a-fA-F0-9]/g, "").slice(0, 12).toLowerCase();
  if (prefix.length < 12) {
    throw new GitCollabError("INVALID_PARAMS", "临时集成分支需要至少 12 位十六进制 operationId");
  }
  return `${TEMP_INTEGRATION_BRANCH_PREFIX}${prefix}`;
}

/** 临时集成工作树目录：`<commonDir>/myagent-integ/<opId12>`（§4.2）。 */
export function tempIntegrationWorktreePath(commonDir: string, operationId: string): string {
  const branch = tempIntegrationBranch(operationId);
  return path.join(commonDir, "myagent-integ", branch.slice(TEMP_INTEGRATION_BRANCH_PREFIX.length));
}

/** 只读校验分支名是否合法（`git check-ref-format --branch`）。 */
export function isValidBranchName(repoRoot: string, branch: string): boolean {
  if (!branch || branch.startsWith("-") || branch.includes("\0") || /\s/.test(branch)) return false;
  const result = runGitResult(repoRoot, ["check-ref-format", "--branch", branch]);
  return result.ok;
}

/** 拒绝把内部命名空间当作用户分支（避免外部计划误触临时集成分支）。 */
export function assertNotInternalBranch(branch: string): void {
  if (branch.startsWith(TEMP_INTEGRATION_BRANCH_PREFIX)) {
    throw new GitCollabError("INVALID_PARAMS", "内部临时集成分支不可作为用户操作目标");
  }
}
