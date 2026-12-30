import React, { useRef } from "react";
import {
  AlertTriangle,
  GitCommitHorizontal,
  GitMerge,
  Maximize2,
  Minimize2,
  RefreshCw,
  ShieldAlert,
  Upload,
  X
} from "lucide-react";
import type { CollabStatusResult } from "@myagent/protocol-sdk";
import { ChoiceField } from "../Controls";
import {
  compactPathSuffix,
  formatExactTime,
  formatRelativeTime,
  isolatedReasonLabel,
  type WorktreeFilter
} from "./git-collab-model";

export interface RepoPickerOption {
  path: string;
  label: string;
}

interface RepoOverviewHeaderProps {
  options: RepoPickerOption[];
  selectedRepoPath: string;
  onSelectRepo: (path: string) => void;
  status: CollabStatusResult | null;
  connected: boolean;
  loading: boolean;
  refreshing: boolean;
  onRefresh: () => void;
  onCancelRefresh?: () => void;
  onExpand?: () => void;
  /** 当前右侧面板是否处于放大/最大化状态 */
  expanded?: boolean;
  filter: WorktreeFilter;
  onFilterChange: (filter: WorktreeFilter) => void;
  filterCounts?: Record<WorktreeFilter, number>;
  localBranchCount?: number;
  selectedBatchCount: number;
  onClearBatchSelection?: () => void;
  hasAnyDirty: boolean;
  hasAnyUnpushed: boolean;
  hasAnyMergeable: boolean;
  onOpenCommitPlan: () => void;
  onOpenMergePlan: () => void;
  onOpenPushPlan: () => void;
  compact?: boolean;
}

const FILTERS: ReadonlyArray<{ id: WorktreeFilter; label: string }> = [
  { id: "all", label: "全部" },
  { id: "dirty", label: "有改动" },
  { id: "unpushed", label: "未推送" },
  { id: "conflict", label: "冲突中" },
  { id: "inaccessible", label: "不可访问" }
];

