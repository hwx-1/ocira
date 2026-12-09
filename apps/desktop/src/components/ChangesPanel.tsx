import React from "react";
import { GitBranch, GitCompareArrows, GitMerge, Loader2, RefreshCw, Trash2, X } from "lucide-react";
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
}

type ApprovalTimelineItem = Extract<TimelineItem, { kind: "approval" }>;

/** 右侧「变更」面板：worktree 分支 Diff / 应用 / 丢弃 + 文件与命令审批（对齐 Codex Proposed changes） */
export function ChangesPanel(props: ChangesPanelProps) {
  const { task, detail, pendingApprovals, approvalBusy, onResolve, onClose, worktreeDiff, onRefreshDiff, onApply, onDiscard, worktreeBusy, worktreeMessage, onSendReview, reviewBusy } = props;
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
    <aside className="changes-panel">
      <div className="changes-head">
        <GitCompareArrows size={15} color="#5d5d5d" />
        <span>变更与审批</span>
        <div className="spacer" />
        {isWorktree && (
          <button type="button" className="icon-btn" onClick={onRefreshDiff} disabled={worktreeDiff.loading} title="刷新分支 Diff">
            {worktreeDiff.loading ? <Loader2 size={14} className="spin" /> : <RefreshCw size={14} />}
          </button>
        )}
        <button type="button" className="icon-btn" onClick={onClose} title="关闭面板">
          <X size={14} />
        </button>
      </div>
      <div className="changes-body">
        {isWorktree && (
          <div className="list-card" style={{ marginBottom: 0 }}>
            <div className="lc-title">
              <GitBranch size={14} color="#5d5d5d" />
              <span style={{ fontFamily: "var(--font-mono)", fontSize: 12 }}>{task.branchName}</span>
              {wtState === "applied" && <span className="chip chip-green">已应用</span>}
              {wtState === "discarded" && <span className="chip chip-gray">已丢弃</span>}
              {wtState === "active" && running && <span className="chip chip-gray">执行中</span>}
            </div>
            <div className="lc-sub">
              {worktreeDiff.data
                ? `相对基线变更 ${worktreeDiff.data.changedFiles} 个文件`
                : detail?.worktree?.changedFiles !== undefined
                  ? `相对基线变更 ${detail.worktree.changedFiles} 个文件`
                  : "隔离工作树 · 变更自动提交到任务分支"}
            </div>
            {worktreeMessage && (
              <div className="lc-sub" style={{ color: "var(--green)" }}>
                {worktreeMessage}
              </div>
            )}
            {worktreeDiff.error && (
              <div className="lc-sub" style={{ color: "var(--red)" }}>
                {worktreeDiff.error}
              </div>
            )}
            {wtState === "active" && (
              <div className="approval-actions">
                <button type="button" className="btn btn-primary" disabled={Boolean(worktreeBusy) || running} onClick={onApply} title="把任务分支变更暂存到主工作区（不自动提交）">
                  {worktreeBusy === "apply" ? <Loader2 size={13} className="spin" /> : <GitMerge size={13} />}
                  应用到工作区
                </button>
                <button type="button" className="btn btn-danger-outline" disabled={Boolean(worktreeBusy) || running} onClick={onDiscard} title="删除工作树与任务分支（不可恢复）">
                  {worktreeBusy === "discard" ? <Loader2 size={13} className="spin" /> : <Trash2 size={13} />}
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
          <div className="changes-empty">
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