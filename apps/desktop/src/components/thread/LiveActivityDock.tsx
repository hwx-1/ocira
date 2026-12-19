import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  BookOpen,
  Check,
  ChevronRight,
  Circle,
  CircleCheck,
  CircleX,
  FilePen,
  FileText,
  FolderOpen,
  GitBranch,
  Loader2,
  MoreHorizontal,
  Search,
  ShieldAlert,
  Terminal,
  Wrench
} from "lucide-react";
import { isSystemNodeId, type NodeState, type TaskDetail, type TaskSummary, type TimelineItem } from "../../lib/workspace-types";
import { classifyToolLabel, formatDuration, shortenTarget, type ToolCategory, type ToolStep } from "./activity-model";
import { useNow } from "./ThreadPrimitives";

const CATEGORY_ICON: Record<ToolCategory, React.ComponentType<{ size?: number; className?: string }>> = {
  read: FileText,
  list: FolderOpen,
  search: Search,
  edit: FilePen,
  command: Terminal,
  git: GitBranch,
  skill: BookOpen,
  other: Wrench
};

interface DockToolEntry {
  key: string;
  step: ToolStep;
  category: ToolCategory;
  verb: string;
  target: string;
  nodeTitle: string;
}

export interface LiveActivityDockProps {
  task: TaskSummary;
  detail: TaskDetail | undefined;
  /** 仅当前一轮的时间线：本轮没用到的操作不再残留显示 */
  items?: TimelineItem[];
  /** 上方已有独立悬浮计划进度卡时，不在抽屉里重复渲染多步骤清单 */
  hidePlanNodes?: boolean;
  onOpenChanges: () => void;
  onOpenVisual: (nodeId?: string) => void;
}

/**
 * Codex 风格贴合输入框顶部的「进行列表」悬浮抽屉：
 * - 居中 `•••` 胶囊按钮展开 / 收起完整进行列表；
 * - 收起态：单行极简展示当前正在执行或最近编辑的文件（如「✎ 已编辑 agent-model-smoke.mjs」）；
 * - 展开态：展示多步骤任务清单 + 实时文件编辑/命令列表，并支持直达变更 Diff 或编程视图。
 */
