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
import { TaskCloudHistory } from "./TaskCloudHistory";

interface TaskThreadProps {
  task: TaskSummary;
  detail: TaskDetail | undefined;
  experts: ExpertConfig[];
  pendingApprovals: ApprovalItem[];
  approvalBusy: Record<string, "approve" | "reject">;
  onResolve: (approvalId: string, approved: boolean, feedback?: string) => void;
  onRefresh: () => void;
  onOpenWeb: () => void;
  changesOpen: boolean;
  onToggleChanges: () => void;
  onOpenChanges: () => void;
  composer: React.ReactNode;
  cloudAccountId?: string | null;
}

const ICON_BTN =
  "flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-40";
const CHIP = "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium whitespace-nowrap";
const CHIP_GRAY = `${CHIP} bg-active text-fg-muted`;
const CHIP_GREEN = `${CHIP} bg-green-bg text-green`;
const CHIP_RED = `${CHIP} bg-red-bg text-red`;
const META_ROW = "flex items-center gap-1.5 py-0.5 text-xs text-fg-faint";

/** Codex 式任务线程：顶部标题栏 + 对话时间线 + 底部输入框 */
export function TaskThread(props: TaskThreadProps) {
  const { task, detail, experts, pendingApprovals, approvalBusy, onResolve, onRefresh, onOpenWeb, changesOpen, onToggleChanges, onOpenChanges, composer, cloudAccountId } = props;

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
    <div className="flex min-w-0 flex-1 flex-col bg-surface">
      <header className="flex h-[46px] shrink-0 items-center gap-2 border-b border-line px-3.5">
        <span className="min-w-0 truncate text-[13px] font-semibold text-fg" title={task.prompt}>
          {task.prompt}
        </span>
        <span className="min-w-0 truncate text-xs text-fg-faint">{baseName(task.workspacePath)}</span>
        {task.modelName && (
          <span
            className={`${CHIP_GRAY} max-w-[168px] overflow-hidden text-ellipsis`}
            title={task.modelSource === "official" ? "本轮使用官方模型" : "本轮使用自带 Key"}
          >
            {task.modelName}
          </span>
        )}
        {task.isolation === "worktree" && task.branchName && (
          <span className={CHIP_GRAY} title={`隔离分支: ${task.branchName}`}>
            <GitBranch size={10} />
            {task.branchName}
          </span>
        )}
        {task.status === "running" && (
          <span className={CHIP_GRAY}>
            <Loader2 size={10} className="animate-spin" />
            执行中
          </span>
        )}
        {task.status === "queued" && <span className={CHIP_GRAY}>排队中</span>}
        <div className="flex-1" />
        <TaskCloudHistory
          taskId={task.id}
          localLastSeq={detail?.lastSeq ?? 0}
          accountId={cloudAccountId}
        />
        <button type="button" className={ICON_BTN} onClick={onRefresh} title="刷新任务事件">
          <RotateCw size={14} />
        </button>
        <button type="button" className={ICON_BTN} onClick={onOpenWeb} title="打开 Web 完整工作台">
          <ExternalLink size={14} />
        </button>
        <button
          type="button"
          className={`${ICON_BTN} ${changesOpen ? "bg-active text-fg" : ""}`}
          onClick={onToggleChanges}
          title="变更与审批面板"
        >
          <PanelRight size={14} />
        </button>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto" ref={scrollRef} onScroll={handleScroll}>
        <div className="mx-auto flex w-full max-w-[760px] flex-col gap-3.5 px-6 pt-6 pb-3 max-[980px]:px-3.5">
          <div className="flex justify-end">
            <div className="max-w-[85%] rounded-[18px] bg-bubble px-4 py-2.5 text-[13px] leading-[1.65] break-words whitespace-pre-wrap">
              {task.prompt}
            </div>
          </div>

          {!detail?.loaded && (
            <div className={META_ROW}>
              <Loader2 size={13} className="animate-spin" />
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
            <div className={META_ROW}>
              <Loader2 size={13} className="animate-spin" />
              {task.status === "queued" ? "任务排队中，等待执行槽位…" : "主控专家正在拆解任务…"}
            </div>
          )}
        </div>
      </div>

      <div className="shrink-0 px-6 pt-1.5 pb-4 max-[980px]:px-3.5">{composer}</div>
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
  onResolve: (approvalId: string, approved: boolean, feedback?: string) => void;
  onOpenChanges: () => void;
}) {
  switch (item.kind) {
    case "follow_up":
      return (
        <div className="flex justify-end">
          <div className="max-w-[85%] rounded-[18px] bg-bubble px-4 py-2.5 text-[13px] leading-[1.65] break-words whitespace-pre-wrap">
            {item.prompt}
          </div>
        </div>
      );
    case "worktree":
      return <WorktreeRow item={item} onOpenChanges={onOpenChanges} />;
    case "vision":
      return (
        <div>
          <p className="m-0 mb-1 text-[13px] leading-[1.65] whitespace-pre-wrap text-fg-muted">
            🖼 已分析 {item.attachmentIds.length} 张图片附件：{item.summary}
          </p>
          <span className="text-xs text-fg-faint">视觉模型产出已并入任务上下文</span>
        </div>
      );
    case "plan":
      return (
        <div>
          <p className="m-0 mb-1 text-[13px] leading-[1.65] whitespace-pre-wrap text-fg-muted">{item.plan.goalSummary}</p>
          <span className="text-xs text-fg-faint">已拆解 {item.plan.nodes.length} 个执行步骤</span>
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
        <div className="flex items-center gap-2 rounded-xl border border-line px-3 py-2 text-[12.5px] text-fg-muted">
          <Terminal size={13} className="shrink-0 text-fg-faint" />
          <span className="min-w-0 flex-1 truncate font-code text-[11.5px]" title={item.command}>
            {item.command}
          </span>
          {item.status === "running" ? (
            <span className={CHIP_GRAY}>
              <Loader2 size={10} className="animate-spin" />
              后台运行
            </span>
          ) : item.status === "completed" ? (
            <span className={CHIP_GREEN}>已完成</span>
          ) : (
            <span className={CHIP_RED}>{item.status}</span>
          )}
        </div>
      );
    case "finished":
      return item.status === "completed" ? (
        <div className={META_ROW}>
          <CircleCheck size={14} className="text-green" />
          <span>任务已完成</span>
        </div>
      ) : item.status === "cancelled" ? (
        <div className={META_ROW}>
          <CircleSlash size={14} className="text-fg-faint" />
          <span>任务已取消</span>
        </div>
      ) : (
        <div className={META_ROW}>
          <CircleX size={14} className="text-red" />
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
        <div className={META_ROW} title={item.worktreePath}>
          <GitBranch size={14} className="shrink-0 text-fg-muted" />
          <span>
            已创建隔离工作树 <code className="font-code text-[11.5px]">{item.branch}</code>
            ，变更不会影响主工作区
          </span>
        </div>
      );
    case "committed":
      return item.hasChanges ? (
        <button
          type="button"
          className="flex w-full items-center gap-2 rounded-xl border border-line px-3 py-2 text-left text-[12.5px] text-fg hover:bg-subtle"
          onClick={onOpenChanges}
        >
          <GitBranch size={14} className="shrink-0 text-fg-muted" />
          <span className="flex-1">
            变更了 {item.changedFiles} 个文件（已提交到 {item.branch}）
          </span>
          <ChevronRight size={13} className="shrink-0 text-fg-faint" />
        </button>
      ) : (
        <div className={META_ROW}>
          <GitBranch size={14} className="shrink-0 text-fg-faint" />
          <span>本轮未产生代码变更</span>
        </div>
      );
    case "applied":
      return (
        <div className={META_ROW}>
          <GitMerge size={14} className="shrink-0 text-green" />
          <span>已把 {item.changedFiles} 个文件的变更应用到主工作区（暂存未提交）</span>
        </div>
      );
    case "discarded":
      return (
        <div className={META_ROW}>
          <Trash2 size={14} className="shrink-0 text-fg-faint" />
          <span>已丢弃隔离工作树与分支 {item.branch}</span>
        </div>
      );
  }
}

