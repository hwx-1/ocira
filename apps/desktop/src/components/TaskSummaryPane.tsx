import React, { useMemo, useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  CircleX,
  FileCode2,
  FolderOpen,
  GitBranch,
  ListTodo,
  Loader2,
  Sparkles
} from "lucide-react";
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

/**
 * 右侧面板「任务摘要」页（对齐图三）：
 * 上半区展示任务待办 / DAG 执行进展，下半区展示上下文与关联文件，点击文件直接在右侧「文件」标签预览。
 */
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
  const [contextOpen, setContextOpen] = useState(true);
  const [contextTab, setContextTab] = useState<"files" | "other">("files");

  const nodes = useMemo(() => {
    if (!detail) return [];
    const ordered: Array<{ id: string; title: string; expertId: string; status: string }> = [];
    const seen = new Set<string>();
    for (const item of detail.items) {
      if (item.kind === "node" && !seen.has(item.nodeId)) {
        const node = detail.nodes[item.nodeId];
        if (node) {
          seen.add(item.nodeId);
          ordered.push({ id: node.nodeId, title: node.title, expertId: node.expertId, status: node.status });
        }
      }
    }
    for (const node of Object.values(detail.nodes)) {
      if (!seen.has(node.nodeId)) {
        seen.add(node.nodeId);
        ordered.push({ id: node.nodeId, title: node.title, expertId: node.expertId, status: node.status });
      }
    }
    return ordered.filter(node => !isSystemNodeId(node.id));
  }, [detail]);

  const completedNodes = nodes.filter((n) => n.status === "completed").length;
  const status = !task ? "未选择任务" : needsApproval ? "等待确认" : ({
    queued: "排队中", running: "执行中", completed: "已完成", waiting_input: "等待回答",
    cancelled: "已取消", interrupted: "已中断", failed: "执行失败"
  })[task.status];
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

  const expertName = (id: string) => experts.find((e) => e.id === id)?.name ?? id;

  return (
    <div className="oc-summary flex h-full min-h-0 flex-col overflow-y-auto text-xs text-fg">
      <h2 className="m-0 text-base font-medium">任务详情</h2>
      {task && <section className="oc-progress">
        <div className="flex items-center justify-between gap-2">
          <span className="oc-count">{status}</span>
          {nodes.length > 0 && <span className="font-code tabular-nums">{completedNodes} / {nodes.length}</span>}
        </div>
        {nodes.length > 0 && <div className="oc-segments" aria-hidden>
          {nodes.map(node => <i key={node.id} data-done={node.status === "completed"} data-running={node.status === "running"} />)}
        </div>}
        {current && <span className="block truncate text-fg-muted" title={current.title}>{current.title}</span>}
      </section>}
      {/* 待办 / 执行进展 */}
      <section className="flex flex-col">
        <button
          type="button"
          className="oc-button oc-button--compact self-start px-1 text-fg-muted"
          aria-expanded={todosOpen}
          onClick={() => setTodosOpen((v) => !v)}
        >
          <span>执行计划</span>
          {todosOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          {nodes.length > 0 && (
            <span className="ml-1 rounded-full bg-active px-1.5 py-0.5 text-[10px] text-fg-muted">
              {completedNodes}/{nodes.length}
            </span>
          )}
        </button>

        {todosOpen && (
          <div className="mt-2">
            {nodes.length === 0 ? (
              <div className="flex flex-col items-center justify-center gap-2 py-4 text-center">
                <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-subtle text-fg-faint">
                  <ListTodo size={16} />
                </div>
                <div className="text-[13px] font-medium text-fg">暂无待办</div>
                <p className="text-[11px] text-fg-faint">复杂任务的进展会显示在这里</p>
              </div>
            ) : (
              <div className="flex flex-col gap-0.5 pb-4">
                {nodes.map((node) => (
                  <div
                    key={node.id}
                    className="flex items-start gap-2 rounded-lg px-2 py-2 hover:bg-subtle/70"
                  >
                    <span className="mt-0.5 shrink-0">
                      {node.status === "completed" ? (
                        <CheckCircle2 size={14} className="text-blue" />
                      ) : node.status === "running" ? (
                        <Loader2 size={14} className="animate-spin text-blue" />
                      ) : node.status === "failed" ? (
                        <CircleX size={14} className="text-red" />
                      ) : (
                        <Circle size={14} className="text-fg-faint" />
                      )}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium text-fg" title={node.title}>
                        {node.title}
                      </div>
                      {node.expertId && (
                        <div className="mt-0.5 text-[10px] text-fg-faint">{expertName(node.expertId)}</div>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </section>

      {task && <section className="oc-summary-changes">
        <div className="mb-3 flex items-center gap-4 text-[13px]">
          <span className="mr-auto font-medium">文件变更</span>
          {files.length > 0 && <>
            <span className="text-green">+{files.reduce((sum, file) => sum + file.additions, 0)}</span>
            <span className="text-red">−{files.reduce((sum, file) => sum + file.deletions, 0)}</span>
          </>}
        </div>
        {files.map(file => <button type="button" key={file.path} title={file.path}
          className="flex w-full items-center gap-3 rounded-md py-2.5 text-left hover:bg-hover"
          onClick={() => onOpenFile(joinPath(detail?.worktree?.worktreePath || task.worktreePath || task.workspacePath, file.path))}>
          <FileCode2 size={14} className="shrink-0 text-fg-muted" />
          <span className="flex-1 truncate">{baseName(file.path)}</span>
          <span className="text-fg-muted">+{file.additions}</span><span className="text-fg-muted">−{file.deletions}</span>
        </button>)}
        <button type="button" className="oc-button mt-2 w-full border-line-strong" onClick={onOpenChanges}>
          <GitBranch size={14} />查看全部变更
        </button>
      </section>}
      {approvalPolicy && <div className="flex justify-between gap-4 text-fg-muted">
        <span className="shrink-0">审批策略</span><span>{approvalPolicy}</span>
      </div>}

      {/* 上下文与关联文件 */}
      <section className="flex flex-col">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            className="oc-button oc-button--compact px-1 text-fg-muted"
            aria-expanded={contextOpen}
            onClick={() => setContextOpen((v) => !v)}
          >
            <span>上下文</span>
            {contextOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </button>
        </div>
        {contextOpen && (
          <div className="mt-2 flex flex-col gap-3">
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                className={`flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium ${
                  contextTab === "files" ? "bg-active text-fg" : "text-fg-muted hover:bg-hover hover:text-fg"
                }`}
                aria-pressed={contextTab === "files"}
                onClick={() => setContextTab("files")}
              >
                <span className="h-1.5 w-1.5 rounded-full bg-blue-500" />
                <span>文件</span>
                {relatedFiles.length > 0 && <span className="text-[10px] text-fg-faint">{relatedFiles.length}</span>}
              </button>
              <button
                type="button"
                className={`flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium ${
                  contextTab === "other" ? "bg-active text-fg" : "text-fg-muted hover:bg-hover hover:text-fg"
                }`}
                aria-pressed={contextTab === "other"}
                onClick={() => setContextTab("other")}
              >
                <span className="h-1.5 w-1.5 rounded-full bg-fg-faint" />
                <span>其他</span>
              </button>
            </div>

            {contextTab === "files" ? (
              relatedFiles.length > 0 ? (
                <div className="flex flex-col gap-0.5">
                  {relatedFiles.map((file) => (
                    <button
                      key={file.path}
                      type="button"
                      className="group flex items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-hover"
                      onClick={() => onOpenFile(file.path)}
                      title={file.path}
                    >
                      <FileCode2 size={14} className="shrink-0 text-fg-faint group-hover:text-fg" />
                      <span className="min-w-0 flex-1 truncate text-fg">{file.label}</span>
                      {file.tag && (
                        <span className="shrink-0 rounded bg-active px-1.5 py-0.5 text-[10px] text-fg-muted">
                          {file.tag}
                        </span>
                      )}
                    </button>
                  ))}
                </div>
              ) : (
                <div className="flex flex-col items-start gap-2 px-1 py-3 text-[11px] text-fg-faint">
                  <span>当前任务暂无关联文件记录。</span>
                  <button
                    type="button"
                    className="oc-button oc-button--compact oc-button--subtle"
                    onClick={onOpenFilesTab}
                  >
                    <FolderOpen size={12} />
                    <span>打开项目文件树</span>
                  </button>
                </div>
              )
            ) : (
              <div className="flex flex-col gap-2 px-1 py-1 text-[11px]">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-fg-faint">工作目录</span>
                  <span className="truncate font-medium text-fg" title={task?.workspacePath || workspacePath}>
                    {baseName(task?.workspacePath || workspacePath) || "未选择"}
                  </span>
                </div>
                {task?.branchName && (
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-fg-faint">分支</span>
                    <span className="inline-flex items-center gap-1 truncate font-medium text-fg">
                      <GitBranch size={11} />
                      {task.branchName}
                    </span>
                  </div>
                )}
                {task?.modelName && (
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-fg-faint">模型</span>
                    <span className="inline-flex items-center gap-1 truncate font-medium text-fg">
                      <Sparkles size={11} />
                      {task.modelName}
                    </span>
                  </div>
                )}
                <div className="flex items-center justify-between gap-2">
                  <span className="text-fg-faint">任务状态</span>
                  <span className="font-medium text-fg">{status}</span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-fg-faint">时间线事件</span>
                  <span className="tabular-nums font-medium text-fg">{detail?.items.length ?? 0}</span>
                </div>
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
}
