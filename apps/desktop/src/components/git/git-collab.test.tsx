import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { GitOperationReceipt } from "@myagent/protocol-sdk";

vi.mock("../changes/ChangesWorkspace", () => ({
  ChangesWorkspace: () => React.createElement("div", { "data-mock-changes-workspace": "true" }, "MockChangesWorkspace")
}));

import type { ApprovalItem } from "../../lib/workspace-types";
import { DecisionCard, DecisionContext } from "../visual/DecisionCard";
import { GitCollabWorkspace } from "./GitCollabWorkspace";
import { WorktreeBranchList } from "./WorktreeBranchList";
import { GitDetailActions } from "./GitDetailActions";
import { RepoOverviewHeader } from "./RepoOverviewHeader";
import { GitConflictBanner } from "./GitConflictBanner";
import { GitExecutionProgress } from "./GitExecutionProgress";
import { GitPlanDrawer } from "./GitPlanDrawer";
import { GitResultReport } from "./GitResultReport";
import { GitSecondaryConfirmModal } from "./GitSecondaryConfirmModal";
import {
  canCommitWorktree,
  canMergeBranch,
  canPushBranchLike,
  createMockCollabStatus,
  createMockCommitPlan,
  createMockDiscardPlan,
  createMockMergePlan,
  createMockPushPlan,
  filterOrphanBranches,
  filterWorktrees,
  formatBranchDisplayName,
  formatFourPartError,
  localBranches,
  receiptSummary,
  remoteBranches
} from "./git-collab-model";

const projects = [{ path: "/Users/dev/ocira", name: "ocira", createdAt: 0 }];

function renderBranchTab(status: ReturnType<typeof createMockCollabStatus>) {
  return renderToStaticMarkup(
    <WorktreeBranchList
      tab="branches" setTab={vi.fn()} worktrees={status.worktrees} branches={status.branches}
      totalTrees={status.worktrees.length} totalBranches={status.branches.length}
      defaultMergeTarget="main" protectedBranches={status.repo.protectedBranches} readOnly={false}
      filter="all" onClearFilter={vi.fn()} checkedWorktrees={new Set()} onToggleCheck={vi.fn()}
      onSelectWorktree={vi.fn()} onSelectBranch={vi.fn()} onRetryAccess={vi.fn()}
    />
  );
}

