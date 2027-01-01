import { RemotePolicy } from "../../system/remote-policy.js";
import { initializeRunCandidate } from "../../system/run-candidates.js";
import { executionRequest } from "../../system/group-requests.js";
import { namedAgentOwner } from "../named-agent-runtime.js";
import fs from "node:fs";
import path from "node:path";
import { daemonDb, type TaskRow } from "../../db/sqlite.js";
import { applyTaskWorktree } from "../../system/worktree-delivery.js";
import {
  WorktreeCommitError, commitWorktreeChanges, createWorktree, discardWorktree, listWorktrees,
  removeWorktreeDir, repoRootOf, worktreeDiff, worktreeRootOf, type WorktreeInfo
} from "../../sandbox/git-worktree.js";
import { currentWorktreeHead } from "../../sandbox/worktree-transaction.js";
import { gitChanges, gitFileDiff } from "../../git/integration.js";
import { engineSettings } from "../../system/settings.js";
import {
  bindTaskWorkspace, refreshTaskWorkspaceBinding, recognizeExternalWorktrees
} from "../../system/task-workspace-lifecycle.js";
import { checkForTask, validateCheckTask } from "../../system/github-check.js";
import type { TaskRoutes } from "./rpc.js";
import type { TaskRuntime } from "./task-runtime.js";
import type { TaskHost } from "./task-host.js";

export class TaskWorktrees {
  constructor(
    private readonly host: Pick<TaskHost, "broadcast">,
    private readonly tasks: Pick<TaskRuntime, "state">
  ) {}

  /** Attach an isolated checkout only once the job can run (and, for manual mode, after review). */
  materializeTaskWorktree(task: TaskRow): WorktreeInfo {
    const request = executionRequest(task, namedAgentOwner());
    const commits = request && request.commitSha ? [request.commitSha] :
      task.groupId ? daemonDb.groupDependencyCommits(task.id) : undefined;
    // Only reuse this task's active checkout. A retry dispatched as a new
    // task must get its own baseline before restoring any approved drafts.
    const attached = daemonDb.getTask(task.id);
    if (attached?.worktreePath) {
      if (attached.isolation !== "worktree" || attached.worktreeState !== "active" || !attached.branchName ||
          !attached.baseRef || attached.workerId !== task.workerId || attached.workspacePath !== task.workspacePath ||
          attached.round !== task.round) throw new Error("任务工作树绑定已变化，请重新核对。");
      const existing = this.worktreeInfoOf(attached);
      currentWorktreeHead(existing);
      bindTaskWorkspace(daemonDb.db, task.id, { worktree: existing });
      return existing;
    }
    const review = !!task.groupId && !task.untrustedEvent &&
      daemonDb.getTaskRound(task.id, task.round)?.groupStepKind === "verify";
    const worktree = createWorktree(task.workspacePath, task.workerId ?? task.id, checkForTask(task.id),
      commits, review);
    daemonDb.attachTaskWorktree(task.id, worktree);
    if (task.workerId) daemonDb.attachWorkerWorktree(task.workerId, worktree);
    if (task.workerId) initializeRunCandidate(task, worktree);
    // 独立工作树物化后立即记录 任务↔成员↔仓库↔分支↔工作树↔基线 绑定。
    bindTaskWorkspace(daemonDb.db, task.id, { worktree });
    this.host.broadcast({
      type: "worktree.created",
      taskId: task.id,
      workerId: task.workerId,
      worktreePath: worktree.worktreePath,
      branch: worktree.branch,
      baseRef: worktree.baseRef
    });
    return worktree;
  }

  private requireWorktreeTask(taskId: string): TaskRow {
    const task = daemonDb.getTask(taskId);
    if (!task) throw new Error(`任务不存在: ${taskId}`);
    if (task.isolation !== "worktree" || !task.worktreePath || !task.branchName || !task.baseRef) {
      throw new Error("该任务未使用工作树隔离");
    }
    return task;
  }

  worktreeInfoOf(task: TaskRow): WorktreeInfo {
    return {
      worktreePath: task.worktreePath!,
      branch: task.branchName!,
      baseRef: task.baseRef!,
      repoRoot: repoRootOf(task.workspacePath)
    };
  }

