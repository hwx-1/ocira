import React, { useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleCheck,
  CircleSlash,
  CircleX,
  ExternalLink,
  GitBranch,
  GitMerge,
  Loader2,
  PanelRight,
  RotateCw,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Trash2,
  X
} from "lucide-react";
import type { ExpertConfig } from "@myagent/protocol-sdk";
import {
  baseName,
  type ApprovalItem,
  type NodeState,
  type TaskDetail,
  type TaskSummary,
  type TimelineItem
} from "../lib/workspace-types";
import { DiffView } from "./DiffView";

interface TaskThreadProps {
  task: TaskSummary;
  detail: TaskDetail | undefined;
  experts: ExpertConfig[];
  pendingApprovals: ApprovalItem[];
  approvalBusy: Record<string, "approve" | "reject">;
  onResolve: (approvalId: string, approved: boolean) => void;
  onRefresh: () => void;
  onOpenWeb: () => void;
  changesOpen: boolean;
  onToggleChanges: () => void;
  onOpenChanges: () => void;
  composer: React.ReactNode;
}

/** Codex 式任务线程：顶部标题栏 + 对话时间线 + 底部输入框 */
export function TaskThread(props: TaskThreadProps) {
  const { task, detail, experts, pendingApprovals, approvalBusy, onResolve, onRefresh, onOpenWeb, changesOpen, onToggleChanges, onOpenChanges, composer } = props;

  const scrollRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };

  useEffect(() => {
    const el = scrollRef.current;
    if (el && pinnedRef.current) el.scrollTop = el.scrollHeight;
  }, [detail]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    pinnedRef.current = true;
  }, [task.id]);

  const pendingIds = new Set(pendingApprovals.map((a) => a.approvalId));
  const expertName = (id: string) => experts.find((e) => e.id === id)?.name ?? id;

  return (
    <div className="main-area">
      <header className="thread-header">
        <span className="header-title" title={task.prompt}>
          {task.prompt}
        </span>
        <span className="header-sub">{baseName(task.workspacePath)}</span>
        {task.modelName && (
          <span className="chip chip-gray task-model-chip" title={task.modelSource === "official" ? "本轮使用官方模型" : "本轮使用自带 Key"}>
            {task.modelName}
          </span>
        )}
        {task.isolation === "worktree" && task.branchName && (
          <span className="chip chip-gray" title={`隔离分支: ${task.branchName}`}>
            <GitBranch size={10} />
            {task.branchName}
          </span>
        )}
        {task.status === "running" && (
          <span className="chip chip-gray">
            <Loader2 size={10} className="spin" />
            执行中
          </span>
        )}
        {task.status === "queued" && <span className="chip chip-gray">排队中</span>}
        <div className="header-spacer" />
        <button type="button" className="icon-btn" onClick={onRefresh} title="刷新任务事件">
          <RotateCw size={14} />
        </button>
        <button type="button" className="icon-btn" onClick={onOpenWeb} title="打开 Web 完整工作台">
          <ExternalLink size={14} />
        </button>
        <button
          type="button"
          className={`icon-btn${changesOpen ? " toggled" : ""}`}
          onClick={onToggleChanges}
          title="变更与审批面板"
        >
          <PanelRight size={14} />
        </button>
      </header>

      <div className="thread-scroll" ref={scrollRef} onScroll={handleScroll}>
        <div className="thread-body">
          <div className="user-bubble-row">
            <div className="user-bubble">{task.prompt}</div>
          </div>

          {!detail?.loaded && (
            <div className="finished-row">
              <Loader2 size={13} className="spin" />
              正在回放任务事件…
            </div>
          )}

          {detail?.items.map((item, i) => (
            <TimelineRow
              key={i}
              item={item}
              detail={detail}
              expertName={expertName}
              pendingIds={pendingIds}
              approvalBusy={approvalBusy}
              onResolve={onResolve}
              onOpenChanges={onOpenChanges}
            />
          ))}

          {detail?.loaded && detail.items.length === 0 && (task.status === "running" || task.status === "queued") && (
            <div className="finished-row">
              <Loader2 size={13} className="spin" />
              {task.status === "queued" ? "任务排队中，等待执行槽位…" : "主控专家正在拆解任务…"}
            </div>
          )}
        </div>
      </div>

      <div className="composer-wrap">{composer}</div>
    </div>
  );
}

