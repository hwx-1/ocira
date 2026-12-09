"use client";

import { GitBranch, GitCompareArrows, GitMerge, Loader2, RefreshCw, Trash2, X } from "lucide-react";
import type { WorktreeDiffResult } from "@myagent/protocol-sdk";
import { ApprovalCard } from "@/components/ApprovalCard";
import { DiffViewer } from "@/components/DiffViewer";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { TaskDetail, TaskRow, TimelineItem } from "@/lib/timeline";

export interface WorktreeDiffState {
  loading: boolean;
  data: WorktreeDiffResult | null;
  error: string | null;
}

interface ChangesPanelProps {
  task: TaskRow;
  detail: TaskDetail | undefined;
  pendingApprovalIds: Set<string>;
  approvalBusy: Record<string, "approve" | "reject">;
  onResolve: (approvalId: string, approved: boolean) => void;
  onClose: () => void;
  worktreeDiff: WorktreeDiffState;
  onRefreshDiff: () => void;
  onApply: () => void;
  onDiscard: () => void;
  worktreeBusy: "apply" | "discard" | null;
  worktreeMessage: string | null;
}

type ApprovalTimelineItem = Extract<TimelineItem, { kind: "approval" }>;

/** 右侧「变更与审批」面板：worktree 分支 Diff / 应用 / 丢弃 + 文件与命令审批 */
export function ChangesPanel({
  task,
  detail,
  pendingApprovalIds,
  approvalBusy,
  onResolve,
  onClose,
  worktreeDiff,
  onRefreshDiff,
  onApply,
  onDiscard,
  worktreeBusy,
  worktreeMessage
}: ChangesPanelProps) {
  const items = (detail?.items ?? []).filter((it): it is ApprovalTimelineItem => it.kind === "approval");
  const sorted = [...items].sort((a, b) => {
    const ap = pendingApprovalIds.has(a.approval.approvalId) && !a.resolved ? 0 : 1;
    const bp = pendingApprovalIds.has(b.approval.approvalId) && !b.resolved ? 0 : 1;
    return ap - bp;
  });

  const isWorktree = task.isolation === "worktree";
  const wtState = task.worktreeState ?? detail?.worktree?.state ?? "active";
  const running = task.status === "running" || task.status === "queued";

  return (
    <aside className="flex min-h-0 w-full flex-col border-t border-border lg:w-[380px] lg:border-l lg:border-t-0">
      <div className="flex items-center gap-2 border-b border-border px-3 py-2.5">
        <GitCompareArrows className="h-4 w-4 text-muted-foreground" />
        <span className="text-sm font-medium">变更与审批</span>
        <div className="flex-1" />
        {isWorktree && (
          <Button
            size="sm"
            variant="ghost"
            onClick={onRefreshDiff}
            disabled={worktreeDiff.loading}
            title="刷新分支 Diff"
            aria-label="刷新分支 Diff"
            className="h-7 w-7 p-0"
          >
            {worktreeDiff.loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={onClose} title="关闭面板" aria-label="关闭面板" className="h-7 w-7 p-0">
          <X className="h-3.5 w-3.5" />
        </Button>
      </div>

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
        {isWorktree && (
          <div className="rounded-lg border border-border bg-surface p-3">
            <div className="flex items-center gap-2">
              <GitBranch className="h-3.5 w-3.5 text-muted-foreground" />
              <span className="truncate font-mono text-caption">{task.branchName}</span>
              {wtState === "applied" && <Badge variant="success">已应用</Badge>}
              {wtState === "discarded" && <Badge variant="secondary">已丢弃</Badge>}
              {wtState === "active" && running && <Badge variant="secondary">执行中</Badge>}
            </div>
            <p className="mt-1 text-caption text-muted-foreground">
              {worktreeDiff.data
                ? `相对基线变更 ${worktreeDiff.data.changedFiles} 个文件`
                : detail?.worktree?.changedFiles !== undefined
                  ? `相对基线变更 ${detail.worktree.changedFiles} 个文件`
                  : "隔离工作树 · 变更自动提交到任务分支"}
            </p>
            {worktreeMessage && <p className="mt-1 text-caption text-emerald-700">{worktreeMessage}</p>}
            {worktreeDiff.error && <p className="mt-1 text-caption text-destructive">{worktreeDiff.error}</p>}
            {wtState === "active" && (
              <div className="mt-2.5 flex gap-2">
                <Button
                  size="sm"
                  disabled={Boolean(worktreeBusy) || running}
                  onClick={onApply}
                  title="把任务分支变更暂存到主工作区（不自动提交）"
                  className="gap-1.5"
                >
                  {worktreeBusy === "apply" ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <GitMerge className="h-3.5 w-3.5" />
                  )}
                  应用到工作区
                </Button>
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={Boolean(worktreeBusy) || running}
                  onClick={onDiscard}
                  title="删除工作树与任务分支（不可恢复）"
                  className="gap-1.5"
                >
                  {worktreeBusy === "discard" ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Trash2 className="h-3.5 w-3.5" />
                  )}
                  丢弃
                </Button>
              </div>
            )}
          </div>
        )}

        {isWorktree && worktreeDiff.data?.diff && <DiffViewer diffText={worktreeDiff.data.diff} />}

        {sorted.length === 0 && !isWorktree && (
          <p className="px-1 py-6 text-center text-caption leading-relaxed text-muted-foreground">
            当前任务还没有产生文件变更或高危命令。
            <br />
            专家写入文件 / 执行命令时会在这里生成 Diff 与审批卡片。
          </p>
        )}

        {sorted.map((item) => (
          <ApprovalCard
            key={item.approval.approvalId}
            item={item}
            pending={pendingApprovalIds.has(item.approval.approvalId)}
            busy={approvalBusy[item.approval.approvalId]}
            onResolve={onResolve}
          />
        ))}
      </div>
    </aside>
  );
}
