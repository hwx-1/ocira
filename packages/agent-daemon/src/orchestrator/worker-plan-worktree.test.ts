import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, vi } from "vitest";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-worker-plan-"));
process.env.MYAGENT_HOME = home;
process.env.DAEMON_DB_PATH = path.join(home, "worker.db");

/**
 * worker/Bot 入口在计划批准前不得创建 worktree；统一 prepareExecution 在批准后补建并回写两侧。
 * 这里直接驱动真实 createWorkerAndLaunch，仅截断 launchTask 与 Git 副作用。
 */
test("worker 计划任务延迟 worktree，批准后回写 task/worker", async () => {
  const { DaemonControlHub } = await import("../transport/ws-server.js");
  const { daemonDb } = await import("../db/sqlite.js");
  const worktree = await import("../sandbox/git-worktree.js");

  const project = path.join(home, "project");
  fs.mkdirSync(project, { recursive: true });
  const createWorktree = vi.spyOn(worktree, "createWorktree").mockImplementation(() => ({
    worktreePath: path.join(home, "unexpected"),
    branch: "unexpected",
    baseRef: "unexpected",
    repoRoot: project
  }));

  const launchTask = vi.fn((..._args: unknown[]) => "accepted" as const);
  const fake = {
    launchTask,
    emit: vi.fn(),
    emitWorkerStatus: vi.fn(),
    workerView: vi.fn(() => ({})),
    workerCurrentInstruction: new Map(),
    groupTasks: new Map()
  };
  const createWorkerAndLaunch = (DaemonControlHub.prototype as unknown as {
    createWorkerAndLaunch: (this: unknown, params: Record<string, unknown>) => { workerId: string; taskId: string };
  }).createWorkerAndLaunch;

  const dispatched = createWorkerAndLaunch.call(fake, {
    projectPath: project,
    prompt: "实现并验证",
    effectivePrompt: "实现并验证",
    requirePlanApproval: true
  });

  assert.equal(createWorktree.mock.calls.length, 0);
  const task = daemonDb.getTask(dispatched.taskId);
  const worker = daemonDb.getWorker(dispatched.workerId);
  assert.equal(task?.worktreePath, null);
  assert.equal(worker?.worktree_path, null);
  assert.equal(task?.requirePlanApproval, 1);
  assert.equal(launchTask.mock.calls[0][2], project, "批准前先以原项目目录规划");

  // 模拟 orchestrator reviewPlan 通过后的 prepareExecution 行为（ws-server 构造参数中的同一逻辑）。
  const approvedInfo = { worktreePath: path.join(home, "wt"), branch: "myagent/task", baseRef: "abc" };
  createWorktree.mockReturnValue({ ...approvedInfo, repoRoot: project });
  const prepare = async (taskId: string) => {
    const current = daemonDb.getTask(taskId);
    if (!current || current.isolation !== "worktree" || current.worktreePath) return;
    const info = createWorktree(current.workspacePath, current.workerId ?? taskId);
    daemonDb.attachTaskWorktree(taskId, info);
    if (current.workerId) daemonDb.attachWorkerWorktree(current.workerId, info);
    return { workspaceRoot: info.worktreePath };
  };
  const prepared = await prepare(dispatched.taskId);
  assert.equal(prepared?.workspaceRoot, approvedInfo.worktreePath);
  assert.equal(createWorktree.mock.calls.length, 1);
  assert.equal(daemonDb.getTask(dispatched.taskId)?.worktreePath, approvedInfo.worktreePath);
  assert.equal(daemonDb.getWorker(dispatched.workerId)?.worktree_path, approvedInfo.worktreePath);
  assert.equal(daemonDb.getTask(dispatched.taskId)?.branchName, approvedInfo.branch);
});