  /**
   * 清理旧工作树目录（设置页「Worktrees」）：
   * - 只动有明确归属的已应用 / 已丢弃目录；运行中、仍可继续、无归属一律跳过；
   * - 按任务更新时间保留最近 keep 个，keep = 0 表示不清理；
   * - 只删目录、保留分支，提交仍可通过分支恢复。
   */
  private pruneWorktrees(repoRoot: string, keepOverride?: number): { removed: string[]; skipped: string[] } {
    const keep = keepOverride ?? engineSettings.get().worktrees.keep;
    if (!Number.isInteger(keep) || keep < 0 || keep > 200) throw new Error("保留数量必须为 0–200 的整数");
    const removed: string[] = [];
    const skipped: string[] = [];
    if (keep <= 0) return { removed, skipped };

    const root = worktreeRootOf(repoRoot);
    // git 报的是真实路径（macOS 的 /var → /private/var），任务记录与工作树列表都 realpath 后再比
    const real = (target: string) => {
      try {
        return fs.realpathSync(target);
      } catch {
        return path.resolve(target);
      }
    };
    const byPath = new Map<string, ReturnType<typeof daemonDb.listTaskWorktrees>>();
    for (const task of daemonDb.listTaskWorktrees()) {
      if (!task.worktreePath) continue;
      const key = real(task.worktreePath);
      const related = byPath.get(key) ?? [];
      related.push(task);
      byPath.set(key, related);
    }
    const roots = new Set([real(root), real(worktreeRootOf(repoRoot, undefined, true))]);
    const items = listWorktrees(repoRoot)
      .map((item) => ({ ...item, worktreePath: real(item.worktreePath) }))
      .filter((item) => roots.has(path.dirname(item.worktreePath)));

    const candidates = items.filter((item) => {
      const tasks = byPath.get(item.worktreePath);
      if (!tasks?.length) return false;
      return tasks.every((task) =>
        ["completed", "failed", "cancelled"].includes(task.status) &&
        !this.tasks.state.isBusy(task.id) &&
        (task.worktreeState === "applied" || task.worktreeState === "discarded")
      );
    });
    candidates.sort(
      (a, b) => Math.max(...(byPath.get(b.worktreePath) ?? []).map((task) => task.updatedAt)) -
        Math.max(...(byPath.get(a.worktreePath) ?? []).map((task) => task.updatedAt))
    );

    for (const item of items) {
      if (!candidates.includes(item)) skipped.push(item.worktreePath);
    }
    for (const item of candidates.slice(keep)) {
      try {
        if (removeWorktreeDir(repoRoot, item.worktreePath)) removed.push(item.worktreePath);
      } catch (err) {
        console.error(`[Daemon] 清理工作树失败 ${item.worktreePath}: ${String(err)}`);
        skipped.push(item.worktreePath);
      }
    }
    return { removed, skipped };
  }