function TimelineRow({
  item,
  detail,
  expertName,
  pendingIds,
  approvalBusy,
  onResolve,
  onOpenChanges
}: {
  item: TimelineItem;
  detail: TaskDetail;
  expertName: (id: string) => string;
  pendingIds: Set<string>;
  approvalBusy: Record<string, "approve" | "reject">;
  onResolve: (approvalId: string, approved: boolean) => void;
  onOpenChanges: () => void;
}) {
  switch (item.kind) {
    case "follow_up":
      return (
        <div className="user-bubble-row">
          <div className="user-bubble">{item.prompt}</div>
        </div>
      );
    case "worktree":
      return <WorktreeRow item={item} onOpenChanges={onOpenChanges} />;
    case "vision":
      return (
        <div className="plan-block">
          <p className="plan-summary" style={{ whiteSpace: "pre-wrap" }}>
            🖼 已分析 {item.attachmentIds.length} 张图片附件：{item.summary}
          </p>
          <span className="plan-meta">视觉模型产出已并入任务上下文</span>
        </div>
      );
    case "plan":
      return (
        <div className="plan-block">
          <p className="plan-summary">{item.plan.goalSummary}</p>
          <span className="plan-meta">已拆解 {item.plan.nodes.length} 个执行步骤</span>
        </div>
      );
    case "node": {
      const node = detail.nodes[item.nodeId];
      if (!node) return null;
      return <NodeCard node={node} expertName={expertName} />;
    }
    case "terminal":
      return <TerminalBlock text={item.text} />;
    case "approval":
      return (
        <ApprovalCard
          item={item}
          pending={pendingIds.has(item.approval.approvalId)}
          busy={approvalBusy[item.approval.approvalId]}
          onResolve={onResolve}
        />
      );
    case "job":
      return (
        <div className="job-row">
          <Terminal size={13} color="#8f8f8f" />
          <span className="job-cmd" title={item.command}>
            {item.command}
          </span>
          {item.status === "running" ? (
            <span className="chip chip-gray">
              <Loader2 size={10} className="spin" />
              后台运行
            </span>
          ) : item.status === "completed" ? (
            <span className="chip chip-green">已完成</span>
          ) : (
            <span className="chip chip-red">{item.status}</span>
          )}
        </div>
      );
    case "finished":
      return item.status === "completed" ? (
        <div className="finished-row">
          <CircleCheck size={14} color="#1a7f37" />
          <span>任务已完成</span>
        </div>
      ) : item.status === "cancelled" ? (
        <div className="finished-row">
          <CircleSlash size={14} color="#8f8f8f" />
          <span>任务已取消</span>
        </div>
      ) : (
        <div className="finished-row">
          <CircleX size={14} color="#cf222e" />
          <span>任务执行失败，可查看详情定位问题后重新派发</span>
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
        <div className="finished-row" title={item.worktreePath}>
          <GitBranch size={14} color="#5d5d5d" />
          <span>
            已创建隔离工作树 <code style={{ fontFamily: "var(--font-mono)", fontSize: 11.5 }}>{item.branch}</code>
            ，变更不会影响主工作区
          </span>
        </div>
      );
    case "committed":
      return item.hasChanges ? (
        <button type="button" className="worktree-changes-btn" onClick={onOpenChanges}>
          <GitBranch size={14} color="#5d5d5d" />
          <span>
            变更了 {item.changedFiles} 个文件（已提交到 {item.branch}）
          </span>
          <ChevronRight size={13} color="#8f8f8f" />
        </button>
      ) : (
        <div className="finished-row">
          <GitBranch size={14} color="#8f8f8f" />
          <span>本轮未产生代码变更</span>
        </div>
      );
    case "applied":
      return (
        <div className="finished-row">
          <GitMerge size={14} color="#1a7f37" />
          <span>已把 {item.changedFiles} 个文件的变更应用到主工作区（暂存未提交）</span>
        </div>
      );
    case "discarded":
      return (
        <div className="finished-row">
          <Trash2 size={14} color="#8f8f8f" />
          <span>已丢弃隔离工作树与分支 {item.branch}</span>
        </div>
      );
  }
}

