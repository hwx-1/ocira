import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  GIT_COLLAB_RPC_METHODS,
  REMOTE_CAPABILITIES,
  RpcError,
  type GitOperationPlan,
  type GitOperationReceipt
} from "@myagent/protocol-sdk";
import {
  chatGitDecisionTasks,
  decisionQueue,
  extractGitPlanIdsFromText,
  reviewable
} from "../../lib/decision-queue";
import type { ApprovalItem, TaskDetail } from "../../lib/workspace-types";
import { DecisionCard, DecisionContext } from "../visual/DecisionCard";
import { GitCollabWorkspace } from "./GitCollabWorkspace";
import {
  createMockCollabStatus,
  createMockCommitPlan,
  createMockMergePlan,
  createMockPushPlan,
  executePreviewedCommit,
  extractGitCollabError,
  formatFourPartError,
  isCommitTarget,
  outcomeUnknown,
  type GitCollabClient
} from "./git-collab-model";
import { GitPlanDrawer } from "./GitPlanDrawer";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../../../../..");

function createRealBackendNlqApproval(overrides?: Partial<ApprovalItem>): ApprovalItem {
  const commitPlan = createMockCommitPlan({
    planId: "plan_nlq_real_001",
    planFingerprint: "fp_nlq_agg_99887766",
    message: "fix(git): 对齐自然语言审批载荷"
  });
  const firstTarget = commitPlan.targets.filter(isCommitTarget)[0];
  return {
    approvalId: "git_11111111-2222-3333-4444-555555555555",
    taskId: `git:${commitPlan.repo.repoId}`,
    actionType: "git.commit",
    riskLevel: "high",
    summary: `${commitPlan.repo.name} · commit · 请核对目标与快照`,
    payload: {
      identity: "owner_digest_abc",
      conversation: "conv_digest_xyz",
      effects: commitPlan.effects,
      excludes: commitPlan.excludes,
      planId: commitPlan.planId,
      planFingerprint: commitPlan.planFingerprint,
      action: "commit",
      repoId: commitPlan.repo.repoId,
      targets: [
        {
          targetKey: firstTarget.targetKey,
          paths: [firstTarget.files[0].path]
        }
      ],
      expiresAt: commitPlan.expiresAt,
      details: [firstTarget],
      message: commitPlan.message,
      key: "payload_digest_001"
    },
    ...overrides
  };
}

function renderDecisionWith(approvals: ApprovalItem[], tasks: Array<{ id: string; status: string; label?: string }>, details: Record<string, TaskDetail> = {}) {
  return renderToStaticMarkup(
    <DecisionContext.Provider
      value={{
        details,
        approvals,
        approvalsReady: true,
        connected: true,
        busy: {},
        ensureDetail: vi.fn(),
        refresh: vi.fn(),
        resolve: vi.fn()
      }}
    >
      <DecisionCard tasks={tasks} />
    </DecisionContext.Provider>
  );
}