describe("Git 协同管理中心 — 全状态矩阵与动作隔离", () => {
  it("加载态展示骨架占位与只读扫描提示", () => {
    const html = renderToStaticMarkup(
      <GitCollabWorkspace
        connected={true}
        projects={projects}
        tasks={[]}
        selectedTaskId={null}
        onFollowUp={vi.fn()}
        initialStatus={null}
        initialLoadPhase="loading"
      />
    );
    expect(html).toContain("正在扫描共享仓库与工作树");
    expect(html).toContain("animate-pulse");
  });

  it("空数据态：未添加项目与非 Git 仓库分别给出清晰指引", () => {
    const emptyProjectsHtml = renderToStaticMarkup(
      <GitCollabWorkspace
        connected={true}
        projects={[]}
        tasks={[]}
        selectedTaskId={null}
        onFollowUp={vi.fn()}
        initialStatus={null}
        initialLoadPhase="idle"
      />
    );
    expect(emptyProjectsHtml).toContain("尚未添加项目");

    const notRepoHtml = renderToStaticMarkup(
      <GitCollabWorkspace
        connected={true}
        projects={projects}
        tasks={[]}
        selectedTaskId={null}
        onFollowUp={vi.fn()}
        initialStatus={null}
        initialLoadPhase="error"
        initialLoadError={{ code: "NOT_A_REPO", message: "not a git repository" }}
      />
    );
    expect(notRepoHtml).toContain("当前目录未初始化 Git 仓库");
  });

  it("严格分列五类状态计数，区分未跟踪/未设上游/已合并/不可访问/无工作树分支，且跨克隆给出提示", () => {
    const status = createMockCollabStatus();
    const html = renderToStaticMarkup(
      <GitCollabWorkspace
        connected={true}
        projects={projects}
        tasks={[]}
        selectedTaskId={null}
        onFollowUp={vi.fn()}
        initialStatus={status}
        initialLoadPhase="ready"
        initialCrossCloneHint="独立克隆仓库（非共享 worktree）无法直接本地合并，请先经远端推送与同步。"
      />
    );

    // 概览只显示选择框，批量提交在选中工作树后出现，单个分支操作位于详情。
    expect(html).toContain('aria-label="选择工作树 主工作树"');
    expect(html).not.toContain("统一提交…");
    expect(html).not.toContain("提交改动…");
    expect(html).not.toContain("远程推送…");
    const selected = renderToStaticMarkup(
      <RepoOverviewHeader options={[]} selectedRepoPath={projects[0].path} status={status}
        connected loading={false} refreshing={false} onRefresh={vi.fn()} onSelectRepo={vi.fn()}
        filter="all" filterCounts={{ all: 6, dirty: 3, unpushed: 3, conflict: 0, inaccessible: 1 }}
        onFilterChange={vi.fn()} selectedBatchCount={2} onClearBatchSelection={vi.fn()}
        onOpenCommitPlan={vi.fn()} onOpenHistory={vi.fn()} onOpenParallel={vi.fn()} />
    );
    expect(selected).toContain("已选 2 个工作树");
    expect(selected).toContain("统一提交…");
    const detail = renderToStaticMarkup(
      <GitDetailActions worktree={status.worktrees[1]} branch={status.branches[1]} target="main"
        readOnly={false} commit={vi.fn()} merge={vi.fn()} push={vi.fn()} pullRequest={vi.fn()} notify={vi.fn()} />
    );
    expect(detail).toContain("提交改动…");
    expect(detail).toContain('aria-label="分支操作"');
    expect(canMergeBranch(status.branches[1], "main", { repoIsolated: false }).allowed).toBe(true);

    // 五类状态独立计数与语义
    expect(html).toContain("未提交 3"); // main: staged 1 + unstaged 2（绝不含 untracked 1）
    expect(html).toContain("未跟踪 1");
    expect(html).toContain("未设上游");
    expect(html).toContain("领先远端 2");
    expect(html).toContain("落后远端 1");
    expect(html).toContain("已提交 2");

    // 任务关联与外部工具标识
    expect(html).toContain("Orica 任务 #k_fe01");
    expect(html).toContain("外部工具工作树");
    expect(html).toContain("受保护");

    // 不可访问工作树：提供重试定位，不显示未实现的移除登记操作
    expect(html).toContain("无法访问");
    expect(html).toContain("目录已被移走或删除");
    expect(html).toContain("重试定位");
    expect(html).not.toContain("移除登记");

    const branches = renderBranchTab(status);
    expect(branches).toContain("deepseek/orphan-fix");
    expect(branches).toContain(" · 无工作树");
    expect(branches).toContain("已合入 main");
    expect(html).toContain("独立克隆仓库（非共享 worktree）无法直接本地合并");

    // 筛选纯函数核验
    expect(filterWorktrees(status.worktrees, "inaccessible")).toHaveLength(1);
    expect(filterWorktrees(status.worktrees, "dirty")).toHaveLength(3);
    expect(filterOrphanBranches(status.branches, "all")).toHaveLength(2);
    expect(filterOrphanBranches(status.branches, "dirty")).toHaveLength(0);
    expect(filterOrphanBranches(status.branches, "unpushed", "main")).toHaveLength(0);
    expect(html).not.toContain("MockChangesWorkspace");
    expect(html).not.toContain("deepseek/orphan-fix");
  });

  it("隔离仓库（isolated=true）展示只读横幅并物理移除全部写操作按钮", () => {
    const base = createMockCollabStatus();
    const isolatedStatus = {
      ...base,
      repo: { ...base.repo, isolated: true, isolatedReason: "tmpdir" as const }
    };
    const html = renderToStaticMarkup(
      <GitCollabWorkspace
        connected={true}
        projects={projects}
        tasks={[]}
        selectedTaskId={null}
        onFollowUp={vi.fn()}
        initialStatus={isolatedStatus}
        initialLoadPhase="ready"
      />
    );
    expect(html).toContain("隔离环境，仅查看");
    expect(html).toContain("位于临时沙箱目录");
    expect(html).not.toContain("统一提交…");
    expect(html).not.toContain("集成合并…");
    expect(html).not.toContain("远程推送…");
    expect(html).not.toContain("丢弃改动…");
  });

  it("引擎断连时显示缓存未核实横幅并禁用刷新与写按钮", () => {
    const status = createMockCollabStatus();
    const html = renderToStaticMarkup(
      <GitCollabWorkspace
        connected={false}
        projects={projects}
        tasks={[]}
        selectedTaskId={null}
        onFollowUp={vi.fn()}
        initialStatus={status}
        initialLoadPhase="ready"
      />
    );
    expect(html).toContain("本机引擎连接已断开");
    expect(html).toContain("当前展示上次缓存状态（未核实）");
  });

  it("权限/前置规则辅助函数：不可访问、隔离、冲突与已合并均正确阻断", () => {
    const status = createMockCollabStatus();
    const missingWt = status.worktrees[3];
    expect(canCommitWorktree(missingWt, false).allowed).toBe(false);
    expect(canCommitWorktree(status.worktrees[0], true).allowed).toBe(false);

    const alreadyMerged = status.branches.find((b) => b.name === "feat/already-merged");
    expect(canMergeBranch(alreadyMerged, "main", { repoIsolated: false }).allowed).toBe(false);

    expect(
      canPushBranchLike("main", 0, "origin/main", 0, { repoIsolated: false, accessOk: true }).allowed
    ).toBe(false);
    expect(
      canPushBranchLike("myagent/task_fe01", null, null, 2, { repoIsolated: false, accessOk: true }).allowed
    ).toBe(true);
  });

  it("远端追踪分支（refs/remotes/*）不混入本地分支列表，在分支页展示短名且不伪报未设上游", () => {
    const base = createMockCollabStatus();
    const withRemoteRefs = {
      ...base,
      branches: [
        ...base.branches,
        {
          name: "refs/remotes/origin/fix/app-login-filter",
          sha: "15eecf31234567890abcdef1234567890abcdef1",
          upstream: null,
          ahead: null,
          behind: null,
          worktrees: [],
          protected: false,
          mergedInto: { main: true }
        },
        {
          name: "refs/remotes/origin/kiros/store-release-1.0.1",
          sha: "329f6f61234567890abcdef1234567890abcdef1",
          upstream: null,
          ahead: null,
          behind: null,
          worktrees: [],
          protected: false,
          mergedInto: { main: true }
        }
      ]
    };

    expect(localBranches(withRemoteRefs.branches)).toHaveLength(base.branches.length);
    expect(remoteBranches(withRemoteRefs.branches)).toHaveLength(2);
    expect(filterOrphanBranches(withRemoteRefs.branches, "all")).toHaveLength(2);
    expect(formatBranchDisplayName("refs/remotes/origin/fix/app-login-filter")).toBe("origin/fix/app-login-filter");

    const html = renderToStaticMarkup(
      <GitCollabWorkspace
        connected={true}
        projects={projects}
        tasks={[]}
        selectedTaskId={null}
        onFollowUp={vi.fn()}
        initialStatus={withRemoteRefs}
        initialLoadPhase="ready"
      />
    );
    expect(html).not.toContain("refs/remotes/origin/fix/app-login-filter");
    expect(html).not.toContain("origin/fix/app-login-filter");
    const branches = renderBranchTab({ ...withRemoteRefs, branches: remoteBranches(withRemoteRefs.branches) });
    expect(branches).not.toContain("refs/remotes/");
    expect(branches).toContain("origin/fix/app-login-filter");
    expect(branches).toContain("origin/kiros/store-release-1.0.1");
    expect(branches.match(/>远端分支</g)).toHaveLength(2);
    expect(branches).not.toContain("未设上游");
  });

  it("放大/缩小按钮根据 expanded 状态切换图标与无障碍标签，避免放大后无法缩小", () => {
    const status = createMockCollabStatus();
    const collapsedHtml = renderToStaticMarkup(
      <GitCollabWorkspace
        connected={true}
        projects={projects}
        tasks={[]}
        selectedTaskId={null}
        onFollowUp={vi.fn()}
        onExpand={vi.fn()}
        expanded={false}
        initialStatus={status}
        initialLoadPhase="ready"
      />
    );
    expect(collapsedHtml).toContain('aria-label="放大 Git 协同面板"');
    expect(collapsedHtml).toContain('aria-pressed="false"');

    const expandedHtml = renderToStaticMarkup(
      <GitCollabWorkspace
        connected={true}
        projects={projects}
        tasks={[]}
        selectedTaskId={null}
        onFollowUp={vi.fn()}
        onExpand={vi.fn()}
        expanded={true}
        initialStatus={status}
        initialLoadPhase="ready"
      />
    );
    expect(expandedHtml).toContain('aria-label="缩小 Git 协同面板"');
    expect(expandedHtml).toContain('aria-pressed="true"');
  });

  it("干净的零提交工作树即使未设上游也不误报未推送或产生黄色未设上游噪音", () => {
    const base = createMockCollabStatus();
    const cleanOnly = {
      ...base,
      worktrees: [
        {
          ...base.worktrees[1],
          worktreePath: "/Users/dev/ocira/.git/myagent-worktrees/task_clean",
          branch: "myagent/task_clean",
          taskId: "task_clean",
          taskTitle: "干净空工作树",
          upstream: null,
          counts: { staged: 0, unstaged: 0, untracked: 0, conflict: 0, committed: 0, unpushed: null, behind: null }
        }
      ],
      branches: [
        {
          name: "myagent/task_clean",
          sha: "1111111111111111111111111111111111111111",
          upstream: null,
          ahead: null,
          behind: null,
          worktrees: ["/Users/dev/ocira/.git/myagent-worktrees/task_clean"],
          protected: false,
          mergedInto: { main: true }
        }
      ],
      summary: { worktrees: 1, branches: 1, pendingTracked: 0, unpushedBranches: 0, conflicts: 0, inaccessible: 0 }
    };

    expect(filterWorktrees(cleanOnly.worktrees, "unpushed")).toHaveLength(0);
    const html = renderToStaticMarkup(
      <GitCollabWorkspace
        connected={true}
        projects={projects}
        tasks={[]}
        selectedTaskId={null}
        onFollowUp={vi.fn()}
        initialStatus={cleanOnly}
        initialLoadPhase="ready"
      />
    );
    expect(html).toContain("没有待提交或待推送的改动");
    expect(html).toContain("无新改动");
    expect(html).not.toContain(">未设上游<");
    expect(html).not.toContain("查看差异");
  });
});

