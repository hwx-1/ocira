import React, { useRef } from "react";
import {
  AlertTriangle,
  GitCommitHorizontal,
  GitMerge,
  Maximize2,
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
  filter: WorktreeFilter;
  onFilterChange: (filter: WorktreeFilter) => void;
  selectedBatchCount: number;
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
  filter,
  onFilterChange,
  selectedBatchCount,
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
    <header className="shrink-0 border-b border-line bg-surface px-3 py-2">
      {/* 第一行：仓库定位 + 隔离标识 + 刷新与展开 */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <ChoiceField
            aria-label="选择共享 Git 仓库"
            title="选择共享 Git 仓库"
            className="oc-field h-7 min-w-[140px] max-w-[260px] px-2 text-xs font-medium"
            value={selectedRepoPath}
            onChange={onSelectRepo}
            options={
              options.length === 0
                ? ([["", "尚未添加项目"]] as const)
                : options.map((opt) => [opt.path, opt.label] as const)
            }
          />
          {repo && (
            <span
              className="hidden min-w-0 truncate font-code text-[11.5px] text-fg-faint sm:inline"
              title={repo.primaryWorktree}
            >
              {compactPathSuffix(repo.primaryWorktree, 3)}
            </span>
          )}
          {isolated && (
            <span
              className="inline-flex shrink-0 items-center gap-1 rounded-full bg-subtle px-2 py-0.5 text-[11px] font-medium text-[var(--oc-full-access)]"
              title={isolatedReasonLabel(repo?.isolatedReason)}
            >
              <ShieldAlert size={12} aria-hidden />
              隔离环境，仅查看
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {status && (
            <span
              className="text-[11px] text-fg-faint tabular-nums"
              title={`上次核实：${formatExactTime(status.checkedAt)}`}
            >
              {formatRelativeTime(status.checkedAt)}
            </span>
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
            title={connected ? "刷新仓库与工作树状态（只读扫描）" : "本机引擎未连接"}
          >
            <RefreshCw size={13} className={refreshing ? "motion-safe:animate-spin" : ""} aria-hidden />
          </button>
          {onExpand && (
            <button
              type="button"
              className="oc-button oc-button--icon oc-button--compact h-7 w-7"
              onClick={onExpand}
              aria-label="展开 Git 协同面板"
              title="展开 Git 协同面板"
            >
              <Maximize2 size={13} aria-hidden />
            </button>
          )}
        </div>
      </div>

      {/* 隔离环境固定横幅（物理移除写操作入口，AC-06 / AC-31） */}
      {isolated && repo && (
        <div
          role="status"
          className="mt-2 flex items-start gap-2 rounded-lg border border-amber-border bg-amber-bg px-2.5 py-1.5 text-[11.5px] leading-5 text-amber"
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
          className="mt-2 flex items-center gap-2 rounded-lg border border-amber-border bg-amber-bg px-2.5 py-1.5 text-[11.5px] text-amber"
        >
          <AlertTriangle size={14} className="shrink-0" aria-hidden />
          <span>本机引擎连接已断开，当前展示上次缓存状态（未核实）；重连前所有刷新与写操作已禁用。</span>
        </div>
      )}

      {/* 第二行：五项关键统计指标（严格分列，未跟踪不计入待提交） */}
      {summary && (
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-fg-muted tabular-nums">
          <span>
            工作树 <strong className="font-medium text-fg">{summary.worktrees}</strong>
            {summary.inaccessible > 0 && (
              <button
                type="button"
                className="ml-1 rounded bg-red-bg px-1 py-0.5 text-[10.5px] font-medium text-red hover:underline"
                onClick={() => onFilterChange("inaccessible")}
              >
                {summary.inaccessible} 不可访问
              </button>
            )}
          </span>
          <span>
            分支 <strong className="font-medium text-fg">{summary.branches}</strong>
          </span>
          <span title="仅统计可访问工作树中的已跟踪未提交文件（已暂存 + 未暂存），不含未跟踪文件">
            待提交 <strong className="font-medium text-fg">{summary.pendingTracked}</strong>
          </span>
          <span>
            未推送分支 <strong className="font-medium text-fg">{summary.unpushedBranches}</strong>
          </span>
          {summary.conflicts > 0 ? (
            <button
              type="button"
              className="inline-flex items-center gap-1 rounded bg-red-bg px-1.5 py-0.5 font-medium text-red hover:underline"
              onClick={() => onFilterChange("conflict")}
            >
              <AlertTriangle size={11} aria-hidden />
              待处理冲突 {summary.conflicts}
            </button>
          ) : (
            <span>待处理冲突 0</span>
          )}
        </div>
      )}

      {/* 第三行：筛选 tablist + 三个独立动作入口（提交 ≠ 合并 ≠ 推送） */}
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
        <div role="tablist" aria-label="工作树状态筛选" className="flex flex-wrap items-center gap-1">
          {FILTERS.map((item, idx) => {
            const active = filter === item.id;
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
                className={`oc-button oc-button--compact min-h-[28px] px-2 text-[11.5px] ${
                  active ? "bg-active font-medium text-fg" : "text-fg-muted"
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </div>

        {/* 隔离仓库物理不渲染写操作按钮 */}
        {!isolated && (
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              className="oc-button oc-button--compact min-h-[28px] gap-1 px-2 text-[11.5px]"
              disabled={actionsDisabled || (!hasAnyDirty && selectedBatchCount === 0)}
              onClick={onOpenCommitPlan}
              title={
                !hasAnyDirty && selectedBatchCount === 0
                  ? "所有可访问工作树均干净，暂无待提交改动"
                  : "生成统一提交计划并逐项确认（不会合并或推送）"
              }
            >
              <GitCommitHorizontal size={13} aria-hidden />
              {selectedBatchCount > 0 ? `提交已选 (${selectedBatchCount})…` : "统一提交…"}
            </button>
            <button
              type="button"
              className="oc-button oc-button--compact min-h-[28px] gap-1 px-2 text-[11.5px]"
              disabled={actionsDisabled || !hasAnyMergeable}
              onClick={onOpenMergePlan}
              title={hasAnyMergeable ? "生成本地集成合并计划（不自动推送）" : "暂无可合并的本地分支"}
            >
              <GitMerge size={13} aria-hidden />
              集成合并…
            </button>
            <button
              type="button"
              className="oc-button oc-button--compact min-h-[28px] gap-1 px-2 text-[11.5px]"
              disabled={actionsDisabled || !hasAnyUnpushed}
              onClick={onOpenPushPlan}
              title={hasAnyUnpushed ? "生成远程推送计划并单独审批（禁用 --force）" : "暂无待推送的本地提交"}
            >
              <Upload size={13} aria-hidden />
              远程推送…
            </button>
          </div>
        )}
      </div>
    </header>
  );
}
