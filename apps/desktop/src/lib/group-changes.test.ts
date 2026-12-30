import { describe, expect, it } from "vitest";
import {
  aggregateGroupChanges,
  buildWorkerDiffSnapshot,
  computeWorktreeOverlap,
  listGroupWorktrees,
  selectDiffCandidateWorkers,
  worktreeKeyOf
} from "./group-changes";
import type { WorkerInfo } from "./workspace-types";

function makeWorker(overrides: Partial<WorkerInfo>): WorkerInfo {
  return {
    id: overrides.id ?? "w1",
    agentKind: "builtin",
    agent: null,
    botId: overrides.botId ?? "bot_fe",
    groupId: "grp_1",
    projectPath: "/repo",
    taskId: overrides.taskId ?? "task_1",
    runId: null,
    runTaskId: null,
    worktreePath: "worktreePath" in overrides ? (overrides.worktreePath ?? null) : "/repo/.worktrees/w1",
    branchName: overrides.branchName ?? "myagent/w1",
    baseRef: "HEAD",
    state: overrides.state ?? "completed",
    round: overrides.round ?? 1,
    keepOpen: false,
    paused: false,
    queuedInstructions: 0,
    currentInstructionId: null,
    terminalId: null,
    releasedAt: null,
    createdAt: overrides.createdAt ?? 1000,
    updatedAt: overrides.updatedAt ?? 2000
  };
}

const DIFF_A = [
  "diff --git a/apps/desktop/src/App.tsx b/apps/desktop/src/App.tsx",
  "--- a/apps/desktop/src/App.tsx",
  "+++ b/apps/desktop/src/App.tsx",
  "@@ -1,2 +1,3 @@",
  " const a = 1;",
  "+const b = 2;",
  " export default a;"
].join("\n");

const DIFF_B = [
  "diff --git a/apps/desktop/src/App.tsx b/apps/desktop/src/App.tsx",
  "--- a/apps/desktop/src/App.tsx",
  "+++ b/apps/desktop/src/App.tsx",
  "@@ -1,2 +1,2 @@",
  "-const a = 1;",
  "+const a = 99;",
  "diff --git a/packages/agent-daemon/src/index.ts b/packages/agent-daemon/src/index.ts",
  "--- /dev/null",
  "+++ b/packages/agent-daemon/src/index.ts",
  "@@ -0,0 +1,2 @@",
  "+export const ok = true;",
  "+export const v = 1;"
].join("\n");

