"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { FolderSearch, GitBranch, Loader2, MessageSquarePlus, ShieldCheck, TestTubeDiagonal } from "lucide-react";
import type { AttachmentInfo, ExpertConfig, LogicalModel } from "@myagent/protocol-sdk";
import { ChangesPanel, type WorktreeDiffState } from "@/components/ChangesPanel";
import { TaskComposer } from "@/components/TaskComposer";
import { TaskThreadView } from "@/components/TaskThreadView";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { WorkspaceApi } from "@/lib/use-workspace";
import { rpcErrorMessage } from "@/lib/workspace-tabs";
import { baseName, relativeTime, type TaskRow } from "@/lib/timeline";

const SUGGESTIONS = [
  { icon: FolderSearch, text: "梳理当前项目的目录结构与架构，生成一份 README" },
  { icon: TestTubeDiagonal, text: "运行测试与类型检查，修复所有失败用例" },
  { icon: ShieldCheck, text: "审查未提交代码的安全风险与潜在 Bug" }
];

interface TaskThreadsPanelProps {
  workspace: WorkspaceApi;
  experts: ExpertConfig[];
  models: LogicalModel[];
  connected: boolean;
  defaultIsolation: "local" | "worktree";
  /** 选中任务由页面级持有：切换标签页再回来仍停在同一线程 */
  selectedId: string | null;
  onSelect: (taskId: string | null) => void;
}

function statusDot(status: TaskRow["status"]) {
  switch (status) {
    case "running":
      return "bg-amber-500";
    case "queued":
      return "bg-muted-foreground/40";
    case "completed":
      return "bg-emerald-500";
    case "failed":
      return "bg-destructive";
    default:
      return "bg-muted-foreground/30";
  }
}