describe("统一 8 要素整合计划确认卡与强确认弹窗", () => {
  it("提交确认卡包含 8 要素、副作用四宫格、明确排除说明，且未跟踪文件默认不勾选", () => {
    const plan = createMockCommitPlan();
    const html = renderToStaticMarkup(
      <GitPlanDrawer
        plan={plan}
        connected={true}
        onReloadPlan={vi.fn()}
        onCancel={vi.fn()}
        onExecuteCommit={vi.fn()}
        onExecuteMerge={vi.fn()}
        onExecutePush={vi.fn()}
        onExecuteDiscard={vi.fn()}
      />
    );
    expect(html).toContain("将提交 · 2 个工作树（仅本地，不推送）");
    expect(html).toContain("包含外部工具工作树");
    expect(html).toContain("改动工作区文件");
    expect(html).toContain("生成新提交");
    expect(html).toContain("离开本机（上传远端）");
    expect(html).toContain("可撤销性");
    expect(html).toContain("明确不会处理");
    expect(html).toContain("未跟踪文件");
    expect(html).toContain("默认不纳入提交");
    expect(html).toContain("基于快照");
    expect(html).toContain("取消（不执行）");
  });

  it("合并确认卡展示源→目标、受保护分支提示、冲突预检暂停与临时集成分支选项", () => {
    const conflictPlan = createMockMergePlan({
      wouldConflict: true,
      conflicts: ["apps/desktop/src/components/RightDock.tsx", "apps/desktop/src/styles/codex.css"],
      blockReason: undefined
    });
    const html = renderToStaticMarkup(
      <GitPlanDrawer
        plan={conflictPlan}
        connected={true}
        onReloadPlan={vi.fn()}
        onCancel={vi.fn()}
        onExecuteCommit={vi.fn()}
        onExecuteMerge={vi.fn()}
        onExecutePush={vi.fn()}
        onExecuteDiscard={vi.fn()}
      />
    );
    expect(html).toContain("将本地合并（不推送至远端）");
    expect(html).toContain("codex/ui-polish");
    expect(html).toContain("受保护分支 · 需二次确认");
    expect(html).toContain("合并预检发现 2 个冲突文件");
    expect(html).toContain("请先解决分支冲突");
    expect(html).not.toContain("仍尝试合并");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>确认合并…/);

    const dirtyBlocked = createMockMergePlan({
      targetDirty: true,
      blockReason: { code: "BLOCKED_DIRTY", message: "目标工作树存在未提交改动" }
    });
    const blockedHtml = renderToStaticMarkup(
      <GitPlanDrawer
        plan={dirtyBlocked}
        connected={true}
        onReloadPlan={vi.fn()}
        onCancel={vi.fn()}
        onExecuteCommit={vi.fn()}
        onExecuteMerge={vi.fn()}
        onExecutePush={vi.fn()}
        onExecuteDiscard={vi.fn()}
      />
    );
    expect(blockedHtml).toContain("预检阻断");
    expect(blockedHtml).toContain("不会自动 stash");
  });

  it("推送确认卡显式标注离开本机与禁用 --force；丢弃确认卡标注不可撤销", () => {
    const pushHtml = renderToStaticMarkup(
      <GitPlanDrawer
        plan={createMockPushPlan({ createsRemoteBranch: true, targetProtected: true, requiresSecondConfirm: true })}
        connected={true}
        onReloadPlan={vi.fn()}
        onCancel={vi.fn()}
        onExecuteCommit={vi.fn()}
        onExecuteMerge={vi.fn()}
        onExecutePush={vi.fn()}
        onExecuteDiscard={vi.fn()}
      />
    );
    expect(pushHtml).toContain("将推送至远端");
    expect(pushHtml).toContain("--force");
    expect(pushHtml).toContain("新建远端分支");

    const discardHtml = renderToStaticMarkup(
      <GitPlanDrawer
        plan={createMockDiscardPlan()}
        connected={true}
        onReloadPlan={vi.fn()}
        onCancel={vi.fn()}
        onExecuteCommit={vi.fn()}
        onExecuteMerge={vi.fn()}
        onExecutePush={vi.fn()}
        onExecuteDiscard={vi.fn()}
      />
    );
    expect(discardHtml).toContain("将永久丢弃改动（不可撤销）");
    expect(discardHtml).toContain("不可撤销");
  });

  it("并发修改（PLAN_STALE）展示四段式失效横幅并永久禁用旧确认卡主按钮", () => {
    const html = renderToStaticMarkup(
      <GitPlanDrawer
        plan={createMockCommitPlan()}
        connected={true}
        staleError={{ code: "PLAN_STALE", message: "分支 codex/ui-polish 新增 1 个提交" }}
        onReloadPlan={vi.fn()}
        onCancel={vi.fn()}
        onExecuteCommit={vi.fn()}
        onExecuteMerge={vi.fn()}
        onExecutePush={vi.fn()}
        onExecuteDiscard={vi.fn()}
      />
    );
    expect(html).toContain("目标状态已变化，旧确认卡已自动失效");
    expect(html).toContain("重新加载最新状态并生成新确认卡");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>分别提交到本地/);
  });

  it("二次强确认弹窗提供 data-secondary-cancel 默认取消焦点与不可撤销提示", () => {
    const html = renderToStaticMarkup(
      <GitSecondaryConfirmModal
        open={true}
        config={{
          tone: "danger",
          title: "强确认：永久丢弃工作区改动",
          description: "仅处理选定文件",
          details: ["[恢复] src/a.ts", "[删除] notes/tmp.log"],
          irreversibleNote: "此操作不可撤销",
          acknowledgementLabel: "我已知晓此操作不可撤销",
          confirmLabel: "确认永久丢弃改动"
        }}
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
      />
    );
    expect(html).toContain('role="alertdialog"');
    expect(html).toContain("data-secondary-cancel");
    expect(html).toContain("此操作不可撤销");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>确认永久丢弃改动/);
  });
});