function NodeStatusIcon({ status }: { status: NodeState["status"] }) {
  switch (status) {
    case "running":
      return <Loader2 size={14} className="animate-spin text-fg-muted" />;
    case "waiting_approval":
      return <ShieldAlert size={14} className="text-amber" />;
    case "completed":
      return <CircleCheck size={14} className="text-green" />;
    case "failed":
      return <CircleX size={14} className="text-red" />;
    default:
      return <Circle size={14} className="text-fg-faint" />;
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
    <div className="overflow-hidden rounded-xl border border-line">
      <button type="button" className="flex w-full items-center gap-2 px-3 py-2 text-left text-[13px] text-fg hover:bg-subtle" onClick={() => setManual(!open)}>
        {open ? <ChevronDown size={13} className="shrink-0 text-fg-faint" /> : <ChevronRight size={13} className="shrink-0 text-fg-faint" />}
        <NodeStatusIcon status={node.status} />
        <span className="min-w-0 flex-1 truncate font-medium">{node.title}</span>
        <span className="shrink-0 text-[11px] text-fg-faint">{expertName(node.expertId)}</span>
      </button>
      {open && node.output && (
        <pre
          className="m-0 max-h-[260px] overflow-y-auto border-t border-line bg-subtle p-3 font-code text-[11.5px] leading-[1.6] break-words whitespace-pre-wrap text-fg-muted"
          ref={outRef}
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
    <div className="overflow-hidden rounded-xl border border-line">
      <div className="flex items-center gap-1.5 border-b border-line bg-subtle px-3 py-1.5 text-xs text-fg-muted">
        <Terminal size={12} />
        <span>终端输出</span>
      </div>
      <pre
        className="m-0 max-h-[240px] overflow-y-auto bg-subtle p-3 font-code text-[11.5px] leading-[1.6] break-words whitespace-pre-wrap text-fg-muted"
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
  onResolve: (approvalId: string, approved: boolean, feedback?: string) => void;
}) {
  const { approval, resolved, approved } = item;
  const [rejectingPlan, setRejectingPlan] = React.useState(false);
  const [planFeedback, setPlanFeedback] = React.useState("");
  const isResolved = resolved || !pending;
  const actionLabel =
    approval.actionType === "fs.writeFile"
      ? "写入文件"
      : approval.actionType.startsWith("computer.")
        ? "手机远程电脑操控"
        : approval.actionType === "plan.review"
          ? "执行前计划审查"
          : "执行命令";

  return (
    <div className={`rounded-xl border p-3 ${isResolved ? "border-line bg-subtle" : "border-amber-border bg-amber-bg"}`}>
      <div className={`mb-1.5 flex items-center gap-2 text-[13px] font-semibold ${isResolved ? "text-fg-muted" : "text-amber"}`}>
        {isResolved ? <ShieldCheck size={15} /> : <ShieldAlert size={15} />}
        <span>
          {isResolved ? `${actionLabel} · 已处理` : `${actionLabel} · 等待人工审批`}
        </span>
        {isResolved && (
          <span className={approved ? CHIP_GREEN : CHIP_RED}>{approved ? "已允许" : "已拒绝"}</span>
        )}
      </div>
      <div className="mb-2 text-[12.5px] leading-[1.6] break-words text-fg-muted">{approval.summary}</div>
      {approval.payload.plan ? (
        <div className="mb-2 rounded-lg border border-line bg-surface p-2.5">
          <div className="mb-2 text-[12px] leading-[1.6] text-fg">{approval.payload.plan.goalSummary}</div>
          <ol className="m-0 flex list-none flex-col gap-1.5 p-0">
            {approval.payload.plan.nodes.map((node, index) => (
              <li key={node.id} className="flex items-start gap-2 text-[11.5px] leading-[1.55] text-fg-muted">
                <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-active text-[10px] text-fg">{index + 1}</span>
                <span className="min-w-0 flex-1">
                  <span className="text-fg">{node.title}</span>
                  <span className="mt-0.5 block text-fg-faint">
                    {node.expertId}{node.dependsOn.length > 0 ? ` · 依赖 ${node.dependsOn.join(", ")}` : ""}{node.isVerificationStep ? " · 验证步骤" : ""}
                  </span>
                </span>
              </li>
            ))}
          </ol>
        </div>
      ) : null}
      {approval.actionType.startsWith("computer.") && (
        <div className="mb-2 rounded-lg border border-line bg-surface px-2.5 py-2 text-[11.5px] leading-[1.6] text-fg-muted">
          <div>目标应用：{approval.payload.frontApp ?? "未知"}</div>
          {approval.payload.x !== undefined && <div>坐标：({approval.payload.x}, {approval.payload.y})</div>}
          {approval.payload.text && <div className="break-all">文本：{approval.payload.text}</div>}
          {approval.payload.keys && <div>按键：{approval.payload.keys}</div>}
          {approval.payload.direction && <div>滚动：{approval.payload.direction} × {approval.payload.amount ?? 5}</div>}
          <div className="text-amber">此请求来自手机远程操控；允许后只执行这一次动作。</div>
        </div>
      )}
      {approval.payload.command && (
        <pre className="m-0 rounded-lg border border-line bg-surface px-2.5 py-2 font-code text-[11.5px] break-all whitespace-pre-wrap text-fg">
          $ {approval.payload.command}
        </pre>
      )}
      {approval.payload.unifiedDiff && (
        <DiffView diffText={approval.payload.unifiedDiff} filePath={approval.payload.filePath} />
      )}
      {!isResolved && (
        <div className="mt-2.5 flex gap-2">
          <button
            type="button"
            className="flex items-center gap-1.5 rounded-full bg-accent px-3.5 py-1.5 text-[12.5px] font-medium text-accent-contrast hover:opacity-90 disabled:opacity-50"
            disabled={Boolean(busy)}
            onClick={() => onResolve(approval.approvalId, true)}
          >
            {busy === "approve" ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
            允许执行
          </button>
          <button
            type="button"
            className="flex items-center gap-1.5 rounded-full border border-line-strong bg-surface px-3.5 py-1.5 text-[12.5px] font-medium text-red hover:bg-red-bg disabled:opacity-50"
            disabled={Boolean(busy)}
            onClick={() => {
              if (approval.actionType === "plan.review") {
                setRejectingPlan(true);
                return;
              }
              onResolve(approval.approvalId, false);
            }}
          >
            {busy === "reject" ? <Loader2 size={13} className="animate-spin" /> : <X size={13} />}
            拒绝
          </button>
        </div>
      )}
      {!isResolved && rejectingPlan ? (
        <div className="mt-2 flex flex-col gap-2">
          <textarea
            className="min-h-[64px] w-full resize-y rounded-lg border border-line-strong bg-surface px-2.5 py-2 text-[12px] text-fg outline-none focus:border-accent"
            value={planFeedback}
            onChange={(event) => setPlanFeedback(event.target.value)}
            placeholder="说明计划需要如何调整（必填）"
            autoFocus
          />
          <div className="flex gap-2">
            <button type="button" className="btn" onClick={() => setRejectingPlan(false)}>返回</button>
            <button
              type="button"
              className="rounded-full bg-red px-3.5 py-1.5 text-[12.5px] font-medium text-white disabled:opacity-40"
              disabled={!planFeedback.trim() || Boolean(busy)}
              onClick={() => onResolve(approval.approvalId, false, planFeedback.trim())}
            >
              确认驳回计划
            </button>
          </div>
        </div>
      ) : null}
      {isResolved && item.feedback ? (
        <div className="mt-2 rounded-lg bg-surface px-2.5 py-2 text-[11.5px] leading-[1.6] text-fg-muted">
          审阅意见：{item.feedback}
        </div>
      ) : null}
    </div>
  );
}
