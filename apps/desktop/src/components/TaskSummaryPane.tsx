import { ChangeCounts, FileTypeIcon, gitTone, GIT_TEXT_CLASS } from "../lib/file-icons";
import { useMemo, useState } from "react";
import { taskFeedbackState, TaskState } from "./TaskFeedback";
import { expertDisplayName } from "./visual/agent-visual-model";
import { activeWorkflow } from "../lib/workflow-state";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleX,
  FolderOpen,
  GitBranch,
  ShieldAlert,
  SkipForward,
  Loader2,
  Sparkles
} from "lucide-react";
import { useNow } from "./thread/ThreadPrimitives";
import { formatDuration } from "./thread/activity-model";
import type { FileChangeStat } from "./thread/ActivityLog";
import type { ExpertConfig } from "@myagent/protocol-sdk";
import {
  baseName, isSystemNodeId,
  isAbsolutePath,
  joinPath,
  type FileProposal,
  type TaskDetail,
  type TaskSummary
} from "../lib/workspace-types";
import type { WorktreeDiffState } from "./ChangesPanel";

interface TaskSummaryPaneProps {
  files: FileChangeStat[];
  needsApproval: boolean;
  approvalPolicy?: string;
  onOpenChanges: () => void;
  task: TaskSummary | null;
  detail: TaskDetail | undefined;
  experts: ExpertConfig[];
  fileProposals: FileProposal[];
  worktreeDiff: WorktreeDiffState;
  workspacePath: string;
  onOpenFile: (path: string) => void;
  onOpenFilesTab: () => void;
}

interface RelatedFile {
  path: string;
  label: string;
  tag?: string;
}

function parseDiffFiles(diffText: string): string[] {
  const files: string[] = [];
  const seen = new Set<string>();
  for (const line of diffText.split("\n")) {
    const match = line.match(/^\+\+\+\s+b\/(.+)$/);
    if (match && match[1] && !seen.has(match[1])) {
      seen.add(match[1]);
      files.push(match[1]);
    }
  }
  return files;
}

/** Keep the timer local so the file list and task plan do not rerender every second. */
function TaskElapsed({ task, detail }: { task: TaskSummary; detail?: TaskDetail }) {
  const live = task.status === "running" || task.status === "queued";
  const now = useNow(live);
  const times = useMemo(() => {
    const nodes = Object.values(detail?.nodes ?? {}).filter(node => !isSystemNodeId(node.nodeId));
    return nodes.reduce((span, node) => {
      span.start = Math.min(span.start, node.startedAt ?? node.steps?.[0]?.startedAt ?? Infinity);
      span.end = Math.max(span.end, node.completedAt ?? node.updatedAt ?? 0);
      return span;
    }, { start: Infinity, end: 0 });
  }, [detail?.nodes]);
  const start = Number.isFinite(times.start) ? times.start : task.createdAt;
  const end = live ? now : times.end || task.updatedAt;
  if (!start || end < start) return null;
  return <span className="shrink-0 tabular-nums" title="从首个节点开始的时间跨度">{formatDuration(end - start)}</span>;
}