export function RepoOverviewHeader({
  options,
  selectedRepoPath,
  onSelectRepo,
  status,
  connected,
  loading,
  refreshing,
  onRefresh,
  onCancelRefresh,
  onExpand,
  expanded = false,
  filter,
  onFilterChange,
  filterCounts,
  localBranchCount,
  selectedBatchCount,
  onClearBatchSelection,
  hasAnyDirty,
  hasAnyUnpushed,
  hasAnyMergeable,
  onOpenCommitPlan,
  onOpenMergePlan,
  onOpenPushPlan,
  compact = false
}: RepoOverviewHeaderProps) {
  const tabRefs = useRef<Partial<Record<WorktreeFilter, HTMLButtonElement | null>>>({});
  const repo = status?.repo ?? null;
  const summary = status?.summary ?? null;
  const isolated = Boolean(repo?.isolated);
  const actionsDisabled = !connected || loading || isolated || !status;

  const unpushedCount = filterCounts ? filterCounts.unpushed : (summary?.unpushedBranches ?? 0);
  const branchTotal = localBranchCount ?? summary?.branches ?? 0;
  const summaryTooltip = summary
    ? `工作树 ${summary.worktrees} · 本地分支 ${branchTotal} · 待提交 ${summary.pendingTracked} · 未推送 ${unpushedCount} · 冲突 ${summary.conflicts} · 上次核实 ${formatExactTime(status!.checkedAt)}`
    : undefined;

  const onTabKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    let nextIndex: number | null = null;
    if (event.key === "ArrowRight") nextIndex = (currentIndex + 1) % FILTERS.length;
    else if (event.key === "ArrowLeft") nextIndex = (currentIndex - 1 + FILTERS.length) % FILTERS.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = FILTERS.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const target = FILTERS[nextIndex];
    onFilterChange(target.id);
    tabRefs.current[target.id]?.focus();
  };

  return (
    <header className="shrink-0 border-b border-line bg-surface">
      {/* 主栏：仓库切换 + 极简状态信号 + 三权分立动作入口 + 刷新/缩放 */}
      <div className="flex min-h-[42px] flex-wrap items-center justify-between gap-2 px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-2">
          <ChoiceField
            aria-label="选择共享 Git 仓库"
            title={repo ? `${repo.name} (${repo.primaryWorktree})` : "选择共享 Git 仓库"}
            className="oc-field h-7 min-w-[120px] max-w-[200px] px-2 text-xs font-medium"
            value={selectedRepoPath}
            onChange={onSelectRepo}
            options={
              options.length === 0
                ? ([["", "尚未添加项目"]] as const)
                : options.map((opt) => [opt.path, opt.label] as const)
            }
          />

          {isolated ? (
            <span
              className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-bg px-2 py-0.5 text-[11px] font-medium text-amber"
              title={isolatedReasonLabel(repo?.isolatedReason)}
            >
              <ShieldAlert size={11} aria-hidden />
              隔离环境，仅查看
            </span>
          ) : summary ? (
            <div className="flex items-center gap-1.5 text-[11.5px] tabular-nums" title={summaryTooltip}>
              {summary.conflicts > 0 && (
                <button
                  type="button"
                  className="inline-flex items-center gap-1 rounded-full bg-red-bg px-2 py-0.5 text-[11px] font-medium text-red hover:underline"
                  onClick={() => onFilterChange("conflict")}
                >
                  <AlertTriangle size={11} aria-hidden />
                  冲突 {summary.conflicts}
                </button>
              )}
              {summary.inaccessible > 0 && (
                <button
                  type="button"
                  className="inline-flex items-center gap-1 rounded-full bg-red-bg px-2 py-0.5 text-[11px] font-medium text-red hover:underline"
                  onClick={() => onFilterChange("inaccessible")}
                >
                  {summary.inaccessible} 不可访问
                </button>
              )}
              {summary.pendingTracked > 0 || unpushedCount > 0 ? (
                <span className="hidden items-center gap-1.5 text-fg-muted sm:inline-flex">
                  {summary.pendingTracked > 0 && (
                    <span>
                      待提交 <strong className="font-medium text-fg">{summary.pendingTracked}</strong>
                    </span>
                  )}
                  {summary.pendingTracked > 0 && unpushedCount > 0 && (
                    <span className="text-fg-faint">·</span>
                  )}
                  {unpushedCount > 0 && (
                    <span>
                      未推送 <strong className="font-medium text-fg">{unpushedCount}</strong>
                    </span>
                  )}
                </span>
              ) : summary.conflicts === 0 && summary.inaccessible === 0 ? (
                <span className="hidden text-fg-faint sm:inline">全部干净</span>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {/* 三个独立动作入口：提交 ≠ 合并 ≠ 推送（隔离仓库物理不渲染） */}
          {!isolated && (
            <>
              <button
                type="button"
                className={`oc-button oc-button--compact h-7 gap-1 px-2 text-[11.5px] ${
                  !actionsDisabled && (hasAnyDirty || selectedBatchCount > 0)
                    ? "oc-button--primary"
                    : "oc-button--subtle"
                }`}
                disabled={actionsDisabled || (!hasAnyDirty && selectedBatchCount === 0)}
                onClick={onOpenCommitPlan}
                title={
                  !hasAnyDirty && selectedBatchCount === 0
                    ? "所有可访问工作树均干净，暂无待提交改动"
                    : "生成统一提交计划并逐项确认（不会合并或推送）"
                }
              >
                <GitCommitHorizontal size={12} aria-hidden />
                {selectedBatchCount > 0 ? `提交已选 (${selectedBatchCount})…` : "统一提交…"}
              </button>
              <button
                type="button"
                className="oc-button oc-button--subtle oc-button--compact h-7 gap-1 px-2 text-[11.5px]"
                disabled={actionsDisabled || !hasAnyMergeable}
                onClick={onOpenMergePlan}
                title={hasAnyMergeable ? "生成本地集成合并计划（不自动推送）" : "暂无可合并的本地分支"}
              >
                <GitMerge size={12} aria-hidden />
                集成合并…
              </button>
              <button
                type="button"
                className="oc-button oc-button--subtle oc-button--compact h-7 gap-1 px-2 text-[11.5px]"
                disabled={actionsDisabled || !hasAnyUnpushed}
                onClick={onOpenPushPlan}
                title={hasAnyUnpushed ? "生成远程推送计划并单独审批（禁用 --force）" : "暂无待推送的本地提交"}
              >
                <Upload size={12} aria-hidden />
                远程推送…
              </button>
              <span aria-hidden className="mx-0.5 h-4 w-px bg-line" />
            </>
          )}

          {refreshing && onCancelRefresh ? (
            <button
              type="button"
              className="oc-button oc-button--compact h-7 gap-1 px-2 text-[11.5px]"
              onClick={onCancelRefresh}
              aria-label="取消刷新"
              title="取消正在进行的刷新"
            >
              <X size={12} aria-hidden />
              {!compact && "取消"}
            </button>
          ) : null}

          <button
            type="button"
            className="oc-button oc-button--icon oc-button--compact h-7 w-7"
            disabled={!connected}
            onClick={onRefresh}
            aria-label="刷新仓库与工作树状态"
            title={
              connected
                ? status
                  ? `刷新仓库状态（上次核实：${formatRelativeTime(status.checkedAt)} · ${formatExactTime(status.checkedAt)}）`
                  : "刷新仓库与工作树状态（只读扫描）"
                : "本机引擎未连接"
            }
          >
            <RefreshCw size={13} className={refreshing ? "motion-safe:animate-spin" : ""} aria-hidden />
          </button>

          {onExpand && (
            <button
              type="button"
              className="oc-button oc-button--icon oc-button--compact h-7 w-7"
              onClick={onExpand}
              aria-label={expanded ? "缩小 Git 协同面板" : "放大 Git 协同面板"}
              aria-pressed={expanded}
              title={expanded ? "缩小面板（恢复分栏视图）" : "放大面板"}
            >
              {expanded ? <Minimize2 size={13} aria-hidden /> : <Maximize2 size={13} aria-hidden />}
            </button>
          )}
        </div>
      </div>

      {/* 隔离环境固定横幅（物理移除写操作入口，AC-06 / AC-31） */}
      {isolated && repo && (
        <div
          role="status"
          className="mx-3 mb-2 flex items-start gap-2 rounded-lg border border-amber-border bg-amber-bg px-2.5 py-1.5 text-[11.5px] leading-5 text-amber"
        >
          <ShieldAlert size={14} className="mt-0.5 shrink-0" aria-hidden />
          <span>
            隔离环境，仅查看：{isolatedReasonLabel(repo.isolatedReason)}（
            <code className="font-code">{compactPathSuffix(repo.primaryWorktree)}</code>
            ），Orica 不会执行提交、合并、推送或丢弃，仅可只读浏览差异。
          </span>
        </div>
      )}

      {/* 断连提示条 */}
      {!connected && (
        <div
          role="alert"
          className="mx-3 mb-2 flex items-center gap-2 rounded-lg border border-amber-border bg-amber-bg px-2.5 py-1.5 text-[11.5px] text-amber"
        >
          <AlertTriangle size={14} className="shrink-0" aria-hidden />
          <span>本机引擎连接已断开，当前展示上次缓存状态（未核实）；重连前所有刷新与写操作已禁用。</span>
        </div>
      )}

      {/* 次级筛选条：轻量化分段 tab，仅在有数量时显示数字 */}
      <div className="flex items-center justify-between gap-2 border-t border-line/70 px-3 py-1">
        <div role="tablist" aria-label="工作树状态筛选" className="flex flex-wrap items-center gap-0.5">
          {FILTERS.map((item, idx) => {
            const active = filter === item.id;
            const count = filterCounts?.[item.id];
            const showCount = typeof count === "number" && count > 0;
            const isAlertFilter = item.id === "conflict" || item.id === "inaccessible";
            return (
              <button
                key={item.id}
                ref={(el) => {
                  tabRefs.current[item.id] = el;
                }}
                type="button"
                role="tab"
                aria-selected={active}
                tabIndex={active ? 0 : -1}
                onKeyDown={(e) => onTabKeyDown(e, idx)}
                onClick={() => onFilterChange(item.id)}
                className={`oc-button oc-button--compact h-6 gap-1 px-2 text-[11.5px] ${
                  active ? "bg-active font-medium text-fg" : "text-fg-muted hover:text-fg"
                }`}
              >
                <span>{item.label}</span>
                {showCount && (
                  <span
                    className={`tabular-nums text-[10.5px] ${
                      isAlertFilter ? "font-medium text-red" : "text-fg-faint"
                    }`}
                  >
                    {count}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        {selectedBatchCount > 0 && !isolated && (
          <div className="flex shrink-0 items-center gap-2 text-[11px] text-fg-muted">
            <span className="tabular-nums">已选 {selectedBatchCount} 项</span>
            {onClearBatchSelection && (
              <button
                type="button"
                className="text-fg-muted hover:text-fg hover:underline"
                onClick={onClearBatchSelection}
              >
                取消选择
              </button>
            )}
          </div>
        )}
      </div>
    </header>
  );
}
