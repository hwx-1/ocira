import React from "react";
import { Columns2, GitBranch, GitCompareArrows, GitMerge, Loader2, Maximize2, RefreshCw, Trash2 } from "lucide-react";
import type { WorktreeDiffResult } from "@myagent/protocol-sdk";
import type { ApprovalItem, TaskDetail, TaskSummary, TimelineItem } from "../lib/workspace-types";
import { ApprovalCard } from "./TaskThread";

export interface WorktreeDiffState {
  loading: boolean;
  data: WorktreeDiffResult | null;
  error: string | null;
}

interface ChangesPanelProps {
  task: TaskSummary;
  detail: TaskDetail | undefined;
  pendingApprovals: ApprovalItem[];
  approvalBusy: Record<string, "approve" | "reject">;
  onResolve: (approvalId: string, approved: boolean, feedback?: string) => void;
  worktreeDiff: WorktreeDiffState;
  onRefreshDiff: () => void;
  onApply: () => void;
  onDiscard: () => void;
  worktreeBusy: "apply" | "discard" | null;
  worktreeMessage: string | null;
  /** 只渲染审批卡片（嵌入新版变更工作区底部） */
  approvalsOnly?: boolean;
  /** 打开 IDE 式完整审阅（主区域 / 分屏） */
  onOpenFullReview?: () => void;
  /** 把该任务的变更审阅送进工作区分屏（diff pane） */
  onOpenInSplit?: (taskId: string) => void;
}

type ApprovalTimelineItem = Extract<TimelineItem, { kind: "approval" }>;

const ICON_BTN = "flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-40";
const CHIP = "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium whitespace-nowrap";

