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
import type { ExpertConfig } from "@myagent/protocol-sdk";
import {
  baseName,
  isAbsolutePath,
  joinPath,
  type FileProposal,
  type TaskDetail,
  type TaskSummary
} from "../lib/workspace-types";
import type { WorktreeDiffState } from "./ChangesPanel";

interface TaskSummaryPaneProps {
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
    return ordered;
  }, [detail]);

  const completedNodes = nodes.filter((n) => n.status === "completed").length;
  const progressPct = useMemo(() => {
    if (nodes.length > 0) return Math.round((completedNodes / nodes.length) * 100);
    if (!task) return 0;
    if (task.status === "completed") return 100;
    if (task.status === "running") return 35;
    if (task.status === "queued") return 10;
    return 0;
  }, [nodes.length, completedNodes, task]);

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
        if (item.kind === "approval" && item.approval.payload.filePath) {
          push(
            item.approval.payload.filePath,
            item.resolved ? (item.approved ? "已写入" : "已拒绝") : "待审阅",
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
    <div className="flex h-full min-h-0 flex-col overflow-y-auto bg-surface px-4 py-3 text-xs text-fg">
      {/* 待办 / 执行进展 */}
      <section className="flex flex-col">
        <button
          type="button"
          className="flex items-center gap-1 self-start rounded px-1 py-1 text-xs font-medium text-fg-muted hover:bg-hover hover:text-fg"
          onClick={() => setTodosOpen((v) => !v)}
        >
          <span>待办</span>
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
              <div className="flex flex-col items-center justify-center gap-2 py-12 text-center">
                <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-line bg-subtle text-fg-faint">
                  <ListTodo size={16} />
                </div>
                <div className="text-[13px] font-medium text-fg">暂无待办</div>
                <p className="text-[11px] text-fg-faint">复杂任务的进展会显示在这里</p>
              </div>
            ) : (
              <div className="flex flex-col gap-1.5 pb-4">
                {nodes.map((node) => (
                  <div
                    key={node.id}
                    className="flex items-start gap-2 rounded-lg border border-line bg-subtle/50 px-2.5 py-2"
                  >
                    <span className="mt-0.5 shrink-0">
                      {node.status === "completed" ? (
                        <CheckCircle2 size={14} className="text-green" />
                      ) : node.status === "running" ? (
                        <Loader2 size={14} className="animate-spin text-amber" />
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

      <div className="my-3 h-px bg-line" />

      {/* 上下文与关联文件 */}
      <section className="flex min-h-0 flex-1 flex-col">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            className="flex items-center gap-1 rounded px-1 py-1 text-xs font-medium text-fg-muted hover:bg-hover hover:text-fg"
            onClick={() => setContextOpen((v) => !v)}
          >
            <span>上下文</span>
            {contextOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </button>
          <span className="text-[11px] tabular-nums text-fg-faint">{progressPct}%</span>
        </div>

        {contextOpen && (
          <div className="mt-2 flex flex-col gap-3">
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-active">
              <div
                className="h-full rounded-full bg-fg-muted/60 transition-[width] duration-300"
                style={{ width: `${Math.max(progressPct, task ? 6 : 0)}%` }}
              />
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                className={`flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium ${
                  contextTab === "files" ? "bg-active text-fg" : "text-fg-muted hover:bg-hover hover:text-fg"
                }`}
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
                <div className="flex flex-col items-start gap-2 rounded-lg border border-dashed border-line px-3 py-4 text-[11px] text-fg-faint">
                  <span>当前任务暂无关联文件记录。</span>
                  <button
                    type="button"
                    className="inline-flex items-center gap-1.5 rounded-md border border-line bg-surface px-2.5 py-1 text-fg hover:bg-hover"
                    onClick={onOpenFilesTab}
                  >
                    <FolderOpen size={12} />
                    <span>打开项目文件树</span>
                  </button>
                </div>
              )
            ) : (
              <div className="flex flex-col gap-2 rounded-lg border border-line bg-subtle/40 p-3 text-[11px]">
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
                  <span className="font-medium text-fg">{task ? task.status : "未选择任务"}</span>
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
