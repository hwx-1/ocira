import React, { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, ChevronUp, CircleX, ListChecks, ShieldAlert } from "lucide-react";
import type { NodeState } from "../../lib/workspace-types";
import { formatDuration } from "./activity-model";

export interface PlanChecklistProps {
  nodes: NodeState[];
  expertName: (id: string) => string;
  onOpenNode?: (nodeId: string) => void;
  goal?: string;
  /** floating：悬浮在对话框上方，收起为紧凑进度条，展开向上浮出不撑开对话流；inline：常规内联卡片 */
  variant?: "floating" | "inline";
  defaultOpen?: boolean;
}

function pickHeadlineNode(nodes: NodeState[]): NodeState | undefined {
  return (
    nodes.find((n) => n.status === "running") ??
    nodes.find((n) => n.status === "waiting_approval") ??
    nodes.find((n) => n.status === "failed") ??
    nodes.find((n) => n.status === "pending") ??
    nodes[nodes.length - 1]
  );
}

/**
 * 计划进度表（默认以悬浮卡片形式贴合在对话框上方，不固定占用对话页滚动区）：
 * - 收起态：单行悬浮进度条，实时展示「计划 done/total」、进度条与当前/异常步骤标题；
 * - 展开态：向上浮出完整计划步骤与目标摘要，不引发下方输入框或对话区布局抖动；
 * - 点击步骤可直接跳到执行视图查看该节点详情。
 */
export function PlanChecklist({
  nodes,
  expertName,
  onOpenNode,
  goal,
  variant = "floating",
  defaultOpen = false
}: PlanChecklistProps) {
  const [open, setOpen] = useState(defaultOpen);
  const [goalExpanded, setGoalExpanded] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (variant !== "floating" || !open) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target && rootRef.current && !rootRef.current.contains(target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [variant, open]);

  if (nodes.length === 0) return null;

  const done = nodes.filter((n) => n.status === "completed").length;
  const failed = nodes.filter((n) => n.status === "failed").length;
  const running = nodes.some((n) => n.status === "running");
  const waitingApproval = nodes.some((n) => n.status === "waiting_approval");
  const headlineNode = pickHeadlineNode(nodes);
  const donePct = (done / nodes.length) * 100;
  const failedPct = (failed / nodes.length) * 100;
  const trimmedGoal = goal?.trim() ?? "";
  const longGoal = trimmedGoal.length > 88;

  const renderProgressBar = (widthClass: string) => (
    <span className={`flex h-1 ${widthClass} overflow-hidden rounded-full bg-active`}>
      {done > 0 && (
        <span
          className="block h-full bg-green transition-[width] duration-500"
          style={{ width: `${donePct}%` }}
        />
      )}
      {failed > 0 && (
        <span
          className="block h-full bg-red transition-[width] duration-500"
          style={{ width: `${failedPct}%` }}
        />
      )}
    </span>
  );

  const renderStepList = () => (
    <ol className="m-0 flex list-none flex-col gap-[3px] p-0">
      {nodes.map((node) => {
        const isRunning = node.status === "running";
        const duration =
          node.startedAt && node.completedAt && node.completedAt - node.startedAt >= 1000
            ? formatDuration(node.completedAt - node.startedAt)
            : "";
        return (
          <li key={node.nodeId}>
            <button
              type="button"
              className="group flex w-full min-w-0 items-center gap-2 rounded-lg px-1.5 py-[4px] text-left text-[12.5px] transition-colors hover:bg-hover/70 disabled:cursor-default disabled:hover:bg-transparent"
              onClick={() => onOpenNode?.(node.nodeId)}
              disabled={!onOpenNode}
              title={node.instruction || node.title}
            >
              <StepBox status={node.status} />
              <span
                className={`min-w-0 truncate ${
                  node.status === "completed"
                    ? "text-fg-faint line-through decoration-fg-faint/50"
                    : node.status === "failed"
                      ? "text-red"
                      : isRunning
                        ? "thread-shimmer font-medium"
                        : "text-fg"
                }`}
              >
                {node.title}
              </span>
              <span className="ml-auto shrink-0 text-[11px] text-fg-faint opacity-0 transition-opacity group-hover:opacity-100">
                {expertName(node.expertId)}
              </span>
              {duration && <span className="shrink-0 text-[11px] tabular-nums text-fg-faint">{duration}</span>}
            </button>
          </li>
        );
      })}
    </ol>
  );

  if (variant === "inline") {
    return (
      <div className="thread-enter rounded-xl bg-subtle/60 px-3.5 py-2.5">
        <div className="mb-1.5 flex items-center gap-2 text-[11.5px] text-fg-faint">
          <span className="font-medium text-fg-muted">计划</span>
          <span className="tabular-nums">
            {done}/{nodes.length}
          </span>
          {renderProgressBar("min-w-10 flex-1")}
        </div>
        {trimmedGoal && <div className="mb-1.5 text-[12.5px] leading-[1.6] text-fg-muted">{trimmedGoal}</div>}
        {renderStepList()}
      </div>
    );
  }

  return (
    <div ref={rootRef} className="relative mb-2 w-full" data-plan-floating={open ? "open" : "closed"}>
      {/* 占位锚点：展开时保持与收起条等高，避免对话框上下跳动 */}
      <div className={open ? "invisible pointer-events-none" : ""}>
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-expanded={open}
          aria-label={`展开计划进度表（已完成 ${done}/${nodes.length}）`}
          className="flex h-9 w-full min-w-0 items-center gap-2 rounded-2xl bg-surface/95 px-3.5 text-left text-[12px] shadow-[0_6px_20px_-6px_rgba(15,23,42,0.14)] ring-1 ring-line backdrop-blur-md transition-colors hover:bg-hover/60"
        >
          <StatusGlyph running={running} waitingApproval={waitingApproval} failed={failed > 0} allDone={done === nodes.length} />
          <span className="shrink-0 font-medium text-fg">计划</span>
          <span className="shrink-0 text-[11.5px] tabular-nums text-fg-muted">
            {done}/{nodes.length}
          </span>
          {renderProgressBar("w-14 shrink-0")}
          {headlineNode && (
            <span
              className={`min-w-0 flex-1 truncate text-[12px] ${
                headlineNode.status === "failed"
                  ? "text-red"
                  : headlineNode.status === "running"
                    ? "thread-shimmer font-medium text-fg"
                    : "text-fg-muted"
              }`}
              title={headlineNode.title}
            >
              {headlineNode.title}
            </span>
          )}
          <ChevronUp size={13.5} className="ml-auto shrink-0 text-fg-faint" />
        </button>
      </div>

      {/* 展开态悬浮卡片：锚定在对话框上方并向上浮出，覆盖滚动区底缘而不影响输入区 */}
      {open && (
        <div
          role="region"
          aria-label="计划进度表"
          className="thread-enter absolute inset-x-0 bottom-0 z-30 flex max-h-[min(320px,48vh)] flex-col overflow-hidden rounded-2xl bg-surface/95 shadow-[0_14px_36px_-10px_rgba(15,23,42,0.22)] ring-1 ring-line backdrop-blur-md"
        >
          <button
            type="button"
            onClick={() => setOpen(false)}
            aria-expanded={open}
            aria-label="收起计划进度表"
            className="flex shrink-0 items-center gap-2 border-b border-line/70 px-3.5 py-2 text-left text-[12px] transition-colors hover:bg-hover/50"
          >
            <StatusGlyph running={running} waitingApproval={waitingApproval} failed={failed > 0} allDone={done === nodes.length} />
            <span className="shrink-0 font-medium text-fg">计划</span>
            <span className="shrink-0 text-[11.5px] tabular-nums text-fg-muted">
              {done}/{nodes.length}
            </span>
            {renderProgressBar("min-w-12 flex-1")}
            <span className="inline-flex shrink-0 items-center gap-0.5 text-[11px] text-fg-faint">
              <span>收起</span>
              <ChevronDown size={13} />
            </span>
          </button>

          <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
            {trimmedGoal && (
              <div className="mb-2 px-1.5 text-[12px] leading-[1.55] text-fg-muted">
                <p className={longGoal && !goalExpanded ? "m-0 line-clamp-2" : "m-0"}>{trimmedGoal}</p>
                {longGoal && (
                  <button
                    type="button"
                    onClick={() => setGoalExpanded((v) => !v)}
                    className="mt-0.5 text-[11px] text-fg-faint hover:text-fg"
                  >
                    {goalExpanded ? "收起说明" : "展开完整说明"}
                  </button>
                )}
              </div>
            )}
            {renderStepList()}
          </div>
        </div>
      )}
    </div>
  );
}

