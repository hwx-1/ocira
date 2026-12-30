import React from "react";
import { DropdownMenu as Menu } from "radix-ui";
import { AlertCircle, Check, ChevronDown, CircleCheck, Ellipsis, FolderGit2, GitCommitHorizontal, History,
  ListFilter, Maximize2, Minimize2, RefreshCw, X } from "lucide-react";
import type { CollabStatusResult } from "@myagent/protocol-sdk";
import { formatExactTime, formatRelativeTime, isolatedReasonLabel, type WorktreeFilter } from "./git-collab-model";

export interface RepoPickerOption { path: string; label: string }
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
  expanded?: boolean;
  filter: WorktreeFilter;
  onFilterChange: (filter: WorktreeFilter) => void;
  filterCounts: Record<WorktreeFilter, number>;
  selectedBatchCount: number;
  onClearBatchSelection: () => void;
  onOpenCommitPlan: () => void;
  onOpenHistory: () => void;
  onOpenParallel: () => void;
  readOnly?: boolean;
}

const FILTERS = { all: "全部", dirty: "有改动", unpushed: "未推送", conflict: "冲突中", inaccessible: "不可访问" };
export function RepoOverviewHeader(props: RepoOverviewHeaderProps) {
  const { options, selectedRepoPath, status, connected, refreshing, loading, filter, filterCounts, selectedBatchCount } = props;
  const name = options.find(p => p.path === selectedRepoPath)?.label || status?.repo.name || "选择项目";
  const summary = [
    filterCounts.dirty && filterCounts.dirty + " 个工作树有改动",
    filterCounts.unpushed && filterCounts.unpushed + " 个分支待推送",
    filterCounts.conflict && filterCounts.conflict + " 个工作树存在冲突",
    filterCounts.inaccessible && filterCounts.inaccessible + " 个工作树无法访问",
    status?.truncated && "仅显示部分结果"
  ].filter(Boolean);
  return <header className="go-head">
    <div className="go-toolbar">
      <Menu.Root modal={false}>
        <Menu.Trigger className="go-project" title={selectedRepoPath} aria-label={"切换项目，" + name}>
          <span>{name}</span><ChevronDown size={17} />
        </Menu.Trigger>
        <Menu.Portal><Menu.Content className="oc-popover go-menu" align="start" sideOffset={6} collisionPadding={10}>
          {options.map(item => <Menu.Item key={item.path} title={item.path} onSelect={() => props.onSelectRepo(item.path)}>
            <FolderGit2 size={15} /><span>{item.label}</span>{item.path === selectedRepoPath && <Check size={14} />}
          </Menu.Item>)}
        </Menu.Content></Menu.Portal>
      </Menu.Root>
      <div className="go-actions">
        {connected && status && <span className="go-time" title={formatExactTime(status.checkedAt)}>
          {refreshing ? "正在刷新" : formatRelativeTime(status.checkedAt) + "更新"}
        </span>}
        <button className="go-icon" title={refreshing ? "停止等待刷新" : "刷新仓库"} disabled={!connected || loading}
          onClick={refreshing ? props.onCancelRefresh : props.onRefresh}>{refreshing ? <X size={16} /> : <RefreshCw size={16} />}</button>
        {props.onExpand && <button className="go-icon" onClick={props.onExpand} aria-pressed={props.expanded}
          aria-label={props.expanded ? "缩小 Git 协同面板" : "放大 Git 协同面板"}>
          {props.expanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}</button>}
        <Menu.Root modal={false}>
          <Menu.Trigger className="go-icon" aria-label="更多仓库操作"><Ellipsis size={18} /></Menu.Trigger>
          <Menu.Portal><Menu.Content className="oc-popover go-menu" align="end" sideOffset={6} collisionPadding={8}>
            <Menu.Item onSelect={props.onOpenHistory} disabled={!connected || !status}><History size={15} />查看提交记录</Menu.Item>
            <Menu.Item onSelect={props.onOpenParallel}><FolderGit2 size={15} />并行任务</Menu.Item>
            <Menu.Separator />
            <Menu.Label><ListFilter size={13} />筛选工作树与分支</Menu.Label>
            {(Object.keys(FILTERS) as WorktreeFilter[]).map(value => <Menu.Item key={value}
              onSelect={() => props.onFilterChange(value)}>
              <span>{FILTERS[value]}</span>{value !== "all" && <small>{filterCounts[value]}</small>}{filter === value && <Check size={14} />}
            </Menu.Item>)}
          </Menu.Content></Menu.Portal>
        </Menu.Root>
      </div>
    </div>
    {!connected ? <p className="go-message" data-tone="warn"><AlertCircle size={16} />本机引擎连接已断开{status && "，当前展示上次缓存状态（未核实）"}</p> :
      status?.repo.isolated ? <p className="go-message" data-tone="warn"><AlertCircle size={16} />隔离环境，仅查看 · {isolatedReasonLabel(status.repo.isolatedReason)}</p> :
      status && <p className="go-message">{summary.length ? <>{summary.join(" · ")}</> :
        <><CircleCheck size={16} className="text-green" />没有待提交或待推送的改动</>}</p>}
    {filter !== "all" && <button className="oc-button oc-button--compact mt-2 gap-1" onClick={() => props.onFilterChange("all")}>
      {FILTERS[filter]} <X size={14} /></button>}
    {selectedBatchCount > 0 && !props.readOnly && !status?.repo.isolated && <div className="go-batch">
      <span>已选 {selectedBatchCount} 个工作树</span>
      <button className="oc-button" onClick={props.onClearBatchSelection}>取消</button>
      <button className="oc-button oc-button--primary gap-1.5" disabled={!connected || refreshing} onClick={props.onOpenCommitPlan}>
        <GitCommitHorizontal size={15} />统一提交…
      </button>
    </div>}
  </header>;
}