export function TaskSummaryPane({
  files, needsApproval, approvalPolicy, onOpenChanges,
  task,
  detail,
  experts,
  fileProposals,
  worktreeDiff,
  workspacePath,
  onOpenFile,
  onOpenFilesTab
}: TaskSummaryPaneProps) {
  const [todosOpen, setTodosOpen] = useState(true);
  const [contextOpen, setContextOpen] = useState(false);

  const nodes = useMemo(() => {
    if (!detail) return [];
    const ordered: Array<{ id: string; title: string; expertId: string; status: string }> = [];
    const seen = new Set<string>();
    for (const item of detail.items) {
      if (item.kind === "node" && !seen.has(item.nodeId)) {
        const node = detail.nodes[item.nodeId];
        if (node) {
          seen.add(item.nodeId);
          ordered.push({ id: node.nodeId, title: node.title, expertId: node.expertId, status: node.skippedByUser ? "skipped" : node.status });
        }
      }
    }
    for (const node of Object.values(detail.nodes)) {
      if (!seen.has(node.nodeId)) {
        seen.add(node.nodeId);
        ordered.push({ id: node.nodeId, title: node.title, expertId: node.expertId, status: node.skippedByUser ? "skipped" : node.status });
      }
    }
    return ordered.filter(node => !isSystemNodeId(node.id));
  }, [detail]);

  const completedNodes = nodes.filter((n) => n.status === "completed").length;
  const current = nodes.find(node => node.status === "running" || node.status === "waiting_approval");

  const relatedFiles = useMemo<RelatedFile[]>(() => {
    const map = new Map<string, RelatedFile>();
    const root = task?.workspacePath || workspacePath;
    const push = (rawPath: string, tag?: string, customRoot?: string) => {
      const trimmed = rawPath.trim();
      if (!trimmed) return;
      const base = customRoot || root;
      const abs = isAbsolutePath(trimmed) ? trimmed : base ? joinPath(base, trimmed) : trimmed;
      if (!map.has(abs)) {
        map.set(abs, { path: abs, label: baseName(trimmed), tag });
      }
    };

    for (const proposal of fileProposals) {
      if (!task || proposal.taskId === task.id) {
        push(proposal.filePath, "待审阅", proposal.root);
      }
    }

    if (detail) {
      for (const item of detail.items) {
        if (item.kind === "approval" && item.approval.payload.filePath && !item.approval.payload.externalOutput) {
          push(
            item.approval.payload.filePath,
            item.expired ? "已失效" : item.resolved ? (item.approved ? "已批准" : "已拒绝") : "待审阅",
            item.approval.payload.rootPath
          );
        }
      }
    }

    if (worktreeDiff.data?.diff) {
      for (const rel of parseDiffFiles(worktreeDiff.data.diff)) {
        push(rel, "分支变更", task?.worktreePath ?? root);
      }
    }

    return Array.from(map.values());
  }, [detail, fileProposals, task, workspacePath, worktreeDiff.data?.diff]);

  const expertName = (id: string) => expertDisplayName(id, experts.find((e) => e.id === id)?.name);

  if (!task) return null;
  const root = task.workspacePath || workspacePath;
  const state = taskFeedbackState(task, needsApproval);
  const control = !needsApproval ? activeWorkflow(task, detail)?.control : undefined;
  const waiting = control?.retryable.length ? "有步骤需要处理" : control?.paused ? "工作流已暂停" : "";
  const fileRoot = detail?.worktree?.worktreePath || task.worktreePath || root;
  const metadata = [
    { label: "工作目录", text: baseName(root), title: root, icon: FolderOpen },
    { label: "分支", text: task.branchName, icon: GitBranch },
    { label: "模型", text: task.modelName, icon: Sparkles },
    { label: "审批策略", text: approvalPolicy, icon: ShieldAlert },
    { label: "时间线事件", text: detail && String(detail.items.length) }
  ];

  return (
    <div className="oc-summary flex h-full min-h-0 flex-col overflow-y-auto text-xs text-fg">
      <section className="oc-progress" aria-label="任务进度">
        <div className="flex items-center justify-between gap-2 text-fg-muted">
          {nodes.length ? <>
            <span>任务进度</span>
            <span className="font-code tabular-nums">{completedNodes} / {nodes.length}</span>
          </> : <>
            <TaskState status={state} />
            <TaskElapsed task={task} detail={detail} />
          </>}
        </div>
        {nodes.length > 0 && <>
          <div className="oc-segments" aria-hidden>
            {nodes.map(node => <i key={node.id} data-state={node.status} />)}
          </div>
          <div className="flex items-center justify-between gap-3 text-fg-muted">
            {waiting ? <span className={control?.paused ? "text-amber" : "text-red"}>{waiting}</span> : current && state === "running"
              ? <span className="min-w-0 truncate" title={current.title}>{current.title}</span>
              : <TaskState status={state} />}
            <TaskElapsed task={task} detail={detail} />
          </div>
        </>}
      </section>

      {nodes.length > 0 && <section>
        <button type="button" className="oc-summary-heading" aria-expanded={todosOpen}
          onClick={() => setTodosOpen(v => !v)}>
          执行计划 {todosOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </button>
        {todosOpen && <ol className="m-0 mt-2 list-none p-0">
          {nodes.map(node => <li key={node.id} className="flex items-center gap-2.5 py-2">
            {node.status === "completed" ? <CheckCircle2 size={14} className="shrink-0 text-green" aria-label="已完成" />
              : node.status === "running" ? <Loader2 size={14} className="shrink-0 animate-spin text-[var(--oc-running)]" aria-label="执行中" />
              : node.status === "waiting_approval" ? <ShieldAlert size={14} className="shrink-0 text-amber" aria-label="待审批" />
              : node.status === "skipped" ? <SkipForward size={14} className="shrink-0 text-fg-muted" aria-label="已跳过" />
              : node.status === "failed" ? <CircleX size={14} className="shrink-0 text-red" aria-label="失败" />
              : <Circle size={14} className="shrink-0 text-fg-faint" />}
            <span className="min-w-0 flex-1 truncate" title={node.title}>{node.title}</span>
            {node.expertId && <span className="max-w-[36%] truncate text-[11px] text-fg-muted" title={expertName(node.expertId)}>
              {expertName(node.expertId)}
            </span>}
          </li>)}
        </ol>}
      </section>}

      {files.length > 0 && <section className="oc-summary-changes">
        <div className="mb-2 flex items-center gap-4 text-[13px]">
          <span className="mr-auto font-medium">文件变更</span>
          <ChangeCounts aligned additions={files.reduce((sum, file) => sum + file.additions, 0)}
            deletions={files.reduce((sum, file) => sum + file.deletions, 0)} />
        </div>
        {files.map(file => <button type="button" key={file.path} title={file.path}
          className="flex w-full items-center gap-2.5 rounded-md py-2.5 text-left hover:bg-hover"
          onClick={() => onOpenFile(isAbsolutePath(file.path) ? file.path : joinPath(fileRoot, file.path))}>
          <FileTypeIcon name={file.path} size={17} />
          <span className={`min-w-0 flex-1 truncate ${file.status ? GIT_TEXT_CLASS[gitTone(file.status)] : ""}`}>{baseName(file.path)}</span>
          <ChangeCounts aligned additions={file.additions} deletions={file.deletions} />
        </button>)}
        <button type="button" className="oc-button oc-button--subtle mt-2 w-full" onClick={onOpenChanges}>
          <GitBranch size={14} />查看全部变更
        </button>
      </section>}

      <section>
        <button type="button" className="oc-summary-heading" aria-expanded={contextOpen}
          onClick={() => setContextOpen(v => !v)}>
          上下文 {relatedFiles.length > 0 && <span className="text-fg-muted">{relatedFiles.length}</span>}
          {contextOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </button>
        {contextOpen && <div className="mt-2 flex flex-col gap-1">
          {metadata.map(({ label, text, title, icon: Icon }) => text && (
            <div key={label} className="flex items-center gap-2 py-1.5 text-fg-muted">
              {Icon && <Icon size={13} className="shrink-0" />}
              <span className="shrink-0">{label}</span>
              <span title={title || text} className="ml-auto min-w-0 truncate text-fg">{text}</span>
            </div>
          ))}
          {relatedFiles.map(file => <button key={file.path} type="button"
            className="flex items-center gap-2 rounded-md py-1.5 text-left hover:bg-hover"
            onClick={() => onOpenFile(file.path)} title={file.path}>
            <FileTypeIcon name={file.path} />
            <span className="min-w-0 flex-1 truncate">{file.label}</span>
            {file.tag && <span className="shrink-0 text-[11px] text-fg-muted">{file.tag}</span>}
          </button>)}
          <div className="mt-2 flex flex-wrap gap-1">
            <button type="button" className="oc-button oc-button--compact" onClick={onOpenFilesTab}>
              <FolderOpen size={13} />打开项目文件树
            </button>
            {!files.length && <button type="button" className="oc-button oc-button--compact" onClick={onOpenChanges}>
              <GitBranch size={13} />查看全部变更
            </button>}
          </div>
        </div>}
      </section>
    </div>
  );
}