/** 右侧「变更」窄栏：worktree 摘要 + 完整审阅入口 + 文件/命令审批。 */
export function ChangesPanel(props: ChangesPanelProps) {
  const { task, detail, pendingApprovals, approvalBusy, onResolve, worktreeDiff, onRefreshDiff, onApply, onDiscard, worktreeBusy, worktreeMessage, onOpenFullReview, onOpenInSplit } = props;
  const items = (detail?.items ?? []).filter((it): it is ApprovalTimelineItem => it.kind === "approval");
  const pendingIds = new Set(pendingApprovals.map((a) => a.approvalId));
  const sorted = [...items].sort((a, b) => {
    const ap = pendingIds.has(a.approval.approvalId) && !a.resolved ? 0 : 1;
    const bp = pendingIds.has(b.approval.approvalId) && !b.resolved ? 0 : 1;
    return ap - bp;
  });

  const isWorktree = task.isolation === "worktree";
  const wtState = task.worktreeState ?? detail?.worktree?.state ?? "active";
  const running = task.status === "running" || task.status === "queued";
  const changedFiles = worktreeDiff.data?.changedFiles ?? detail?.worktree?.changedFiles;

  if (props.approvalsOnly) {
    return (
      <div className="flex flex-col gap-2">
        {sorted.map((item) => (
          <ApprovalCard
            key={item.approval.approvalId}
            item={item}
            pending={pendingIds.has(item.approval.approvalId)}
            busy={approvalBusy[item.approval.approvalId]}
            onResolve={onResolve}
          />
        ))}
      </div>
    );
  }

  return (
    <aside className="flex h-full min-w-0 flex-col bg-surface">
      <div className="flex h-9 shrink-0 items-center gap-1 border-b border-line px-2">
        <span className="min-w-0 flex-1 truncate px-1 text-xs text-fg-muted" title={task.prompt}>
          {task.prompt}
        </span>
        {onOpenFullReview && (
          <button type="button" className={ICON_BTN} onClick={onOpenFullReview} title="打开完整代码变更审阅（文件树 + Diff + 批注）">
            <Maximize2 size={14} />
          </button>
        )}
        {isWorktree && onOpenInSplit && (
          <button type="button" className={ICON_BTN} onClick={() => onOpenInSplit(task.id)} title="在分屏中审阅（可与终端并排）">
            <Columns2 size={14} />
          </button>
        )}
        {isWorktree && (
          <button type="button" className={ICON_BTN} onClick={onRefreshDiff} disabled={worktreeDiff.loading} title="刷新分支 Diff">
            {worktreeDiff.loading ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
          </button>
        )}
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
        <button
          type="button"
          className="group flex w-full items-center gap-2 rounded-xl border border-line bg-subtle/50 px-3 py-2.5 text-left hover:border-amber-border"
          onClick={onOpenFullReview}
          title="打开完整代码变更审阅"
        >
          <GitCompareArrows size={16} className="shrink-0 text-amber" />
          <span className="min-w-0 flex-1">
            <span className="block text-[12.5px] font-medium text-fg">查看代码变更</span>
            <span className="mt-0.5 block text-[11px] text-fg-muted">
              {changedFiles !== undefined ? `${changedFiles} 个文件 · 文件树 / 逐文件 Diff / 行级批注` : "文件树 / 逐文件 Diff / 行级批注"}
            </span>
          </span>
          <Maximize2 size={13} className="shrink-0 text-fg-faint group-hover:text-fg" />
        </button>

        {isWorktree && (
          <div className="rounded-xl border border-line p-3">
            <div className="flex items-center gap-2 text-[13px] font-semibold text-fg">
              <GitBranch size={14} className="shrink-0 text-fg-muted" />
              <span className="min-w-0 truncate font-code text-xs">{task.branchName}</span>
              {wtState === "applied" && <span className={`${CHIP} bg-green-bg text-green`}>已应用</span>}
              {wtState === "discarded" && <span className={`${CHIP} bg-active text-fg-muted`}>已丢弃</span>}
              {wtState === "active" && running && <span className={`${CHIP} bg-active text-fg-muted`}>执行中</span>}
            </div>
            <div className="mt-1 text-xs leading-[1.6] text-fg-muted">
              {worktreeDiff.data
                ? `相对基线变更 ${worktreeDiff.data.changedFiles} 个文件${worktreeDiff.data.totalAdditions !== undefined ? ` · +${worktreeDiff.data.totalAdditions} −${worktreeDiff.data.totalDeletions ?? 0}` : ""}`
                : changedFiles !== undefined
                  ? `相对基线变更 ${changedFiles} 个文件`
                  : "隔离工作树 · 变更自动提交到任务分支"}
            </div>
            {worktreeMessage && <div className="mt-1 text-xs leading-[1.6] text-green">{worktreeMessage}</div>}
            {worktreeDiff.error && <div className="mt-1 text-xs leading-[1.6] text-red">{worktreeDiff.error}</div>}
            {wtState === "active" && (
              <div className="mt-2.5 flex gap-2">
                <button
                  type="button"
                  className="flex items-center gap-1.5 rounded-full bg-accent px-3.5 py-1.5 text-[12.5px] font-medium text-accent-contrast hover:opacity-90 disabled:opacity-50"
                  disabled={Boolean(worktreeBusy) || running}
                  onClick={onApply}
                  title="把任务分支变更暂存到主工作区（不自动提交）"
                >
                  {worktreeBusy === "apply" ? <Loader2 size={13} className="animate-spin" /> : <GitMerge size={13} />}
                  应用到工作区
                </button>
                <button
                  type="button"
                  className="flex items-center gap-1.5 rounded-full border border-line-strong bg-surface px-3.5 py-1.5 text-[12.5px] font-medium text-red hover:bg-red-bg disabled:opacity-50"
                  disabled={Boolean(worktreeBusy) || running}
                  onClick={onDiscard}
                  title="删除工作树与任务分支（不可恢复）"
                >
                  {worktreeBusy === "discard" ? <Loader2 size={13} className="animate-spin" /> : <Trash2 size={13} />}
                  丢弃
                </button>
              </div>
            )}
          </div>
        )}

        {sorted.length === 0 && !isWorktree && (
          <div className="px-4 py-10 text-center text-[12.5px] leading-[1.7] text-fg-faint">
            当前任务还没有待处理的高危命令审批。
            <br />
            在完整变更审阅里查看专家写入的文件与 Diff。
          </div>
        )}
        {sorted.map((item) => (
          <ApprovalCard
            key={item.approval.approvalId}
            item={item}
            pending={pendingIds.has(item.approval.approvalId)}
            busy={approvalBusy[item.approval.approvalId]}
            onResolve={onResolve}
          />
        ))}
      </div>
    </aside>
  );
}