export function LiveActivityDock({ task, detail, items, hidePlanNodes = false, onOpenChanges, onOpenVisual }: LiveActivityDockProps) {
  const [expanded, setExpanded] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);

  const isTaskActive = task.status === "running" || task.status === "queued";
  const now = useNow(isTaskActive, 1000);

  const workNodes = useMemo(() => {
    if (!detail) return [];
    const seen = new Set<string>();
    const list: NodeState[] = [];
    for (const item of items ?? detail.items) {
      if (item.kind !== "node" || seen.has(item.nodeId)) continue;
      const node = detail.nodes[item.nodeId];
      if (!node || isSystemNodeId(node.nodeId)) continue;
      seen.add(node.nodeId);
      list.push(node);
    }
    // 限定本轮时不回退到全局节点表，否则上一轮的节点会重新冒出来
    if (items) return list;
    for (const node of Object.values(detail.nodes)) {
      if (seen.has(node.nodeId) || isSystemNodeId(node.nodeId)) continue;
      seen.add(node.nodeId);
      list.push(node);
    }
    return list;
  }, [detail, items]);

  const tools = useMemo<DockToolEntry[]>(() => {
    const out: DockToolEntry[] = [];
    for (const node of workNodes) {
      const steps = node.steps ?? [];
      steps.forEach((step, idx) => {
        if (step.kind !== "tool") return;
        const info = classifyToolLabel(step.label);
        const running = isTaskActive && step.status === "running";
        out.push({
          key: `${node.nodeId}_${step.callId ?? idx}_${idx}`,
          step,
          category: info.category,
          verb: running ? info.activeVerb : info.category === "edit" ? "已编辑" : info.doneVerb,
          target: info.target,
          nodeTitle: node.title
        });
      });
    }
    return out;
  }, [workNodes, isTaskActive]);

  const editedFiles = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const item of tools) {
      if (item.category !== "edit" || !item.target) continue;
      if (!seen.has(item.target)) {
        seen.add(item.target);
        list.push(item.target);
      }
    }
    return list;
  }, [tools]);

  const runningTool = useMemo(
    () => (isTaskActive ? [...tools].reverse().find((t) => t.step.status === "running") : undefined),
    [tools, isTaskActive]
  );
  const lastEditTool = useMemo(() => [...tools].reverse().find((t) => t.category === "edit"), [tools]);
  const lastTool = tools[tools.length - 1];
  const activeNode = useMemo(
    () => (isTaskActive ? workNodes.find((n) => n.status === "running" || n.status === "waiting_approval") : undefined),
    [workNodes, isTaskActive]
  );

  const completedNodes = workNodes.filter((n) => n.status === "completed").length;
  const changedFilesCount = detail?.worktree?.changedFiles ?? editedFiles.length;

  useEffect(() => {
    if (!expanded || !isTaskActive) return;
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [expanded, isTaskActive, tools.length, workNodes.length]);

  // 没有任何进行中状态、工具记录、多步骤或代码变更时不渲染，保持新对话清爽
  const hasContent = isTaskActive || tools.length > 0 || workNodes.length > 1 || changedFilesCount > 0;
  if (!hasContent) return null;

  // 计算收起态展示的单行核心摘要（严格对齐 Codex 样式）
  const headline = (() => {
    if (runningTool) {
      const Icon = CATEGORY_ICON[runningTool.category];
      const target = runningTool.target ? shortenTarget(runningTool.target, 54) : "";
      const elapsed = runningTool.step.startedAt ? now - runningTool.step.startedAt : 0;
      return {
        icon: <Loader2 size={12.5} className="shrink-0 animate-spin text-fg-muted" />,
        fallbackIcon: <Icon size={12.5} className="shrink-0 text-fg-faint" />,
        verb: runningTool.verb,
        target,
        live: true,
        meta: elapsed >= 1000 ? formatDuration(elapsed) : ""
      };
    }
    if (isTaskActive && activeNode) {
      return {
        icon: <Loader2 size={12.5} className="shrink-0 animate-spin text-fg-muted" />,
        verb: "正在执行",
        target: activeNode.title,
        live: true,
        meta: workNodes.length > 1 ? `${completedNodes}/${workNodes.length}` : ""
      };
    }
    if (isTaskActive) {
      return {
        icon: <Loader2 size={12.5} className="shrink-0 animate-spin text-fg-muted" />,
        verb: task.status === "queued" ? "排队等待执行" : "正在思考并推进任务",
        target: "",
        live: true,
        meta: ""
      };
    }
    if (lastEditTool) {
      return {
        icon: <FilePen size={12.5} className="shrink-0 text-fg-faint" />,
        verb: "已编辑",
        target: shortenTarget(lastEditTool.target, 52),
        live: false,
        meta: editedFiles.length > 1 ? `共 ${editedFiles.length} 个文件` : ""
      };
    }
    if (lastTool) {
      const Icon = CATEGORY_ICON[lastTool.category];
      return {
        icon: <Icon size={12.5} className="shrink-0 text-fg-faint" />,
        verb: lastTool.verb,
        target: shortenTarget(lastTool.target, 52),
        live: false,
        meta: `${tools.length} 项操作`
      };
    }
    return {
      icon: <CircleCheck size={12.5} className="shrink-0 text-green" />,
      verb: "已完成",
      target: workNodes.length > 1 ? `${completedNodes}/${workNodes.length} 个步骤` : `${changedFilesCount} 个文件变更`,
      live: false,
      meta: ""
    };
  })();

  return (
    <div className="mb-2 w-full">
      <div className="overflow-hidden rounded-xl bg-subtle/80 py-1.5">
        {/* 头部单行摘要（无负边距、无溢出胶囊，不与上方卡片或下方输入框重叠） */}
        <div className="flex min-w-0 items-center gap-2 px-3 py-0.5 text-[12px]">
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            className="flex min-w-0 flex-1 items-center gap-2 text-left text-fg-muted hover:text-fg"
          >
            {headline.icon}
            <span className={`shrink-0 ${headline.live ? "thread-shimmer font-medium text-fg" : ""}`}>
              {headline.verb}
            </span>
            {headline.target && (
              <span className="min-w-0 truncate font-code text-[11.5px] text-fg-muted" title={headline.target}>
                {headline.target}
              </span>
            )}
          </button>

          {headline.meta && (
            <span className="shrink-0 text-[11px] tabular-nums text-fg-faint">{headline.meta}</span>
          )}
          {changedFilesCount > 0 && (
            <button
              type="button"
              onClick={onOpenChanges}
              className="inline-flex shrink-0 items-center gap-1 rounded-full bg-surface px-2 py-0.5 text-[11px] font-medium text-fg-muted transition-colors hover:bg-hover hover:text-fg"
              title="查看代码变更"
            >
              <GitBranch size={10.5} />
              <span>{changedFilesCount} 变更</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            title={expanded ? "收起进行列表" : "展开进行列表"}
            className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-fg-faint hover:bg-hover hover:text-fg"
          >
            <MoreHorizontal size={13} />
          </button>
        </div>

        {/* 展开态：完整进行列表（多步骤任务清单 + 工具/文件编辑流） */}
        {expanded && (
          <div ref={listRef} className="thread-enter mt-1.5 max-h-[248px] space-y-3 overflow-y-auto px-3.5 pt-2 pb-1">
            {!hidePlanNodes && workNodes.length > 1 && (
              <div>
                <div className="mb-1.5 flex items-center justify-between text-[11px] font-medium text-fg-faint">
                  <span>任务进度</span>
                  <span className="tabular-nums">{completedNodes}/{workNodes.length}</span>
                </div>
                <div className="space-y-1">
                  {workNodes.map((node) => {
                    const effectiveStatus =
                      !isTaskActive && (node.status === "running" || node.status === "waiting_approval")
                        ? (task.status === "completed" ? "completed" : "failed")
                        : node.status;
                    return (
                      <button
                        key={node.nodeId}
                        type="button"
                        onClick={() => onOpenVisual(node.nodeId)}
                        className="flex w-full items-center gap-2 rounded-lg px-2 py-1 text-left text-[12px] transition-colors hover:bg-hover/75"
                      >
                        {effectiveStatus === "running" ? (
                          <Loader2 size={12.5} className="shrink-0 animate-spin text-fg-muted" />
                        ) : effectiveStatus === "waiting_approval" ? (
                          <ShieldAlert size={12.5} className="shrink-0 text-amber" />
                        ) : effectiveStatus === "completed" ? (
                          <CircleCheck size={12.5} className="shrink-0 text-green" />
                        ) : effectiveStatus === "failed" ? (
                          <CircleX size={12.5} className="shrink-0 text-red" />
                        ) : (
                          <Circle size={12.5} className="shrink-0 text-fg-faint" />
                        )}
                        <span className={`min-w-0 flex-1 truncate ${effectiveStatus === "completed" ? "text-fg-muted" : "text-fg"}`}>
                          {node.title}
                        </span>
                        <ChevronRight size={11} className="shrink-0 text-fg-faint" />
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {tools.length > 0 && (
              <div>
                <div className="mb-1.5 flex items-center justify-between text-[11px] font-medium text-fg-faint">
                  <span>操作与编辑列表</span>
                  <span className="tabular-nums">{tools.length} 项</span>
                </div>
                <div className="space-y-0.5">
                  {tools.slice(-30).map((item) => {
                    const Icon = CATEGORY_ICON[item.category];
                    const running = isTaskActive && item.step.status === "running";
                    const dur =
                      item.step.endedAt !== undefined && item.step.endedAt - item.step.startedAt >= 1000
                        ? formatDuration(item.step.endedAt - item.step.startedAt)
                        : "";
                    return (
                      <div
                        key={item.key}
                        className="flex min-w-0 items-center gap-2 rounded-md px-2 py-1 text-[11.5px] text-fg-muted"
                        title={item.step.label}
                      >
                        {running ? (
                          <Loader2 size={11.5} className="shrink-0 animate-spin text-fg-muted" />
                        ) : item.step.status === "failed" ? (
                          <CircleX size={11.5} className="shrink-0 text-red" />
                        ) : (
                          <Icon size={11.5} className="shrink-0 text-fg-faint" />
                        )}
                        <span className={`shrink-0 ${running ? "font-medium text-fg" : ""}`}>{item.verb}</span>
                        {item.target && (
                          <span className="min-w-0 flex-1 truncate font-code text-[11px] text-fg">
                            {shortenTarget(item.target, 56)}
                          </span>
                        )}
                        {!running && item.step.status === "completed" && (
                          <Check size={11} className="shrink-0 text-fg-faint" />
                        )}
                        {dur && <span className="shrink-0 text-[10.5px] tabular-nums text-fg-faint">{dur}</span>}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