describe("冲突处置、执行进度、部分失败独立回执与待核实对账", () => {
  it("GitConflictBanner 遵循四段式文案并提供在编辑器打开/重新检测/放弃合并入口", () => {
    const html = renderToStaticMarkup(
      <GitConflictBanner
        title="合并 feat/codex-ui → main 在 2 个文件发生冲突"
        worktreePath="/Users/dev/ocira"
        otherWorktreesCount={2}
        conflictPaths={["apps/desktop/src/components/RightDock.tsx", "apps/desktop/src/styles/codex.css"]}
        onOpenFile={vi.fn()}
        onRecheck={vi.fn()}
        onAbortMerge={vi.fn()}
      />
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain("影响范围");
    expect(html).toContain("其余 2 个工作树未受影响");
    expect(html).toContain("合并已停止，未生成合并提交，未推送至远端");
    expect(html).toContain("在编辑器打开");
    expect(html).toContain("放弃本次合并并恢复原状");
  });

  it("GitExecutionProgress 在断线时转入待核实并禁止自动重放", () => {
    const uncertainReceipt: GitOperationReceipt = {
      operationId: "op_push_001",
      planId: "plan_push_001",
      action: "push",
      state: "uncertain",
      targets: [{ targetKey: "tk_push_codex", branch: "codex/ui-polish", status: "uncertain", retryable: false }],
      startedAt: Date.now()
    };
    const html = renderToStaticMarkup(
      <GitExecutionProgress
        action="push"
        phase="uncertain"
        receipt={uncertainReceipt}
        disconnected={false}
        onReconcile={vi.fn()}
      />
    );
    expect(html).toContain("操作结果待核实");
    expect(html).toContain("系统未自动重复执行");
    expect(html).toContain("重连并核对状态");
  });

  it("GitResultReport 展示部分失败逐项回执、保留成功结果、提供仅重试失败项与独立推送衔接", () => {
    const partialReceipt: GitOperationReceipt = {
      operationId: "op_commit_002",
      planId: "plan_commit_001",
      action: "commit",
      state: "failed",
      targets: [
        {
          targetKey: "tk_task_fe01",
          worktreePath: "/Users/dev/ocira/.git/myagent-worktrees/worker_fe01",
          branch: "myagent/task_fe01",
          status: "done",
          beforeSha: "1111111",
          afterSha: "2222222",
          files: 2,
          retryable: false
        },
        {
          targetKey: "tk_codex_ui",
          worktreePath: "/Users/dev/worktrees/codex-ui",
          branch: "codex/ui-polish",
          status: "failed",
          error: {
            code: "HOOK_FAILED",
            message: "pre-commit eslint failed",
            detail: { remoteOutput: "src/app.tsx:12 unexpected any" }
          },
          retryable: true
        }
      ],
      startedAt: Date.now() - 2000,
      finishedAt: Date.now()
    };
    const summary = receiptSummary(partialReceipt);
    expect(summary.partialFailure).toBe(true);
    expect(summary.retryableTargets).toHaveLength(1);

    const html = renderToStaticMarkup(
      <GitResultReport
        receipt={partialReceipt}
        onRetryFailed={vi.fn()}
        onGoToPush={vi.fn()}
        onDone={vi.fn()}
      />
    );
    expect(html).toContain("部分完成：1 成功，1 失败");
    expect(html).toContain("已保留暂存区与工作区改动，其他工作树的提交结果不受影响");
    expect(html).toContain("仅重试失败项 (1)");
    expect(html).toContain("去推送已提交分支…");
  });

  it("四段式错误格式化覆盖缺身份、非快进推送与远程只读拦截", () => {
    expect(formatFourPartError({ code: "IDENTITY_MISSING", message: "" }).nextStep).toContain("git config user.name");
    expect(formatFourPartError({ code: "PUSH_NOT_FAST_FORWARD", message: "" }).sideEffect).toContain("--force");
    expect(formatFourPartError({ code: "REMOTE_WRITE_DISABLED", message: "" }).what).toContain("远程只读");
  });
});

describe("DecisionCard 挂载 Git 自然语言澄清与 Bot 人工审批", () => {
  const renderDecision = (approval: ApprovalItem) =>
    renderToStaticMarkup(
      <DecisionContext.Provider
        value={{
          details: {},
          approvals: [approval],
          approvalsReady: true,
          connected: true,
          busy: {},
          ensureDetail: vi.fn(),
          refresh: vi.fn(),
          resolve: vi.fn()
        }}
      >
        <DecisionCard tasks={[{ id: approval.taskId, status: "running", label: "跨编辑器 Git 协同" }]} />
      </DecisionContext.Provider>
    );

  it("群内 Bot 发起的推送审批展示来源、分支映射、指纹且默认不预选允许", () => {
    const html = renderDecision({
      approvalId: "apr_git_push",
      taskId: "task_bot_1",
      actionType: "git.push",
      summary: "推送分支 codex/ui-polish 至 origin",
      payload: {
        planId: "plan_push_001",
        planFingerprint: "fp_push_99887766",
        action: "push",
        repoName: "ocira",
        repoPath: "/Users/dev/ocira",
        botName: "前端工程师",
        targets: [
          {
            targetKey: "tk_1",
            branch: "codex/ui-polish",
            remote: "origin",
            remoteBranch: "codex/ui-polish",
            targetProtected: false
          }
        ],
        excludesSummary: "其余分支不受影响"
      }
    });
    expect(html).toContain("远程推送（禁用 --force）");
    expect(html).toContain("由 @前端工程师 请求 · 需人工审批");
    expect(html).toContain("codex/ui-polish → origin/codex/ui-polish");
    expect(html).toContain("指纹 fp_push_99");
    expect(html).not.toMatch(/<input[^>]* checked=/);
  });

  it("多项目歧义澄清默认不预选任何仓库；过期/并发失效审批阻断允许选项", () => {
    const multiRepoHtml = renderDecision({
      approvalId: "apr_clarify",
      taskId: "task_nlq_1",
      actionType: "git.clarify",
      summary: "请选择要操作的仓库",
      payload: {
        clarification: {
          reason: "multiple_repos",
          candidates: [
            { repoId: "repo_1", label: "ocira", subtitle: "/Users/dev/ocira" },
            { repoId: "repo_2", label: "website", subtitle: "/Users/dev/website" }
          ]
        }
      }
    });
    expect(multiRepoHtml).toContain("请选择要操作的共享仓库（默认不预选");
    expect(multiRepoHtml).not.toMatch(/<input[^>]* checked=/);

    const staleHtml = renderDecision({
      approvalId: "apr_stale",
      taskId: "task_bot_2",
      actionType: "git.commit",
      summary: "提交改动",
      payload: {
        planId: "plan_old",
        planFingerprint: "fp_old",
        stale: true
      }
    });
    expect(staleHtml).toContain("目标仓库快照已变化，当前审批已作废");
    expect(staleHtml).toContain("操作详情不完整");
  });
});