/** 任务线程工作区：左侧任务列表 + 中间线程 / 新建任务 + 右侧变更与审批 */
export function TaskThreadsPanel({
  workspace,
  experts,
  models,
  connected,
  defaultIsolation,
  selectedId,
  onSelect
}: TaskThreadsPanelProps) {
  const { tasks, details, approvals, projects, ensureDetail, startTask, followUp, cancelTask } = workspace;
  const { fetchWorktreeDiff, applyWorktree, discardWorktree, resolveApproval, uploadAttachment } = workspace;

  const [workspacePath, setWorkspacePath] = useState("");
  const [prompt, setPrompt] = useState("");
  const [expertId, setExpertId] = useState("");
  const [modelId, setModelId] = useState("");
  const [isolation, setIsolation] = useState<"local" | "worktree">(defaultIsolation);
  const [attachments, setAttachments] = useState<AttachmentInfo[]>([]);
  const [uploading, setUploading] = useState(false);
  const [dispatching, setDispatching] = useState(false);

  const [followUpPrompt, setFollowUpPrompt] = useState("");
  const [followUpBusy, setFollowUpBusy] = useState(false);
  const [cancelling, setCancelling] = useState(false);

  const [approvalBusy, setApprovalBusy] = useState<Record<string, "approve" | "reject">>({});
  const [changesOpen, setChangesOpen] = useState(false);
  const [diff, setDiff] = useState<WorktreeDiffState>({ loading: false, data: null, error: null });
  const [worktreeBusy, setWorktreeBusy] = useState<"apply" | "discard" | null>(null);
  const [worktreeMessage, setWorktreeMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const sortedTasks = useMemo(() => [...tasks].sort((a, b) => b.updatedAt - a.updatedAt), [tasks]);
  const selected = useMemo(() => tasks.find((t) => t.id === selectedId) ?? null, [tasks, selectedId]);
  const detail = selected ? details[selected.id] : undefined;
  const pendingApprovalIds = useMemo(() => new Set(approvals.map((a) => a.approvalId)), [approvals]);

  useEffect(() => {
    setIsolation(defaultIsolation);
  }, [defaultIsolation]);

  useEffect(() => {
    if (!workspacePath && projects.length > 0) setWorkspacePath(projects[0].path);
  }, [projects, workspacePath]);

  useEffect(() => {
    if (!selectedId) return;
    void ensureDetail(selectedId);
  }, [selectedId, ensureDetail]);

  // 切换任务：清空变更面板的临时状态
  useEffect(() => {
    setDiff({ loading: false, data: null, error: null });
    setWorktreeMessage(null);
    setFollowUpPrompt("");
  }, [selectedId]);

  const loadDiff = useCallback(async () => {
    if (!selected) return;
    setDiff((prev) => ({ ...prev, loading: true, error: null }));
    try {
      const data = await fetchWorktreeDiff(selected.id);
      setDiff({ loading: false, data, error: null });
    } catch (err) {
      setDiff({ loading: false, data: null, error: rpcErrorMessage(err, "读取分支 Diff 失败") });
    }
  }, [selected, fetchWorktreeDiff]);

  useEffect(() => {
    if (!changesOpen || selected?.isolation !== "worktree") return;
    void loadDiff();
    // 分支有新提交时刷新
  }, [changesOpen, selected?.id, selected?.isolation, detail?.worktree?.changedFiles, loadDiff]);

  const attachFiles = useCallback(
    async (files: FileList) => {
      setUploading(true);
      setError(null);
      try {
        const uploaded: AttachmentInfo[] = [];
        for (const file of Array.from(files)) {
          const dataUrl = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result ?? ""));
            reader.onerror = () => reject(new Error(`读取 ${file.name} 失败`));
            reader.readAsDataURL(file);
          });
          uploaded.push(
            await uploadAttachment({ name: file.name, mimeType: file.type || "image/png", data: dataUrl.split(",")[1] ?? "" })
          );
        }
        setAttachments((prev) => [...prev, ...uploaded]);
      } catch (err) {
        setError(rpcErrorMessage(err, "附件上传失败"));
      } finally {
        setUploading(false);
      }
    },
    [uploadAttachment]
  );

  const dispatch = useCallback(async () => {
    const text = prompt.trim();
    if (!text || dispatching) return;
    if (!workspacePath.trim()) {
      setError("请先选择或填写云端项目目录");
      return;
    }
    setDispatching(true);
    setError(null);
    try {
      const taskId = await startTask({
        prompt: text,
        workspace: workspacePath.trim(),
        expertId: expertId || undefined,
        preferredModelId: modelId || undefined,
        isolation,
        attachmentIds: attachments.map((a) => a.id)
      });
      setPrompt("");
      setAttachments([]);
      onSelect(taskId);
    } catch (err) {
      setError(rpcErrorMessage(err, "任务派发失败，请检查云端引擎状态"));
    } finally {
      setDispatching(false);
    }
  }, [prompt, dispatching, workspacePath, startTask, expertId, modelId, isolation, attachments, onSelect]);

  const submitFollowUp = useCallback(async () => {
    const text = followUpPrompt.trim();
    if (!selected || !text || followUpBusy) return;
    setFollowUpBusy(true);
    setError(null);
    try {
      await followUp(selected.id, text, expertId || undefined, modelId || undefined);
      setFollowUpPrompt("");
    } catch (err) {
      setError(rpcErrorMessage(err, "续跑失败"));
    } finally {
      setFollowUpBusy(false);
    }
  }, [followUpPrompt, selected, followUpBusy, followUp, expertId, modelId]);

  const cancel = useCallback(async () => {
    if (!selected || cancelling) return;
    setCancelling(true);
    setError(null);
    try {
      await cancelTask(selected.id);
    } catch (err) {
      setError(rpcErrorMessage(err, "取消任务失败"));
    } finally {
      setCancelling(false);
    }
  }, [selected, cancelling, cancelTask]);

  const resolve = useCallback(
    async (approvalId: string, approved: boolean) => {
      if (approvalBusy[approvalId]) return;
      setApprovalBusy((prev) => ({ ...prev, [approvalId]: approved ? "approve" : "reject" }));
      setError(null);
      try {
        await resolveApproval(approvalId, approved);
      } catch (err) {
        setError(rpcErrorMessage(err, "审批提交失败，请重试"));
      } finally {
        setApprovalBusy((prev) => {
          const next = { ...prev };
          delete next[approvalId];
          return next;
        });
      }
    },
    [approvalBusy, resolveApproval]
  );

  const applyChanges = useCallback(async () => {
    if (!selected || worktreeBusy) return;
    setWorktreeBusy("apply");
    setWorktreeMessage(null);
    try {
      const res = await applyWorktree(selected.id);
      setWorktreeMessage(res.message || `已应用 ${res.changedFiles} 个文件的变更`);
      await loadDiff();
    } catch (err) {
      setError(rpcErrorMessage(err, "应用变更失败"));
    } finally {
      setWorktreeBusy(null);
    }
  }, [selected, worktreeBusy, applyWorktree, loadDiff]);

  const discardChanges = useCallback(async () => {
    if (!selected || worktreeBusy) return;
    if (!window.confirm("丢弃后隔离工作树与任务分支将被删除且不可恢复，确认继续？")) return;
    setWorktreeBusy("discard");
    setWorktreeMessage(null);
    try {
      await discardWorktree(selected.id);
      setWorktreeMessage("已丢弃隔离工作树与任务分支");
      setDiff({ loading: false, data: null, error: null });
    } catch (err) {
      setError(rpcErrorMessage(err, "丢弃失败"));
    } finally {
      setWorktreeBusy(null);
    }
  }, [selected, worktreeBusy, discardWorktree]);

  const newThreadComposer = (
    <TaskComposer
      value={prompt}
      onChange={setPrompt}
      onSubmit={() => void dispatch()}
      busy={dispatching}
      disabled={!connected}
      experts={experts}
      expertId={expertId}
      onExpertChange={setExpertId}
      models={models}
      modelId={modelId}
      onModelChange={setModelId}
      isolation={isolation}
      onIsolationChange={setIsolation}
      attachments={attachments}
      onAttachFiles={(files) => void attachFiles(files)}
      onRemoveAttachment={(id) => setAttachments((prev) => prev.filter((a) => a.id !== id))}
      uploading={uploading}
    />
  );

  return (
    <div className="flex flex-col md:h-full md:flex-row">
      {/* 任务列表 */}
      <aside className="flex w-full shrink-0 flex-col border-b border-border md:w-64 md:border-b-0 md:border-r">
        <div className="flex items-center gap-2 px-3 py-2.5">
          <span className="text-sm font-medium">任务线程</span>
          <span className="text-caption text-muted-foreground">{sortedTasks.length}</span>
          <div className="flex-1" />
          <Button size="sm" variant="secondary" onClick={() => onSelect(null)} className="h-7 gap-1 px-2 text-caption">
            <MessageSquarePlus className="h-3.5 w-3.5" />
            新建
          </Button>
        </div>

        {sortedTasks.length === 0 ? (
          <p className="px-3 py-6 text-caption leading-relaxed text-muted-foreground">
            {connected ? "还没有任务，在右侧描述第一个工程任务。" : "连接云端引擎后在此查看任务线程。"}
          </p>
        ) : (
          <div className="flex gap-2 overflow-x-auto p-2 md:min-h-0 md:flex-1 md:flex-col md:overflow-y-auto">
            {sortedTasks.map((t) => {
              const active = t.id === selectedId;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => onSelect(t.id)}
                  aria-current={active ? "true" : undefined}
                  className={`w-56 shrink-0 rounded-lg border px-2.5 py-2 text-left transition-colors md:w-full ${
                    active ? "border-border-strong bg-muted" : "border-transparent hover:bg-surface"
                  }`}
                >
                  <div className="flex items-start gap-2">
                    <span className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full ${statusDot(t.status)}`} />
                    <span className="line-clamp-2 flex-1 text-caption leading-5 text-foreground">{t.prompt}</span>
                  </div>
                  <div className="mt-1 flex items-center gap-1.5 pl-3.5 text-[11px] text-muted-foreground">
                    <span className="truncate">{baseName(t.workspacePath)}</span>
                    {t.isolation === "worktree" && t.branchName && <GitBranch className="h-3 w-3 shrink-0" />}
                    <span className="ml-auto shrink-0">{relativeTime(t.updatedAt)}</span>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </aside>

      {/* 线程 / 新建任务 */}
      <div className="flex min-w-0 flex-1 flex-col">
        {error && (
          <div className="border-b border-red-200 bg-red-50 px-4 py-2 text-caption text-red-700">{error}</div>
        )}

        {selected ? (
          <TaskThreadView
            task={selected}
            detail={detail}
            experts={experts}
            pendingApprovalIds={pendingApprovalIds}
            approvalBusy={approvalBusy}
            onResolve={(id, approved) => void resolve(id, approved)}
            onRefresh={() => void ensureDetail(selected.id, true)}
            onCancel={() => void cancel()}
            cancelling={cancelling}
            changesOpen={changesOpen}
            onToggleChanges={() => setChangesOpen((v) => !v)}
            onOpenChanges={() => setChangesOpen(true)}
            composer={
              <TaskComposer
                value={followUpPrompt}
                onChange={setFollowUpPrompt}
                onSubmit={() => void submitFollowUp()}
                busy={followUpBusy}
                disabled={!connected}
                placeholder="继续追问或追加要求（携带当前任务上下文续跑）…"
                submitLabel="续跑"
                experts={experts}
                expertId={expertId}
                onExpertChange={setExpertId}
                models={models}
                modelId={modelId}
                onModelChange={setModelId}
              />
            }
          />
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center px-4 py-10">
            <div className="w-full max-w-2xl space-y-4">
              <div className="space-y-1 text-center">
                <h1 className="text-title-sm font-semibold tracking-tight">开始构建</h1>
                <p className="text-caption text-muted-foreground">选择云端项目目录，派发第一个工程任务</p>
              </div>

              <div className="flex flex-wrap gap-2">
                {projects.length > 0 ? (
                  <select
                    value={workspacePath}
                    onChange={(e) => setWorkspacePath(e.target.value)}
                    aria-label="选择云端项目目录"
                    className="h-9 min-w-[200px] flex-1 rounded-lg border border-input bg-background px-3 text-caption text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                  >
                    {projects.map((p) => (
                      <option key={p.path} value={p.path}>
                        {p.name} — {p.path}
                      </option>
                    ))}
                  </select>
                ) : (
                  <Input
                    value={workspacePath}
                    onChange={(e) => setWorkspacePath(e.target.value)}
                    placeholder="云端项目绝对路径，例如 /srv/my-agent-platform"
                    aria-label="云端项目绝对路径"
                    className="min-w-[200px] flex-1"
                  />
                )}
              </div>

              {newThreadComposer}

              <div className="space-y-1">
                {SUGGESTIONS.map(({ icon: Icon, text }) => (
                  <button
                    key={text}
                    type="button"
                    onClick={() => setPrompt(text)}
                    className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-caption text-muted-foreground hover:bg-surface hover:text-foreground"
                  >
                    <Icon className="h-3.5 w-3.5 shrink-0" />
                    <span>{text}</span>
                  </button>
                ))}
              </div>

              {!connected && (
                <p className="flex items-center justify-center gap-1.5 text-caption text-amber-700">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  正在连接云端引擎…
                </p>
              )}
            </div>
          </div>
        )}
      </div>

      {selected && changesOpen && (
        <ChangesPanel
          task={selected}
          detail={detail}
          pendingApprovalIds={pendingApprovalIds}
          approvalBusy={approvalBusy}
          onResolve={(id, approved) => void resolve(id, approved)}
          onClose={() => setChangesOpen(false)}
          worktreeDiff={diff}
          onRefreshDiff={() => void loadDiff()}
          onApply={() => void applyChanges()}
          onDiscard={() => void discardChanges()}
          worktreeBusy={worktreeBusy}
          worktreeMessage={worktreeMessage}
        />
      )}
    </div>
  );
}