function NodeStatusIcon({ status }: { status: NodeState["status"] }) {
  switch (status) {
    case "running":
      return <Loader2 size={14} className="spin" color="#5d5d5d" />;
    case "waiting_approval":
      return <ShieldAlert size={14} color="#d97706" />;
    case "completed":
      return <CircleCheck size={14} color="#1a7f37" />;
    case "failed":
      return <CircleX size={14} color="#cf222e" />;
    default:
      return <Circle size={14} color="#c2c2c2" />;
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
    <div className="node-card">
      <button type="button" className="node-head" onClick={() => setManual(!open)}>
        {open ? <ChevronDown size={13} color="#8f8f8f" /> : <ChevronRight size={13} color="#8f8f8f" />}
        <NodeStatusIcon status={node.status} />
        <span className="node-title">{node.title}</span>
        <span className="node-expert">{expertName(node.expertId)}</span>
      </button>
      {open && node.output && (
        <pre className="node-output" ref={outRef}>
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
    <div className="terminal-block">
      <div className="terminal-head">
        <Terminal size={12} />
        <span>终端输出</span>
      </div>
      <pre
        className="terminal-output"
        ref={ref}
        onScroll={() => {
          const el = ref.current;
          if (el) pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {text}
      </pre>
    </div>
  );
}

export function ApprovalCard({
  item,
  pending,
  busy,
  onResolve
}: {
  item: Extract<TimelineItem, { kind: "approval" }>;
  pending: boolean;
  busy?: "approve" | "reject";
  onResolve: (approvalId: string, approved: boolean) => void;
}) {
  const { approval, resolved, approved } = item;
  const isResolved = resolved || !pending;
  const actionLabel = approval.actionType === "fs.writeFile" ? "写入文件" : "执行命令";

  return (
    <div className={`approval-card${isResolved ? " resolved" : ""}`}>
      <div className="approval-title">
        {isResolved ? <ShieldCheck size={15} /> : <ShieldAlert size={15} />}
        <span>
          {isResolved ? `${actionLabel} · 已处理` : `${actionLabel} · 等待人工审批`}
        </span>
        {isResolved && (
          <span className={`chip ${approved ? "chip-green" : "chip-red"}`}>{approved ? "已允许" : "已拒绝"}</span>
        )}
      </div>
      <div className="approval-summary">{approval.summary}</div>
      {approval.payload.command && <pre className="cmd-pre">$ {approval.payload.command}</pre>}
      {approval.payload.unifiedDiff && (
        <DiffView diffText={approval.payload.unifiedDiff} filePath={approval.payload.filePath} />
      )}
      {!isResolved && (
        <div className="approval-actions">
          <button
            type="button"
            className="btn btn-primary"
            disabled={Boolean(busy)}
            onClick={() => onResolve(approval.approvalId, true)}
          >
            {busy === "approve" ? <Loader2 size={13} className="spin" /> : <Check size={13} />}
            允许执行
          </button>
          <button
            type="button"
            className="btn btn-danger-outline"
            disabled={Boolean(busy)}
            onClick={() => onResolve(approval.approvalId, false)}
          >
            {busy === "reject" ? <Loader2 size={13} className="spin" /> : <X size={13} />}
            拒绝
          </button>
        </div>
      )}
    </div>
  );
}
