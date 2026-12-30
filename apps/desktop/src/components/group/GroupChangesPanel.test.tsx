import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { buildWorkerDiffSnapshot, type GroupWorkerDiffSnapshot } from "../../lib/group-changes";
import type { BotInfo, WorkerInfo } from "../../lib/workspace-types";
import { GroupChangesPanel } from "./GroupChangesPanel";

const noop = () => {};
const noopAsync = async () => {};

function makeWorker(overrides: Partial<WorkerInfo>): WorkerInfo {
  return {
    id: overrides.id ?? "w_fe",
    agentKind: "builtin",
    agent: null,
    botId: overrides.botId ?? "bot_fe",
    groupId: "grp_1",
    projectPath: "/repo/ocira",
    taskId: overrides.taskId ?? "task_fe",
    runId: null,
    runTaskId: null,
    worktreePath: "/repo/ocira/.git/myagent-worktrees/w_fe",
    branchName: overrides.branchName ?? "myagent/w_fe",
    baseRef: "a".repeat(40),
    state: overrides.state ?? "completed",
    round: overrides.round ?? 1,
    keepOpen: false,
    paused: false,
    queuedInstructions: 0,
    currentInstructionId: null,
    terminalId: null,
    releasedAt: null,
    createdAt: 1000,
    updatedAt: 2000
  };
}

function makeBot(id: string, name: string, expertId: string): BotInfo {
  return {
    id,
    name,
    avatar: "",
    expertId,
    persona: "",
    preferredModelId: null,
    directory: `/tmp/bots/${id}`,
    projectPath: "/repo/ocira",
    enabled: true,
    approvalMode: "policy",
    createdBy: "owner",
    createdAt: 1,
    updatedAt: 1
  };
}

const bots = new Map<string, BotInfo>([
  ["bot_fe", makeBot("bot_fe", "资深前端工程师", "fe")],
  ["bot_be", makeBot("bot_be", "资深后端工程师", "be")]
]);

const DIFF_FE = [
  "diff --git a/design/ux.md b/design/ux.md",
  "--- /dev/null",
  "+++ b/design/ux.md",
  "@@ -0,0 +1,2 @@",
  "+# UX Spec",
  "+Codex aligned"
].join("\n");

const DIFF_BE = [
  "diff --git a/design/ux.md b/design/ux.md",
  "--- a/design/ux.md",
  "+++ b/design/ux.md",
  "@@ -1,1 +1,2 @@",
  " # UX Spec",
  "+Backend note"
].join("\n");

function renderPanel(snapshots: GroupWorkerDiffSnapshot[]) {
  return renderToStaticMarkup(
    <GroupChangesPanel
      snapshots={snapshots}
      loading={false}
      bots={bots}
      onRefresh={noopAsync}
      onInspectSandbox={noop}
      onOpenTask={noop}
      onRefreshWorkers={noopAsync}
      onOpenGitCenter={noop}
      onInstructWorker={noopAsync}
    />
  );
}

describe("GroupChangesPanel (Codex two-level changes model)", () => {
  it("auto-focuses a single active worktree in the top branch delivery bar without leaking '应用沙箱' into the file header", () => {
    const snap = buildWorkerDiffSnapshot(
      makeWorker({ id: "w_fe", botId: "bot_fe", taskId: "task_fe", branchName: "myagent/w_fe" }),
      "资深前端工程师",
      { taskId: "task_fe", branch: "myagent/w_fe", state: "active", changedFiles: 1, diffStat: "", diff: DIFF_FE }
    );
    const html = renderPanel([snap]);

    expect(html).toContain("工作树分支交付栏");
    expect(html).toContain("myagent/w_fe");
    expect(html).toContain("应用到本地");
    expect(html).toContain("提交分支");
    expect(html).toContain("单栏差异视图");
    expect(html).toContain("双栏差异视图");
    expect(html).not.toContain("应用沙箱");
    expect(html).not.toContain("进入沙箱");
    expect(html).not.toContain("多个沙箱");
  });

  it("shows multi-branch overview with unified Git integration entry and keeps file inspector strictly file-scoped", () => {
    const snapFe = buildWorkerDiffSnapshot(
      makeWorker({ id: "w_fe", botId: "bot_fe", taskId: "task_fe", branchName: "myagent/w_fe" }),
      "资深前端工程师",
      { taskId: "task_fe", branch: "myagent/w_fe", state: "active", changedFiles: 1, diffStat: "", diff: DIFF_FE }
    );
    const snapBe = buildWorkerDiffSnapshot(
      makeWorker({ id: "w_be", botId: "bot_be", taskId: "task_be", branchName: "myagent/w_be" }),
      "资深后端工程师",
      { taskId: "task_be", branch: "myagent/w_be", state: "active", changedFiles: 1, diffStat: "", diff: DIFF_BE }
    );
    const html = renderPanel([snapFe, snapBe]);

    expect(html).toContain("全部工作树");
    expect(html).toContain("2 个待应用分支");
    expect(html).toContain("统一整合 (2 个分支)");
    expect(html).toContain("聚焦此分支");
    expect(html).toContain("多个工作树分支修改了此文件");
    // In all-worktrees overview, no branch-wide apply/commit action button is rendered yet.
    expect(html).not.toMatch(/应用到本地<\/button>/);
    expect(html).not.toContain("提交分支");
    expect(html).not.toContain("应用沙箱");
  });
});
