"use client";

import { useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Circle,
  CircleCheck,
  CircleSlash,
  CircleX,
  GitBranch,
  GitMerge,
  Loader2,
  PanelRight,
  RotateCw,
  ShieldAlert,
  Square,
  Terminal,
  Trash2
} from "lucide-react";
import type { ExpertConfig } from "@myagent/protocol-sdk";
import { ApprovalCard } from "@/components/ApprovalCard";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { baseName, type NodeState, type TaskDetail, type TaskRow, type TimelineItem } from "@/lib/timeline";

interface TaskThreadViewProps {
  task: TaskRow;
  detail: TaskDetail | undefined;
  experts: ExpertConfig[];
  pendingApprovalIds: Set<string>;
  approvalBusy: Record<string, "approve" | "reject">;
  onResolve: (approvalId: string, approved: boolean) => void;
  onRefresh: () => void;
  onCancel: () => void;
  cancelling: boolean;
  changesOpen: boolean;
  onToggleChanges: () => void;
  onOpenChanges: () => void;
  composer: React.ReactNode;
}

/** 任务线程：顶部状态栏 + 事件时间线 + 底部续跑输入框 */
export function TaskThreadView({
  task,
  detail,
  experts,
  pendingApprovalIds,
  approvalBusy,
  onResolve,
  onRefresh,
  onCancel,
  cancelling,
  changesOpen,
  onToggleChanges,
  onOpenChanges,
  composer
}: TaskThreadViewProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
  const running = task.status === "running" || task.status === "queued";

  const expertName = (id: string) => experts.find((e) => e.id === id)?.name ?? id;

  useEffect(() => {
    const el = scrollRef.current;
    if (el && pinnedRef.current) el.scrollTop = el.scrollHeight;
  }, [detail]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    pinnedRef.current = true;
  }, [task.id]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex items-center gap-2 border-b border-border px-4 py-2.5">
        <span className="min-w-0 flex-1 truncate text-sm font-medium" title={task.prompt}>
          {task.prompt}
        </span>
        <span className="hidden shrink-0 text-caption text-muted-foreground sm:inline">{baseName(task.workspacePath)}</span>
        {task.isolation === "worktree" && task.branchName && (
          <Badge variant="secondary" className="shrink-0 gap-1 font-mono text-[11px]" title={`隔离分支 ${task.branchName}`}>
            <GitBranch className="h-3 w-3" />
            {task.branchName}
          </Badge>
        )}
        {running && (
          <Badge variant="warning" className="shrink-0 gap-1">
            <Loader2 className="h-3 w-3 animate-spin" />
            {task.status === "queued" ? "排队中" : "执行中"}
          </Badge>
        )}
        <Button size="sm" variant="ghost" onClick={onRefresh} title="刷新任务事件" aria-label="刷新任务事件" className="h-7 w-7 p-0">
          <RotateCw className="h-3.5 w-3.5" />
        </Button>
        {running && (
          <Button
            size="sm"
            variant="ghost"
            onClick={onCancel}
            disabled={cancelling}
            title="取消任务"
            aria-label="取消任务"
            className="h-7 w-7 p-0 text-destructive"
          >
            {cancelling ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Square className="h-3.5 w-3.5" />}
          </Button>
        )}
        <Button
          size="sm"
          variant={changesOpen ? "secondary" : "ghost"}
          onClick={onToggleChanges}
          title="变更与审批面板"
          aria-label="变更与审批面板"
          aria-pressed={changesOpen}
          className="h-7 w-7 p-0"
        >
          <PanelRight className="h-3.5 w-3.5" />
        </Button>
      </header>

      <div
        ref={scrollRef}
        onScroll={() => {
          const el = scrollRef.current;
          if (el) pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
        className="min-h-0 flex-1 overflow-y-auto px-4 py-4"
      >
        <div className="mx-auto max-w-3xl space-y-3">
          <div className="flex justify-end">
            <div className="max-w-[85%] rounded-2xl bg-muted px-3.5 py-2 text-sm leading-6">{task.prompt}</div>
          </div>

          {!detail?.loaded && (
            <div className="flex items-center gap-2 text-caption text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              正在回放任务事件…
            </div>
          )}

          {detail?.items.map((item, i) => (
            <TimelineRow
              key={i}
              item={item}
              detail={detail}
              expertName={expertName}
              pendingApprovalIds={pendingApprovalIds}
              approvalBusy={approvalBusy}
              onResolve={onResolve}
              onOpenChanges={onOpenChanges}
            />
          ))}

          {detail?.loaded && detail.items.length === 0 && running && (
            <div className="flex items-center gap-2 text-caption text-muted-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              {task.status === "queued" ? "任务排队中，等待执行槽位…" : "主控专家正在拆解任务…"}
            </div>
          )}
        </div>
      </div>

      <div className="border-t border-border px-4 py-3">
        <div className="mx-auto max-w-3xl">{composer}</div>
      </div>
    </div>
  );
}

function TimelineRow({
  item,
  detail,
  expertName,
  pendingApprovalIds,
  approvalBusy,
  onResolve,
  onOpenChanges
}: {
  item: TimelineItem;
  detail: TaskDetail;
  expertName: (id: string) => string;
  pendingApprovalIds: Set<string>;
  approvalBusy: Record<string, "approve" | "reject">;
  onResolve: (approvalId: string, approved: boolean) => void;
  onOpenChanges: () => void;
}) {
  switch (item.kind) {
    case "follow_up":
      return (
        <div className="flex justify-end">
          <div className="max-w-[85%] rounded-2xl bg-muted px-3.5 py-2 text-sm leading-6">{item.prompt}</div>
        </div>
      );
    case "worktree":
      return <WorktreeRow item={item} onOpenChanges={onOpenChanges} />;
    case "vision":
      return (
        <div className="rounded-lg border border-border bg-surface p-3">
          <p className="whitespace-pre-wrap text-caption leading-relaxed">
            已分析 {item.attachmentIds.length} 张图片附件：{item.summary}
          </p>
          <span className="mt-1 block text-[11px] text-muted-foreground">视觉模型产出已并入任务上下文</span>
        </div>
      );
    case "plan":
      return (
        <div className="rounded-lg border border-border bg-surface p-3">
          <p className="text-sm leading-6">{item.plan.goalSummary}</p>
          <span className="mt-1 block text-caption text-muted-foreground">已拆解 {item.plan.nodes.length} 个执行步骤</span>
        </div>
      );
    case "node": {
      const node = detail.nodes[item.nodeId];
      return node ? <NodeCard node={node} expertName={expertName} /> : null;
    }
    case "terminal":
      return <TerminalBlock text={item.text} />;
    case "approval":
      return (
        <ApprovalCard
          item={item}
          pending={pendingApprovalIds.has(item.approval.approvalId)}
          busy={approvalBusy[item.approval.approvalId]}
          onResolve={onResolve}
        />
      );
    case "job":
      return (
        <div className="flex items-center gap-2 rounded-lg border border-border bg-surface px-3 py-2">
          <Terminal className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate font-mono text-caption" title={item.command}>
            {item.command}
          </span>
          {item.status === "running" ? (
            <Badge variant="warning" className="shrink-0 gap-1">
              <Loader2 className="h-3 w-3 animate-spin" />
              后台运行
            </Badge>
          ) : item.status === "completed" ? (
            <Badge variant="success" className="shrink-0">
              已完成
            </Badge>
          ) : (
            <Badge variant="destructive" className="shrink-0">
              {item.status}
            </Badge>
          )}
        </div>
      );
    case "finished":
      return item.status === "completed" ? (
        <div className="flex items-center gap-2 text-caption text-emerald-700">
          <CircleCheck className="h-4 w-4" />
          任务已完成
        </div>
      ) : item.status === "cancelled" ? (
        <div className="flex items-center gap-2 text-caption text-muted-foreground">
          <CircleSlash className="h-4 w-4" />
          任务已取消
        </div>
      ) : (
        <div className="flex items-center gap-2 text-caption text-destructive">
          <CircleX className="h-4 w-4" />
          任务执行失败，可查看详情定位问题后重新派发
        </div>
      );
  }
}

function WorktreeRow({
  item,
  onOpenChanges
}: {
  item: Extract<TimelineItem, { kind: "worktree" }>;
  onOpenChanges: () => void;
}) {
  switch (item.action) {
    case "created":
      return (
        <div className="flex items-center gap-2 text-caption text-muted-foreground" title={item.worktreePath}>
          <GitBranch className="h-4 w-4" />
          <span>
            已创建隔离工作树 <code className="font-mono">{item.branch}</code>，变更不会影响主工作区
          </span>
        </div>
      );
    case "committed":
      return item.hasChanges ? (
        <button
          type="button"
          onClick={onOpenChanges}
          className="flex w-full items-center gap-2 rounded-lg border border-border bg-surface px-3 py-2 text-left text-caption hover:border-border-strong"
        >
          <GitBranch className="h-4 w-4 text-muted-foreground" />
          <span className="flex-1">
            变更了 {item.changedFiles} 个文件（已提交到 {item.branch}）
          </span>
          <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
        </button>
      ) : (
        <div className="flex items-center gap-2 text-caption text-muted-foreground">
          <GitBranch className="h-4 w-4" />
          本轮未产生代码变更
        </div>
      );
    case "applied":
      return (
        <div className="flex items-center gap-2 text-caption text-emerald-700">
          <GitMerge className="h-4 w-4" />
          已把 {item.changedFiles} 个文件的变更应用到主工作区（暂存未提交）
        </div>
      );
    case "discarded":
      return (
        <div className="flex items-center gap-2 text-caption text-muted-foreground">
          <Trash2 className="h-4 w-4" />
          已丢弃隔离工作树与分支 {item.branch}
        </div>
      );
  }
}

function NodeStatusIcon({ status }: { status: NodeState["status"] }) {
  switch (status) {
    case "running":
      return <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />;
    case "waiting_approval":
      return <ShieldAlert className="h-3.5 w-3.5 text-amber-600" />;
    case "completed":
      return <CircleCheck className="h-3.5 w-3.5 text-emerald-600" />;
    case "failed":
      return <CircleX className="h-3.5 w-3.5 text-destructive" />;
    default:
      return <Circle className="h-3.5 w-3.5 text-muted-foreground/50" />;
  }
}

function NodeCard({ node, expertName }: { node: NodeState; expertName: (id: string) => string }) {
  const [manual, setManual] = useState<boolean | null>(null);
  const autoOpen = node.status === "running" || node.status === "waiting_approval" || node.status === "failed";
  const open = manual ?? autoOpen;
  const outRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    const el = outRef.current;
    if (el && open) el.scrollTop = el.scrollHeight;
  }, [node.output, open]);

  return (
    <div className="rounded-lg border border-border">
      <button
        type="button"
        onClick={() => setManual(!open)}
        aria-expanded={open}
        className="flex w-full items-center gap-2 px-3 py-2 text-left"
      >
        {open ? (
          <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
        )}
        <NodeStatusIcon status={node.status} />
        <span className="min-w-0 flex-1 truncate text-sm">{node.title}</span>
        <span className="shrink-0 text-caption text-muted-foreground">{expertName(node.expertId)}</span>
      </button>
      {open && node.output && (
        <pre
          ref={outRef}
          className="max-h-64 overflow-y-auto whitespace-pre-wrap border-t border-border px-3 py-2 font-mono text-caption leading-relaxed text-muted-foreground"
        >
          {node.output}
        </pre>
      )}
    </div>
  );
}

function TerminalBlock({ text }: { text: string }) {
  const ref = useRef<HTMLPreElement>(null);
  const pinnedRef = useRef(true);

  useEffect(() => {
    const el = ref.current;
    if (el && pinnedRef.current) el.scrollTop = el.scrollHeight;
  }, [text]);

  return (
    <div className="overflow-hidden rounded-lg border border-border">
      <div className="flex items-center gap-1.5 border-b border-border bg-surface px-3 py-1.5 text-caption text-muted-foreground">
        <Terminal className="h-3 w-3" />
        终端输出
      </div>
      <pre
        ref={ref}
        onScroll={() => {
          const el = ref.current;
          if (el) pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
        className="max-h-72 overflow-y-auto whitespace-pre-wrap bg-[var(--gray-12)] p-3 font-mono text-caption leading-relaxed text-[var(--gray-5)]"
      >
        {text}
      </pre>
    </div>
  );
}