function StatusGlyph({
  running,
  waitingApproval,
  failed,
  allDone
}: {
  running: boolean;
  waitingApproval: boolean;
  failed: boolean;
  allDone: boolean;
}) {
  if (running) {
    return (
      <span className="flex h-[14px] w-[14px] shrink-0 items-center justify-center rounded-full bg-thinking-accent/15">
        <span className="h-[6px] w-[6px] animate-pulse rounded-full bg-thinking-accent" />
      </span>
    );
  }
  if (waitingApproval) return <ShieldAlert size={13.5} className="shrink-0 text-amber" />;
  if (failed) return <CircleX size={13.5} className="shrink-0 text-red" />;
  if (allDone) {
    return (
      <span className="flex h-[14px] w-[14px] shrink-0 items-center justify-center rounded-[4px] bg-green text-white">
        <Check size={10} strokeWidth={3} />
      </span>
    );
  }
  return <ListChecks size={13.5} className="shrink-0 text-fg-muted" />;
}

function StepBox({ status }: { status: NodeState["status"] }) {
  switch (status) {
    case "completed":
      return (
        <span className="flex h-[14px] w-[14px] shrink-0 items-center justify-center rounded-[4px] bg-green text-white">
          <Check size={10} strokeWidth={3} />
        </span>
      );
    case "failed":
      return <CircleX size={14} className="shrink-0 text-red" />;
    case "waiting_approval":
      return <ShieldAlert size={14} className="shrink-0 text-amber" />;
    case "running":
      return (
        <span className="flex h-[14px] w-[14px] shrink-0 items-center justify-center rounded-full bg-thinking-accent/15">
          <span className="h-[6px] w-[6px] animate-pulse rounded-full bg-thinking-accent" />
        </span>
      );
    default:
      return (
        <span className="flex h-[14px] w-[14px] shrink-0 items-center justify-center">
          <span className="h-[6px] w-[6px] rounded-full bg-fg-faint/40" />
        </span>
      );
  }
}
