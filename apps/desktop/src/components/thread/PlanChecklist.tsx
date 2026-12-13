import React from "react";
import { Check, CircleX, ShieldAlert } from "lucide-react";
import type { NodeState } from "../../lib/workspace-types";
import { formatDuration } from "./activity-model";

/**
 * 计划清单（对齐 Claude Code 的 TodoWrite）：
 * 多步骤任务把拆解出的执行步骤列成待办，实时打勾 / 划线，当前步骤高亮流光。
 * 点击步骤可跳到编程视图查看该 Agent 的完整详情。
 */
export function PlanChecklist({
  nodes,
  expertName,
  onOpenNode,
  goal
}: {
  nodes: NodeState[];
  expertName: (id: string) => string;
  onOpenNode?: (nodeId: string) => void;
  goal?: string;
}) {
  const done = nodes.filter((n) => n.status === "completed").length;
  return (
    <div className="thread-enter rounded-xl bg-subtle/60 px-3.5 py-2.5">
      <div className="mb-1.5 flex items-center gap-2 text-[11.5px] text-fg-faint">
        <span className="font-medium text-fg-muted">计划</span>
        <span className="tabular-nums">
          {done}/{nodes.length}
        </span>
        <span className="h-1 min-w-10 flex-1 overflow-hidden rounded-full bg-active">
          <span className="block h-full rounded-full bg-green transition-[width] duration-500" style={{ width: `${nodes.length ? (done / nodes.length) * 100 : 0}%` }} />
        </span>
      </div>
      {goal && <div className="mb-1.5 text-[12.5px] leading-[1.6] text-fg-muted">{goal}</div>}
      <ol className="m-0 flex list-none flex-col gap-[3px] p-0">
        {nodes.map((node) => {
          const running = node.status === "running";
          const duration =
            node.startedAt && node.completedAt && node.completedAt - node.startedAt >= 1000
              ? formatDuration(node.completedAt - node.startedAt)
              : "";
          return (
            <li key={node.nodeId}>
              <button
                type="button"
                className="group flex w-full min-w-0 items-center gap-2 rounded-md py-[2px] text-left text-[12.5px] hover:bg-hover/60 disabled:cursor-default disabled:hover:bg-transparent"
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
                        : running
                          ? "thread-shimmer font-medium"
                          : "text-fg"
                  }`}
                >
                  {node.title}
                </span>
                <span className="ml-auto shrink-0 text-[11px] text-fg-faint opacity-0 group-hover:opacity-100">{expertName(node.expertId)}</span>
                {duration && <span className="shrink-0 text-[11px] tabular-nums text-fg-faint">{duration}</span>}
              </button>
            </li>
          );
        })}
      </ol>
    </div>
  );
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