describe("前端 SDK 引用与真实后端契约对齐核验", () => {
  it("桌面端与 Web 端 SDK 解析指向当前工作树源码，不依赖其他工作树的旧 dist", () => {
    const desktopVite = fs.readFileSync(path.join(repoRoot, "apps/desktop/vite.config.ts"), "utf8");
    const desktopTs = fs.readFileSync(path.join(repoRoot, "apps/desktop/tsconfig.json"), "utf8");
    const webNext = fs.readFileSync(path.join(repoRoot, "apps/web/next.config.ts"), "utf8");
    const webTs = fs.readFileSync(path.join(repoRoot, "apps/web/tsconfig.json"), "utf8");

    expect(desktopVite).toContain("../../packages/protocol-sdk/src/index.ts");
    expect(desktopTs).toContain("../../packages/protocol-sdk/src/index.ts");
    expect(webNext).toContain("../../packages/protocol-sdk/src/index.ts");
    expect(webTs).toContain("../../packages/protocol-sdk/src/index.ts");

    // 验证实际运行时导入的常量与本工作树 packages/protocol-sdk/src 一致
    expect(GIT_COLLAB_RPC_METHODS.status).toBe("collab.status");
    expect(GIT_COLLAB_RPC_METHODS.reconcile).toBe("collab.reconcile");
    expect(GIT_COLLAB_RPC_METHODS.approvalCancel).toBe("git.approvalCancel");
  });

  it("核对可选 RPC：collab.worktreeForget、git.mergeAbort、remote.git.write.v1 未在后端开放，前端不呈现假可执行入口", () => {
    const rpcValues = Object.values(GIT_COLLAB_RPC_METHODS) as string[];
    expect(rpcValues).not.toContain("collab.worktreeForget");
    expect(rpcValues).not.toContain("git.mergeAbort");
    expect((REMOTE_CAPABILITIES as readonly string[]).includes("remote.git.write.v1")).toBe(false);

    // 后端未开放 worktreeForget / mergeAbort / discardExecute，确认真实源码不调用或暴露对应假入口
    const workspaceSrc = fs.readFileSync(path.join(__dirname, "GitCollabWorkspace.tsx"), "utf8");
    const rowSrc = fs.readFileSync(path.join(__dirname, "WorktreeRow.tsx"), "utf8");
    const webRemotePageSrc = fs.readFileSync(path.join(repoRoot, "apps/web/src/app/remote/page.tsx"), "utf8");

    expect(workspaceSrc).not.toContain("collab.worktreeForget");
    expect(workspaceSrc).not.toContain("git.mergeAbort");
    expect(workspaceSrc).not.toContain("onAbortMerge");
    expect(rowSrc).not.toContain("移除登记");
    expect(webRemotePageSrc).not.toContain('"settings.get"');
    expect(webRemotePageSrc).toContain('"remote.status"');

    // 含不可访问工作树与冲突工作树的真实渲染结果中，不出现「移除登记」「放弃本次合并」「丢弃改动」
    const status = createMockCollabStatus();
    status.worktrees[0].counts.conflict = 2;
    status.worktrees[0].mergeInProgress = true;
    const html = renderToStaticMarkup(
      <GitCollabWorkspace
        connected={true}
        projects={[{ path: "/Users/dev/ocira", name: "ocira", createdAt: 1 }]}
        tasks={[]}
        selectedTaskId={null}
        onFollowUp={vi.fn()}
        initialStatus={status}
      />
    );
    expect(html).toContain("无法访问");
    expect(html).toContain("重试定位");
    expect(html).not.toContain("移除登记");
    expect(html).not.toContain("放弃本次合并");
    expect(html).not.toContain("丢弃改动");
  });

  it("真实后端自然语言审批载荷（details + targets.paths + effects + excludes + message）在 DecisionCard 完整接入", () => {
    const approval = createRealBackendNlqApproval();
    const assistantReply =
      `仅申请 commit，未执行。请在本机审批卡核对范围及风险，批准后在本会话发送：执行已审批计划 ${approval.payload.planId}\n{}`;

    expect(extractGitPlanIdsFromText(assistantReply)).toEqual(["plan_nlq_real_001"]);

    // 桌面普通对话：通过助手消息里的 planId 精确挂载对应 git:<repoId> 审批
    const chatTasks = chatGitDecisionTasks([approval], [{ role: "assistant", content: assistantReply }], "项目对话");
    expect(chatTasks).toEqual([{ id: approval.taskId, status: "waiting_approval", label: "项目对话",
      gitApprovalIds: [approval.approvalId] }]);

    // 面板前台弹窗产生的审批（无 identity）或无关会话的审批不泄露到聊天 DecisionCard
    const panelApproval = createRealBackendNlqApproval({
      approvalId: "git_panel_only",
      payload: { ...approval.payload, identity: undefined }
    });
    expect(chatGitDecisionTasks([panelApproval], [{ role: "assistant", content: assistantReply }])).toEqual([]);
    expect(chatGitDecisionTasks([approval], [{ role: "assistant", content: "普通聊天回复" }])).toEqual([]);

    expect(reviewable(approval)).toBe(true);
    const html = renderDecisionWith([approval], chatTasks);
    expect(html).toContain("仅本地提交（不合并、不推送）");
    expect(html).toContain("本机对话申请 · 聊天文本不可替代批准");
    expect(html).toContain("myagent/task_fe01");
    expect(html).toContain("本次纳入 1 个文件");
    expect(html).toContain("apps/desktop/src/components/git/GitPanel.tsx");
    expect(html).toContain("fix(git): 对齐自然语言审批载荷");
    expect(html).toContain("离开本机（上传远端）");
    expect(html).toContain("明确不处理：deepseek/refactor、notes/draft.tmp、origin");
    expect(html).toContain("指纹 fp_nlq_agg");
    expect(html).toContain("执行已审批计划 plan_nlq_real_001");
    const footer = html.split('class="oc-decision-footer')[1];
    expect(footer).toMatch(/仅允许一次.*拒绝.*确认选择/);
    expect(footer).not.toContain("始终允许");
    // 默认不预选任何单选按钮
    expect(html).not.toMatch(/<input[^>]* checked=/);
  });

  it("提交审批可核对第七个及以后的文件，推送审批列出提交号和说明", () => {
    const ticket = createRealBackendNlqApproval();
    const tasks = [{ id: ticket.taskId, status: "completed" }];
    const files = Array.from({ length: 8 }, (_, i) => `src/file-${i + 1}.ts`);
    ticket.payload.targets![0].paths = files;
    const commit = renderDecisionWith([ticket], tasks);
    expect(commit).toContain("查看其余 2 个文件");
    for (const file of files) expect(commit).toContain(file);

    const plan = createMockPushPlan();
    const push = renderDecisionWith([{ ...ticket, actionType: "git.push",
      payload: { ...ticket.payload, action: "push", targets: [{ targetKey: plan.targets[0].targetKey }],
        details: plan.targets, effects: plan.effects } }], tasks);
    expect(push).toContain("待推送提交");
    expect(push).toContain("889900112233 → c3d4e5f6a1b2");
    expect(push).toContain("c3d4e5f  style: 调整工作树状态行间距");
    expect(push).toContain("99aa11b  feat: 补充键盘方向键筛选");
  });

  it("任务内自然语言 Git 审批在 task-preparation 返回 completed 后仍保留在决策队列", () => {
    const taskApproval = createRealBackendNlqApproval({
      taskId: "task_nlq_done",
      actionType: "git.merge",
      payload: {
        identity: "owner_digest_abc",
        planId: "plan_merge_nlq",
        planFingerprint: "fp_merge_001",
        action: "merge",
        repoId: "repo_1a2b3c4d5e6f7890",
        targets: [{ targetKey: "tk_merge_codex_main" }],
        details: createMockMergePlan().targets,
        effects: createMockMergePlan().effects,
        excludes: createMockMergePlan().excludes,
        expiresAt: Date.now() + 600_000
      }
    });
    const completedDetail = { loaded: true, finished: "completed", items: [], nodes: {} } as unknown as TaskDetail;
    const queue = decisionQueue(
      [{ id: "task_nlq_done", status: "completed", label: "自然语言合并" }],
      { task_nlq_done: completedDetail },
      [taskApproval]
    );
    expect(queue).toHaveLength(1);
    expect(queue[0].kind).toBe("approval");

    const html = renderDecisionWith([taskApproval], [{ id: "task_nlq_done", status: "completed", label: "自然语言合并" }], {
      task_nlq_done: completedDetail
    });
    expect(html).toContain("codex/ui-polish");
    expect(html).toContain("main");
    expect(html).toContain("目标为受保护分支");
  });

  it("未支持的 git.discard 审批与过期/变更审批在 DecisionCard 中严格阻断允许操作", () => {
    const discardApproval = createRealBackendNlqApproval({
      approvalId: "git_discard_blocked",
      actionType: "git.discard",
      payload: {
        planId: "plan_discard_1",
        planFingerprint: "fp_discard_1",
        action: "discard",
        expiresAt: Date.now() + 600_000
      }
    });
    expect(reviewable(discardApproval)).toBe(false);
    const discardHtml = renderDecisionWith([discardApproval], [{ id: discardApproval.taskId, status: "waiting_approval" }]);
    expect(discardHtml).toContain("UNSUPPORTED_BY_SOURCE");
    expect(discardHtml).toContain("永久丢弃改动（当前未开放）");

    const expiredApproval = createRealBackendNlqApproval({
      approvalId: "git_expired_1",
      payload: {
        ...createRealBackendNlqApproval().payload,
        expiresAt: Date.now() - 1_000
      }
    });
    expect(reviewable(expiredApproval)).toBe(false);
    const expiredHtml = renderDecisionWith([expiredApproval], [{ id: expiredApproval.taskId, status: "waiting_approval" }]);
    expect(expiredHtml).toContain("该审批已过期，未执行任何操作");
  });

  it("精确识别 approval.resolve 与后端错误码：审批过期、范围不匹配、目标变化与权限降级", async () => {
    expect(extractGitCollabError(new Error("APPROVAL_EXPIRED")).code).toBe("APPROVAL_EXPIRED");
    expect(extractGitCollabError(new Error("APPROVAL_SCOPE_MISMATCH")).code).toBe("APPROVAL_SCOPE_MISMATCH");
    expect(extractGitCollabError(new Error("未开放远程 Git 写入")).code).toBe("REMOTE_WRITE_DISABLED");
    expect(extractGitCollabError(new Error("工作区不在远程开放范围内")).code).toBe("PROJECT_OUT_OF_SCOPE");
    expect(extractGitCollabError(new Error("不提供破坏性丢弃")).code).toBe("UNSUPPORTED_BY_SOURCE");
    expect(formatFourPartError({ code: "UNSUPPORTED_BY_SOURCE", message: "不提供破坏性丢弃" }).sideEffect).toContain("未发生任何变化");

    // 目标快照变化时 executePreviewedCommit 拒绝执行并抛出 PLAN_STALE
    const plan = createMockCommitPlan({ message: undefined });
    const target = plan.targets.filter(isCommitTarget)[0];
    target.snapshotFingerprint = "snap_v1";
    const driftedPlan: GitOperationPlan = {
      ...plan,
      planId: "plan_v2",
      planFingerprint: "fp_v2",
      targets: [{ ...target, message: "feat: msg", snapshotFingerprint: "snap_v2" }]
    };
    const executeCommit = vi.fn();
    const fakeClient = {
      createPlan: vi.fn().mockResolvedValue(driftedPlan),
      executeCommit
    } as unknown as GitCollabClient;

    await expect(
      executePreviewedCommit(fakeClient, "/Users/dev/ocira", {
        plan,
        targets: [{ targetKey: target.targetKey, paths: [target.files[0].path], message: "feat: msg" }]
      })
    ).rejects.toMatchObject({ code: "PLAN_STALE" });
    expect(executeCommit).not.toHaveBeenCalled();

    // 过期确认卡展示失效横幅并禁用主确认按钮
    const staleDrawerHtml = renderToStaticMarkup(
      <GitPlanDrawer
        plan={createMockPushPlan()}
        connected={true}
        staleError={{ code: "APPROVAL_EXPIRED", message: "审批超过 5 分钟有效期" }}
        onReloadPlan={vi.fn()}
        onCancel={vi.fn()}
        onExecuteCommit={vi.fn()}
        onExecuteMerge={vi.fn()}
        onExecutePush={vi.fn()}
        onExecuteDiscard={vi.fn()}
      />
    );
    expect(staleDrawerHtml).toContain("计划或审批已过期");
    expect(staleDrawerHtml).toContain("重新加载最新状态并生成新确认卡");
  });

  it("部分失败、断线待核实与 reconcile 动作边界：仅带 operationId 的 push 呈现核对状态按钮", () => {
    expect(outcomeUnknown(RpcError.transport("socket closed"))).toBe(true);
    expect(outcomeUnknown(RpcError.transport("not connected", undefined, false))).toBe(false);

    // commit 操作若因断线进入 uncertain 且无 operationId，不得展示调用 collab.reconcile 的假按钮
    const commitUncertainReceipt: GitOperationReceipt = {
      operationId: null,
      planId: "plan_commit_uncertain",
      action: "commit",
      state: "uncertain",
      targets: [{ targetKey: "tk_1", branch: "main", status: "uncertain", retryable: false }],
      startedAt: Date.now()
    };
    const commitUncertainHtml = renderToStaticMarkup(
      <GitCollabWorkspace
        connected={true}
        projects={[{ path: "/Users/dev/ocira", name: "ocira", createdAt: 1 }]}
        tasks={[]}
        selectedTaskId={null}
        onFollowUp={vi.fn()}
        initialStatus={createMockCollabStatus()}
        initialReceipt={commitUncertainReceipt}
      />
    );
    expect(commitUncertainHtml).toContain("结果待核实");
    expect(commitUncertainHtml).not.toContain("核对状态");

    // 带 operationId 的 push uncertain 回执允许调用 collab.reconcile 核对远端
    const pushUncertainReceipt: GitOperationReceipt = {
      operationId: "op_push_001",
      planId: "plan_push_uncertain",
      action: "push",
      state: "uncertain",
      targets: [
        {
          targetKey: "tk_push_1",
          branch: "codex/ui-polish",
          status: "uncertain",
          error: { code: "PUSH_UNCERTAIN", message: "connection reset" },
          retryable: false
        }
      ],
      startedAt: Date.now()
    };
    const pushUncertainHtml = renderToStaticMarkup(
      <GitCollabWorkspace
        connected={true}
        projects={[{ path: "/Users/dev/ocira", name: "ocira", createdAt: 1 }]}
        tasks={[]}
        selectedTaskId={null}
        onFollowUp={vi.fn()}
        initialStatus={createMockCollabStatus()}
        initialReceipt={pushUncertainReceipt}
      />
    );
    expect(pushUncertainHtml).toContain("核对状态");
    expect(pushUncertainHtml).toContain("上次推送结果待核实");

    // 隔离仓库权限降级：不呈现批量提交勾选框与写入口
    const isolated = createMockCollabStatus();
    isolated.repo.isolated = true;
    isolated.repo.isolatedReason = "tmpdir";
    const isolatedHtml = renderToStaticMarkup(
      <GitCollabWorkspace
        connected={true}
        projects={[{ path: "/tmp/sandbox", name: "sandbox", createdAt: 1 }]}
        tasks={[]}
        selectedTaskId={null}
        onFollowUp={vi.fn()}
        initialStatus={isolated}
      />
    );
    expect(isolatedHtml).toContain("隔离环境，仅查看");
    expect(isolatedHtml).not.toContain('type="checkbox"');
  });
});