  readonly routes: TaskRoutes = {
    "worktree.diff": ({ params, reply }) => {
      const task = this.requireWorktreeTask(String(params.taskId || ""));
      const info = this.worktreeInfoOf(task);
      const res = worktreeDiff(info);
      const changes = gitChanges(info.worktreePath, { scope: "base", baseRef: info.baseRef });
      reply({
            taskId: task.id,
            branch: task.branchName,
            baseRef: task.baseRef,
            worktreePath: task.worktreePath,
            state: task.worktreeState ?? "active",
            changedFiles: res.changedFiles,
            diffStat: res.diffStat,
            diff: res.diff,
            files: changes.files,
            totalAdditions: changes.totalAdditions,
            totalDeletions: changes.totalDeletions
          });
    },
    "worktree.fileDiff": ({ params, reply }) => {
      const task = this.requireWorktreeTask(String(params.taskId || ""));
      const info = this.worktreeInfoOf(task);
      const result = gitFileDiff(info.worktreePath, {
        path: String(params.path || ""),
        scope: "base",
        baseRef: info.baseRef
      });
      reply(result);
    },
    "worktree.apply": async ({ params, reply }) => {
      if (checkForTask(String(params.taskId || ""))) await validateCheckTask(String(params.taskId));
      const task = this.requireWorktreeTask(String(params.taskId || ""));
      if (task.status === "running" || task.status === "queued" || this.tasks.state.isBusy(task.id)) {
        throw new Error("任务仍在执行中，请等待完成后再应用变更");
      }
      if (task.worktreeState !== "active") {
        throw new Error(task.worktreeState === "applied" ? "变更已应用过，请勿重复操作" : "工作树已丢弃，无可应用变更");
      }
      const info = this.worktreeInfoOf(task);
      const { result: res, receipt } = applyTaskWorktree(task, info, engineSettings.get().git.mergeStrategy);
      if (receipt) {
        refreshTaskWorkspaceBinding(daemonDb.db, task.id, { worktreeState: "applied" });
        this.host.broadcast(receipt.event, receipt.seq);
        // 设置页「Worktrees → 自动清理」：应用完成后按保留数量清掉旧工作树目录（分支保留）
        if (engineSettings.get().worktrees.autoCleanup) {
          try {
            this.pruneWorktrees(info.repoRoot);
          } catch (err) {
            console.error(`[Daemon] 工作树自动清理失败（不影响本次应用）: ${String(err)}`);
          }
        }
      }
      reply(res);
    },
    "worktree.commit": ({ params, reply }) => {
      const task = this.requireWorktreeTask(String(params.taskId || ""));
      if (task.status === "running" || task.status === "queued" || this.tasks.state.isBusy(task.id)) {
        throw new Error("任务仍在执行中，请等待完成后再提交到任务分支");
      }
      if (task.worktreeState !== "active") {
        throw new Error(task.worktreeState === "applied" ? "变更已应用过，无需再提交" : "工作树已丢弃，无可提交变更");
      }
      const info = this.worktreeInfoOf(task);
      const customMessage = typeof params.message === "string" ? params.message.trim() : "";
      const subject = (customMessage || task.prompt || task.id).replace(/\s+/g, " ").slice(0, 72);
      try {
        const res = commitWorktreeChanges(info, customMessage || `myagent(${task.id}): ${subject}`);
        reply({
              taskId: task.id,
              branch: info.branch,
              commitSha: res.commitSha ?? null,
              hasChanges: res.hasChanges,
              changedFiles: res.changedFiles,
              diffStat: res.diffStat
            });
      } catch (err) {
        if (err instanceof WorktreeCommitError) {
          const detail = err.detail ? err.detail.split(/\r?\n/)[0].trim().slice(0, 140) : "";
          throw new Error(detail ? `${err.message}：${detail}` : err.message);
        }
        throw err;
      }
    },
    "worktree.list": ({ params, remote, reply }) => {
      const repoRoot = repoRootOf(String(params.cwd || ""));
      // 只读发现顺带登记外部工作区（external / orica_orphan），不创建/修改工作树。
      try {
        recognizeExternalWorktrees(daemonDb.db, repoRoot, { worktreeRoot: worktreeRootOf(repoRoot) });
      } catch (err) {
        console.error(`[Daemon] 外部工作区识别失败: ${String(err)}`);
      }
      const tasks = daemonDb.listTaskWorktrees();
      const real = (target: string) => {
        try {
          return fs.realpathSync(target);
        } catch {
          return path.resolve(target);
        }
      };
      const byPath = new Map(
        tasks.filter((t) => t.worktreePath).map((t) => [real(t.worktreePath!), t] as const)
      );
      const items = listWorktrees(repoRoot).map((item) => {
        const task = byPath.get(real(item.worktreePath));
        return {
          ...item,
          taskId: task?.id ?? null,
          taskStatus: task?.status ?? null,
          worktreeState: task?.worktreeState ?? null,
          exists: fs.existsSync(item.worktreePath)
        };
      });
      const policy = remote ? new RemotePolicy() : undefined;
      reply({ repoRoot, worktrees: items.filter(item => !policy ||
        (item.taskId ? policy.taskId(item.taskId) : !policy.workspaceDenial(item.worktreePath))) });
    },
    "worktree.prune": ({ params, reply }) => {
      const repoRoot = repoRootOf(String(params.cwd || ""));
      const keep = params.keep === undefined ? undefined : Number(params.keep);
      reply(this.pruneWorktrees(repoRoot, keep));
    },
    "worktree.discard": ({ params, reply }) => {
      const task = this.requireWorktreeTask(String(params.taskId || ""));
      if (task.status === "running" || task.status === "queued" || this.tasks.state.isBusy(task.id)) {
        throw new Error("任务仍在执行中，请等待完成或取消后再丢弃工作树");
      }
      if (task.worktreeState === "discarded") {
        reply({ discarded: true, message: "工作树已丢弃" });
      } else {
        discardWorktree(this.worktreeInfoOf(task));
        daemonDb.setTaskWorktreeState(task.id, "discarded");
        refreshTaskWorkspaceBinding(daemonDb.db, task.id, { worktreeState: "discarded" });
        this.host.broadcast({ type: "worktree.discarded", taskId: task.id, branch: task.branchName });
        reply({ discarded: true });
      }
    }
  };
}
