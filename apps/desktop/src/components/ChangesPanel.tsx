import React from "react";
import { Columns2, GitBranch, GitCompareArrows, GitMerge, Loader2, RefreshCw, Trash2, X } from "lucide-react";
import type { WorktreeDiffResult } from "@myagent/protocol-sdk";
import type { ApprovalItem, TaskDetail, TaskSummary, TimelineItem } from "../lib/workspace-types";
import { DiffAnnotator } from "./DiffAnnotator";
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
  onResolve: (approvalId: string, approved: boolean) => void;
  onClose: () => void;
  worktreeDiff: WorktreeDiffState;
  onRefreshDiff: () => void;
  onApply: () => void;
  onDiscard: () => void;
  worktreeBusy: "apply" | "discard" | null;
  worktreeMessage: string | null;
  /** 行级批注汇总后回灌给 Agent（同任务续跑） */
  onSendReview: (feedback: string) => void | Promise<void>;
  reviewBusy?: boolean;
  /** 把该任务的变更审阅送进工作区分屏（diff pane） */
  onOpenInSplit?: (taskId: string) => void;
}

type ApprovalTimelineItem = Extract<TimelineItem, { kind: "approval" }>;

const ICON_BTN =
  "flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-40";
const CHIP = "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium whitespace-nowrap";

/** 右侧「变更」面板：worktree 分支 Diff / 应用 / 丢弃 + 文件与命令审批（对齐 Codex Proposed changes） */
export function ChangesPanel(props: ChangesPanelProps) {
  const { task, detail, pendingApprovals, approvalBusy, onResolve, onClose, worktreeDiff, onRefreshDiff, onApply, onDiscard, worktreeBusy, worktreeMessage, onSendReview, reviewBusy, onOpenInSplit } = props;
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

  return (
    <aside className="flex w-[min(380px,36vw)] min-w-[280px] shrink-0 flex-col border-l border-line bg-surface max-[980px]:w-[260px] max-[980px]:min-w-[240px]">
      <div className="flex h-[46px] shrink-0 items-center gap-2 border-b border-line px-3.5 text-[13px] font-semibold text-fg">
        <GitCompareArrows size={15} className="shrink-0 text-fg-muted" />
        <span>变更与审批</span>
        <div className="flex-1" />
        {isWorktree && (
          <>
            {onOpenInSplit && (
              <button type="button" className={ICON_BTN} onClick={() => onOpenInSplit(task.id)} title="在分屏中审阅（工作区 diff pane，可与终端并排）">
                <Columns2 size={14} />
              </button>
            )}
            <button type="button" className={ICON_BTN} onClick={onRefreshDiff} disabled={worktreeDiff.loading} title="刷新分支 Diff">
              {worktreeDiff.loading ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
            </button>
          </>
        )}
        <button type="button" className={ICON_BTN} onClick={onClose} title="关闭面板">
          <X size={14} />
        </button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3">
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
                ? `相对基线变更 ${worktreeDiff.data.changedFiles} 个文件`
                : detail?.worktree?.changedFiles !== undefined
                  ? `相对基线变更 ${detail.worktree.changedFiles} 个文件`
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

        {isWorktree && worktreeDiff.data?.diff && (
          <DiffAnnotator
            diffText={worktreeDiff.data.diff}
            onSubmit={onSendReview}
            submitLabel="回灌给 Agent"
            disabled={running || wtState === "discarded"}
            busy={reviewBusy}
            hint={
              running
                ? "任务执行中，本轮结束后才能回灌批注"
                : wtState === "discarded"
                  ? "工作树已丢弃，无法回灌"
                  : undefined
            }
          />
        )}

        {sorted.length === 0 && !isWorktree && (
          <div className="px-4 py-10 text-center text-[12.5px] leading-[1.7] text-fg-faint">
            当前任务还没有产生文件变更或高危命令。
            <br />
            专家写入文件 / 执行命令时会在这里生成 Diff 与审批卡片。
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