describe("group-changes 集中变更聚合", () => {
  it("聚合多 Bot 沙箱改动、识别同文件冲突并支持按 Bot 与状态过滤", () => {
    const snapFe = buildWorkerDiffSnapshot(
      makeWorker({ id: "w_fe", botId: "bot_fe", taskId: "task_fe", round: 2 }),
      "前端主程",
      { taskId: "task_fe", branch: "myagent/fe", state: "active", changedFiles: 1, diffStat: "", diff: DIFF_A }
    );
    const snapBe = buildWorkerDiffSnapshot(
      makeWorker({ id: "w_be", botId: "bot_be", taskId: "task_be", round: 1 }),
      "后端主程",
      { taskId: "task_be", branch: "myagent/be", state: "active", changedFiles: 2, diffStat: "", diff: DIFF_B }
    );
    const snapApplied = buildWorkerDiffSnapshot(
      makeWorker({ id: "w_old", botId: "bot_fe", taskId: "task_old", round: 1 }),
      "前端主程",
      { taskId: "task_old", branch: "myagent/old", state: "applied", changedFiles: 1, diffStat: "", diff: DIFF_A }
    );

    const activeOnly = aggregateGroupChanges([snapFe, snapBe, snapApplied]);
    expect(activeOnly.totalFiles).toBe(2);
    expect(activeOnly.conflictFileCount).toBe(1);
    expect(activeOnly.activeWorktreeCount).toBe(2);
    expect(activeOnly.activeSandboxCount).toBe(2);
    // 冲突文件优先排在第一位
    expect(activeOnly.files[0].path).toBe("apps/desktop/src/App.tsx");
    expect(activeOnly.files[0].hasConflict).toBe(true);
    expect(activeOnly.files[0].touches).toHaveLength(2);
    expect(activeOnly.files[1].path).toBe("packages/agent-daemon/src/index.ts");
    expect(activeOnly.files[1].status).toBe("A");

    // 列出工作树分支清单并计算跨分支重叠文件
    const worktrees = listGroupWorktrees([snapFe, snapBe, snapApplied]);
    expect(worktrees).toHaveLength(2);
    expect(worktrees[0].overlapPaths).toEqual(["apps/desktop/src/App.tsx"]);
    expect(computeWorktreeOverlap(snapFe, [snapFe, snapBe, snapApplied])).toEqual(["apps/desktop/src/App.tsx"]);

    // 按指定工作树分支聚焦过滤（Codex 单分支审阅模式）
    const byBranch = aggregateGroupChanges([snapFe, snapBe, snapApplied], { worktreeKey: worktreeKeyOf(snapBe) });
    expect(byBranch.totalFiles).toBe(2);
    expect(byBranch.activeWorktreeCount).toBe(1);
    expect(byBranch.files.every((f) => f.touches.every((t) => t.taskId === "task_be"))).toBe(true);

    // 支持按分支名关键词筛选
    const byBranchQuery = aggregateGroupChanges([snapFe, snapBe, snapApplied], { query: "myagent/be" });
    expect(byBranchQuery.totalFiles).toBe(2);

    // 按 Bot 筛选
    const feOnly = aggregateGroupChanges([snapFe, snapBe, snapApplied], { botFilter: "bot_fe" });
    expect(feOnly.totalFiles).toBe(1);
    expect(feOnly.files[0].hasConflict).toBe(false);

    // 包含已应用工作树
    const withApplied = aggregateGroupChanges([snapFe, snapApplied], { includeApplied: true });
    expect(withApplied.files[0].touches).toHaveLength(2);
    expect(withApplied.files[0].hasConflict).toBe(false);
  });

  it("候选 worker 挑选按 taskId 去重并优先未释放沙箱", () => {
    const selected = selectDiffCandidateWorkers([
      makeWorker({ id: "w_rel", taskId: "t1", state: "released", updatedAt: 9000 }),
      makeWorker({ id: "w_act", taskId: "t2", state: "completed", updatedAt: 5000 }),
      makeWorker({ id: "w_dup", taskId: "t2", state: "completed", updatedAt: 4000 }),
      makeWorker({ id: "w_nowt", taskId: "t3", worktreePath: null })
    ]);
    expect(selected.map((w) => w.id)).toEqual(["w_act", "w_rel"]);
  });
});

it("uses Git status rather than hunk shape and includes files omitted from the preview", () => {
  const snapshot = buildWorkerDiffSnapshot(makeWorker({}), "阿蓝", {
    taskId: "task_1", branch: "test", changedFiles: 4, state: "active", diffStat: "",
    diff: ["diff --git a/added.ts b/added.ts", "@@ -0,0 +1,2 @@", "+x", "+y"].join("\n"),
    files: [
      { path: "added.ts", status: " M", additions: 2 },
      { path: "new.ts", status: "??", additions: 10 },
      { path: "icon.png", status: "R100" },
      { path: "obsolete.ts", status: "D", deletions: 6 }
    ]
  });
  const result = aggregateGroupChanges([snapshot]);
  expect(result.totalAdditions).toBe(12);
  expect(result.totalDeletions).toBe(6);
  expect(Object.fromEntries(result.files.map(file => [file.path, file.status]))).toEqual({
    "added.ts": "M", "new.ts": "?", "icon.png": "R", "obsolete.ts": "D"
  });
  expect(result.files.find(f => f.path === "new.ts")?.touches[0].file.incomplete).toBe(true);
});
