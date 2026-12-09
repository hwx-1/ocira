import React, { Suspense, lazy, useCallback, useEffect, useMemo, useState } from "react";
import type { CloudSession, TaskModelChoice } from "@myagent/protocol-sdk";
import { useWorkspace } from "../hooks/useWorkspace";
import { useChat } from "../hooks/useChat";
import { useCollab } from "../hooks/useCollab";
import { Sidebar } from "./Sidebar";
import { TaskThread } from "./TaskThread";
import { NewThread } from "./NewThread";
import { ChatView } from "./ChatView";
import { GroupChatView } from "./GroupChatView";
// 编辑器（Monaco ~3MB）按需加载：只有第一次进「编辑器」才拉产物，不拖慢启动
const FilesView = lazy(() => import("./FilesView").then((m) => ({ default: m.FilesView })));
import { SettingsView } from "./SettingsView";
import { ChangesPanel, type WorktreeDiffState } from "./ChangesPanel";
import { Composer, type PendingAttachment } from "./Composer";
import { BotsPanel, ExpertsPanel, MemoryPanel, ModelsPanel, PluginsPanel } from "./LibraryPanels";
import { loadCloudSession, loadOverviewCache } from "../lib/cloud-client";
import { loadPrefs } from "../lib/prefs";
import { formatCount, isAbsolutePath, joinPath, type AccountOverview, type FileProposal } from "../lib/workspace-types";
import { daemonRpc } from "../lib/daemon-rpc";

const WORKSPACE_STORAGE_KEY = "myagent.desktop.workspace";
const ISOLATION_STORAGE_KEY = "myagent.desktop.isolation";
const WEB_WORKBENCH_URL = "https://app.hwxzi.top";

/** 左下角账户芯片：显示云账户算力点余额 */
function computeChip(): string {
  const session = loadCloudSession();
  if (!session) return "云账户";
  const cache = loadOverviewCache();
  return cache ? `${formatCount(cache.balance)} 点` : "云账户";
}

interface WorkspaceProps {
  session: CloudSession | null;
  busy: boolean;
  onLogout: () => void;
}

/** 登录后的 Codex 式工作台：左侧任务线程 + 中央对话流（支持同任务续跑）+ 右侧变更面板 */
export function Workspace({ session, busy, onLogout }: WorkspaceProps) {
  const ws = useWorkspace(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [prompt, setPrompt] = useState("");
  const [workspace, setWorkspace] = useState(() => localStorage.getItem(WORKSPACE_STORAGE_KEY) ?? "");
  const [isolation, setIsolation] = useState<"local" | "worktree">(
    () => (localStorage.getItem(ISOLATION_STORAGE_KEY) === "local" ? "local" : "worktree")
  );
  const [expertId, setExpertId] = useState("");
  const [modelDraft, setModelDraft] = useState<{ taskId: string | null; modelId: string } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [changesOpen, setChangesOpen] = useState(false);
  const [panel, setPanel] = useState<"experts" | "models" | "plugins" | "memory" | "bots" | null>(null);
  const [view, setView] = useState<"tasks" | "chat" | "groups" | "files" | "settings">("tasks");
  /** 首次进入编辑器后常驻挂载：切走再切回保留标签页与草稿 */
  const [editorMounted, setEditorMounted] = useState(false);
  const [account, setAccount] = useState<AccountOverview | null>(null);
  const [nickname, setNickname] = useState(() => loadPrefs().nickname);
  const [accountChip, setAccountChip] = useState(() => computeChip());
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [attaching, setAttaching] = useState(false);
  const chat = useChat(ws.connState === "open");
  const collab = useCollab(ws.connState === "open");
  const [approvalBusy, setApprovalBusy] = useState<Record<string, "approve" | "reject">>({});
  const [worktreeDiff, setWorktreeDiff] = useState<WorktreeDiffState>({ loading: false, data: null, error: null });
  const [worktreeBusy, setWorktreeBusy] = useState<"apply" | "discard" | null>(null);
  const [worktreeMessage, setWorktreeMessage] = useState<string | null>(null);
  const [reviewBusy, setReviewBusy] = useState(false);

  const selectedTask = ws.tasks.find((t) => t.id === selectedId) ?? null;
  const savedModel = selectedTask?.modelChoice;
  const modelId = modelDraft && modelDraft.taskId === selectedId
    ? modelDraft.modelId
    : savedModel?.mode === "manual" ? savedModel.modelId : "";
  const detail = selectedId ? ws.details[selectedId] : undefined;
  const taskRunning = selectedTask?.status === "running" || selectedTask?.status === "queued";

  /** 待审阅的引擎文件改动：fs.writeFile 审批 → 编辑器内联 diff（绝对路径按任务工作区还原） */
  const fileProposals = useMemo<FileProposal[]>(() => {
    return ws.approvals
      .filter((a) => a.actionType === "fs.writeFile" && Boolean(a.payload.filePath))
      .map((a) => {
        const relPath = String(a.payload.filePath);
        const task = ws.tasks.find((t) => t.id === a.taskId);
        const root = task?.workspacePath ?? workspace;
        return {
          approvalId: a.approvalId,
          taskId: a.taskId,
          root,
          relPath,
          filePath: isAbsolutePath(relPath) ? relPath : joinPath(root, relPath),
          summary: a.summary,
          unifiedDiff: a.payload.unifiedDiff ?? "",
          createdAt: a.createdAt
        };
      });
  }, [ws.approvals, ws.tasks, workspace]);

  const recentWorkspaces = useMemo(() => {
    const set = new Set<string>();
    if (workspace.trim()) set.add(workspace.trim());
    for (const t of ws.tasks) set.add(t.workspacePath);
    return [...set].slice(0, 8);
  }, [ws.tasks, workspace]);

  useEffect(() => {
    if (view === "files") setEditorMounted(true);
  }, [view]);

  useEffect(() => {
    if (selectedId) void ws.ensureDetail(selectedId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId]);

  const refreshAccount = useCallback(() => {
    daemonRpc
      .request<AccountOverview>("account.overview")
      .then(setAccount)
      .catch(() => setAccount(null));
  }, []);

  useEffect(() => {
    if (ws.connState === "open") refreshAccount();
  }, [ws.connState, refreshAccount]);

  // 设置页 / 云账户变化：昵称、账户芯片、默认隔离即时同步
  useEffect(() => {
    const onPrefs = () => {
      setNickname(loadPrefs().nickname);
      if (!selectedId) {
        setIsolation(localStorage.getItem(ISOLATION_STORAGE_KEY) === "local" ? "local" : "worktree");
      }
    };
    const onCloud = () => setAccountChip(computeChip());
    window.addEventListener("myagent:prefs-changed", onPrefs);
    window.addEventListener("myagent:cloud-changed", onCloud);
    return () => {
      window.removeEventListener("myagent:prefs-changed", onPrefs);
      window.removeEventListener("myagent:cloud-changed", onCloud);
    };
  }, [selectedId]);

  // 重连成功后强制按 seq 回放重建当前任务，补齐断线期间错过的事件
  useEffect(() => {
    if (ws.connState === "open" && selectedId) void ws.ensureDetail(selectedId, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ws.connState]);

  const refreshWorktreeDiff = useCallback(async () => {
    if (!selectedTask || selectedTask.isolation !== "worktree") return;
    setWorktreeDiff((prev) => ({ ...prev, loading: true, error: null }));
    try {
      const data = await ws.fetchWorktreeDiff(selectedTask.id);
      setWorktreeDiff({ loading: false, data, error: null });
    } catch (err) {
      setWorktreeDiff({ loading: false, data: null, error: err instanceof Error ? err.message : String(err) });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedTask?.id, selectedTask?.isolation]);

  // 打开面板 / 切换任务 / 工作树提交或应用后，自动拉取分支 Diff
  const wtChangedFiles = detail?.worktree?.changedFiles;
  const wtState = selectedTask?.worktreeState;
  useEffect(() => {
    setWorktreeDiff({ loading: false, data: null, error: null });
    setWorktreeMessage(null);
    if (changesOpen && selectedTask?.isolation === "worktree" && wtState !== "discarded") {
      void refreshWorktreeDiff();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [changesOpen, selectedId, wtChangedFiles, wtState]);

  const handleSelect = (taskId: string) => {
    setView("tasks");
    setSelectedId(taskId);
    setModelDraft(null);
    setSubmitError(null);
    setPrompt("");
    const task = ws.tasks.find((t) => t.id === taskId);
    if (task) setWorkspace(task.workspacePath);
  };

  /** 图片附件：读取为 dataURL → 上传 daemon 登记 → 派发时以 id 引用 */
  const handleAttach = useCallback(
    async (files: File[]) => {
      setAttaching(true);
      setSubmitError(null);
      try {
        for (const file of files.slice(0, 4)) {
          const dataURL = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result));
            reader.onerror = () => reject(new Error("图片读取失败"));
            reader.readAsDataURL(file);
          });
          const info = await ws.uploadAttachment({ name: file.name, mimeType: file.type, data: dataURL });
          setAttachments((prev) => [...prev, { id: info.id, name: info.name, dataURL }]);
        }
      } catch (err) {
        setSubmitError(err instanceof Error ? err.message : String(err));
      } finally {
        setAttaching(false);
      }
    },
    [ws]
  );

  const handleWorkspaceChange = (v: string) => {
    setWorkspace(v);
    localStorage.setItem(WORKSPACE_STORAGE_KEY, v);
  };

  const handleIsolationChange = (v: "local" | "worktree") => {
    setIsolation(v);
    localStorage.setItem(ISOLATION_STORAGE_KEY, v);
  };

  const handleSubmit = useCallback(async () => {
    const text = prompt.trim() || (attachments.length > 0 ? "请分析附件图片，理解需求后完成相应处理" : "");
    if (!text || submitting || taskRunning) return;
    setSubmitting(true);
    setSubmitError(null);
    const attachmentIds = attachments.map((a) => a.id);
    const modelChoice: TaskModelChoice | undefined = ws.taskModels === null
      ? undefined
      : modelId ? { mode: "manual", modelId } : { mode: "auto" };
    const selection = { expertId, modelChoice, preferredModelId: modelChoice ? undefined : modelId, attachmentIds };
    try {
      if (selectedTask) {
        // 同任务续跑：携带历史上下文在原工作目录 / 工作树上继续
        await ws.followUp(selectedTask.id, text, selection);
      } else {
        if (!workspace.trim()) return;
        localStorage.setItem(WORKSPACE_STORAGE_KEY, workspace.trim());
        const taskId = await ws.startTask({
          prompt: text,
          workspace: workspace.trim(),
          ...selection,
          isolation,
          attachmentIds
        });
        setSelectedId(taskId);
      }
      setPrompt("");
      setAttachments([]);
      setModelDraft(null);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }, [prompt, attachments, submitting, taskRunning, selectedTask, workspace, expertId, modelId, isolation, ws]);

  /** 编辑器「AI 改写」：把选中代码 + 指令派发成任务，模型走任务输入框同一份模型池 */
  const handleEditorEdit = useCallback(
    async ({ root, prompt: instruction, modelId: editorModelId }: { root: string; prompt: string; modelId: string }) => {
      const text = instruction.trim();
      if (!text) throw new Error("请先描述要改什么");
      if (!root.trim()) throw new Error("请先在编辑器左侧打开一个项目目录");
      const modelChoice: TaskModelChoice | undefined = ws.taskModels === null
        ? undefined
        : editorModelId ? { mode: "manual", modelId: editorModelId } : { mode: "auto" };
      const taskId = await ws.startTask({
        prompt: text,
        workspace: root.trim(),
        // 编辑器就在这些文件上操作：本地目录执行，写盘仍走 fs.writeFile 审批 → 回到编辑器 diff 审阅
        isolation: "local",
        modelChoice,
        preferredModelId: ws.taskModels === null && editorModelId ? editorModelId : undefined,
        attachmentIds: []
      });
      return { taskId };
    },
    [ws]
  );

  const handleStop = useCallback(async () => {
    if (!selectedTask) return;
    try {
      await ws.cancelTask(selectedTask.id);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : String(err));
    }
  }, [selectedTask, ws]);

  const handleResolve = useCallback(
    async (approvalId: string, approved: boolean, content?: string, feedback?: string) => {
      setApprovalBusy((prev) => ({ ...prev, [approvalId]: approved ? "approve" : "reject" }));
      try {
        await ws.resolveApproval(approvalId, approved, content, feedback);
      } catch (err) {
        setSubmitError(err instanceof Error ? err.message : String(err));
      } finally {
        setApprovalBusy((prev) => {
          const next = { ...prev };
          delete next[approvalId];
          return next;
        });
      }
    },
    [ws]
  );

  /** 变更面板的行级批注：汇总成指令回灌给 Agent（同任务续跑，模型与专家沿用上一轮） */
  const handleSendReview = useCallback(
    async (feedback: string) => {
      if (!selectedTask) return;
      setReviewBusy(true);
      setSubmitError(null);
      try {
        await ws.followUp(selectedTask.id, feedback, { attachmentIds: [] });
      } catch (err) {
        setSubmitError(err instanceof Error ? err.message : String(err));
      } finally {
        setReviewBusy(false);
      }
    },
    [selectedTask, ws]
  );

  const handleApplyWorktree = useCallback(async () => {
    if (!selectedTask || worktreeBusy) return;
    setWorktreeBusy("apply");
    setWorktreeMessage(null);
    try {
      const res = await ws.applyWorktree(selectedTask.id);
      setWorktreeMessage(res.message);
    } catch (err) {
      setWorktreeDiff((prev) => ({ ...prev, error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setWorktreeBusy(null);
    }
  }, [selectedTask, worktreeBusy, ws]);

  const handleDiscardWorktree = useCallback(async () => {
    if (!selectedTask || worktreeBusy) return;
    setWorktreeBusy("discard");
    setWorktreeMessage(null);
    try {
      await ws.discardWorktree(selectedTask.id);
      setWorktreeDiff({ loading: false, data: null, error: null });
    } catch (err) {
      setWorktreeDiff((prev) => ({ ...prev, error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setWorktreeBusy(null);
    }
  }, [selectedTask, worktreeBusy, ws]);

  const handleRefresh = useCallback(() => {
    void ws.reload();
    if (selectedId) void ws.ensureDetail(selectedId, true);
    if (changesOpen) void refreshWorktreeDiff();
  }, [ws, selectedId, changesOpen, refreshWorktreeDiff]);

  const composer = (
    <Composer
      value={prompt}
      onChange={setPrompt}
      onSubmit={() => void handleSubmit()}
      submitting={submitting}
      disabled={ws.connState !== "open"}
      placeholder={
        selectedTask
          ? taskRunning
            ? "任务执行中，可先起草下一轮指令…"
            : "追加上下文，继续同一任务（Enter 发送）…"
          : "描述要交给专家团队的工程任务…"
      }
      workspace={workspace}
      onWorkspaceChange={handleWorkspaceChange}
      recentWorkspaces={recentWorkspaces}
      experts={ws.experts}
      expertId={expertId}
      onExpertChange={setExpertId}
      models={ws.models}
      taskModels={ws.taskModels}
      modelId={modelId}
      modelName={selectedTask?.modelName}
      onModelChange={(id) => setModelDraft({ taskId: selectedId, modelId: id })}
      onManageModels={() => setPanel("models")}
      mode={selectedTask ? "followUp" : "new"}
      isolation={selectedTask ? selectedTask.isolation ?? "local" : isolation}
      onIsolationChange={handleIsolationChange}
      branchName={selectedTask?.branchName}
      running={Boolean(taskRunning)}
      onStop={() => void handleStop()}
      attachments={attachments}
      attaching={attaching}
      onAttach={(files) => void handleAttach(files)}
      onRemoveAttachment={(id) => setAttachments((prev) => prev.filter((a) => a.id !== id))}
    />
  );

  const errorBanner = (submitError || ws.error) && (
    <div
      style={{
        maxWidth: 760,
        margin: "0 auto 8px",
        padding: "7px 12px",
        borderRadius: 10,
        background: "var(--red-bg)",
        border: "1px solid #ffd7d5",
        color: "var(--red)",
        fontSize: 12
      }}
    >
      {submitError ?? ws.error}
    </div>
  );

  const composerBlock = (
    <>
      {errorBanner}
      {composer}
    </>
  );

  return (
    <div className="app-shell">
      <Sidebar
        tasks={ws.tasks}
        approvals={ws.approvals}
        projects={ws.projects}
        selectedId={view === "tasks" ? selectedId : null}
        onSelect={handleSelect}
        onNewThread={() => {
          setView("tasks");
          setSelectedId(null);
          setModelDraft(null);
          setSubmitError(null);
          setPrompt("");
        }}
        onOpenExperts={() => setPanel("experts")}
        onOpenModels={() => setPanel("models")}
        onOpenChat={() => setView("chat")}
        onOpenGroups={() => setView("groups")}
        onOpenFiles={() => setView("files")}
        onOpenBots={() => setPanel("bots")}
        onOpenPlugins={() => setPanel("plugins")}
        onOpenMemory={() => setPanel("memory")}
        onOpenSettings={() => setView("settings")}
        onAddProject={(p) => ws.addProject(p)}
        onRemoveProject={(p) => ws.removeProject(p)}
        chatActive={view === "chat"}
        groupsActive={view === "groups"}
        filesActive={view === "files"}
        filesBadge={fileProposals.length}
        settingsActive={view === "settings"}
        connState={ws.connState}
        accountName={session?.user.displayName ?? "云端账户"}
        nickname={nickname}
        accountChip={accountChip}
        busy={busy}
        onLogout={onLogout}
      />

      {view === "files" ? null : view === "settings" ? (
        <SettingsView overview={account} disabled={ws.connState !== "open"} onRefreshLocal={refreshAccount} onManageModels={() => setPanel("models")} />
      ) : view === "groups" ? (
        <GroupChatView
          collab={collab}
          projects={ws.projects}
          approvals={ws.approvals}
          approvalBusy={approvalBusy}
          onResolve={(id, approved) => void handleResolve(id, approved)}
          onOpenTask={handleSelect}
          disabled={ws.connState !== "open"}
        />
      ) : view === "chat" ? (
        <ChatView chat={chat} models={ws.models} disabled={ws.connState !== "open"} />
      ) : selectedTask ? (
        <TaskThread
          task={selectedTask}
          detail={detail}
          experts={ws.experts}
          pendingApprovals={ws.approvals.filter((a) => a.taskId === selectedTask.id)}
          approvalBusy={approvalBusy}
          onResolve={(id, approved) => void handleResolve(id, approved)}
          onRefresh={handleRefresh}
          onOpenWeb={() => window.open(WEB_WORKBENCH_URL, "_blank", "noreferrer")}
          changesOpen={changesOpen}
          onToggleChanges={() => setChangesOpen((v) => !v)}
          onOpenChanges={() => setChangesOpen(true)}
          composer={composerBlock}
        />
      ) : (
        <NewThread workspace={workspace} composer={composerBlock} onSuggestion={setPrompt} />
      )}

      {/* 编辑器常驻挂载（其余视图时隐藏）：切走再切回不丢标签页、撤销栈与未保存草稿 */}
      {editorMounted && (
        <Suspense fallback={<div className="editor-loading">正在加载编辑器…</div>}>
          <FilesView
            hidden={view !== "files"}
            projects={ws.projects}
            disabled={ws.connState !== "open"}
            proposals={fileProposals}
            resolving={approvalBusy}
            onResolveProposal={(id, approved, content, feedback) => void handleResolve(id, approved, content, feedback)}
            defaultRoot={workspace}
            models={ws.models}
            taskModels={ws.taskModels}
            onDispatchEdit={handleEditorEdit}
            onManageModels={() => setPanel("models")}
            onOpenTask={(taskId) => {
              setView("tasks");
              setSelectedId(taskId);
            }}
          />
        </Suspense>
      )}

      {view === "tasks" && changesOpen && selectedTask && (
        <ChangesPanel
          task={selectedTask}
          detail={detail}
          pendingApprovals={ws.approvals.filter((a) => a.taskId === selectedTask.id)}
          approvalBusy={approvalBusy}
          onResolve={(id, approved) => void handleResolve(id, approved)}
          onClose={() => setChangesOpen(false)}
          worktreeDiff={worktreeDiff}
          onRefreshDiff={() => void refreshWorktreeDiff()}
          onApply={() => void handleApplyWorktree()}
          onDiscard={() => void handleDiscardWorktree()}
          worktreeBusy={worktreeBusy}
          worktreeMessage={worktreeMessage}
          onSendReview={(feedback) => void handleSendReview(feedback)}
          reviewBusy={reviewBusy}
        />
      )}

      {panel === "experts" && (
        <ExpertsPanel experts={ws.experts} onClose={() => setPanel(null)} onRefresh={ws.refreshExperts} />
      )}
      {panel === "models" && (
        <ModelsPanel
          models={ws.models} taskModels={ws.taskModels} onAddPersonal={ws.addPersonalModel}
          onToggle={ws.toggleModel} onClose={() => setPanel(null)} onRefresh={ws.refreshModels}
        />
      )}
      {panel === "plugins" && (
        <PluginsPanel
          plugins={ws.plugins}
          onClose={() => setPanel(null)}
          onRefresh={ws.refreshPlugins}
          onInstall={(source) => ws.installPlugin(source)}
          onUninstall={(id) => ws.uninstallPlugin(id)}
        />
      )}
      {panel === "memory" && (
        <MemoryPanel
          memories={ws.memories}
          projects={ws.projects}
          bots={collab.bots}
          onClose={() => setPanel(null)}
          onRefresh={ws.refreshMemories}
          onAdd={(content, scope, projectPath, botId) => ws.addMemory(content, scope, projectPath, botId)}
          onUpdate={(id, content) => ws.updateMemory(id, content)}
          onDelete={(id) => ws.deleteMemory(id)}
        />
      )}
      {panel === "bots" && (
        <BotsPanel
          bots={collab.bots}
          experts={ws.experts}
          models={ws.models}
          onClose={() => setPanel(null)}
          onRefresh={collab.refreshBots}
          onCreate={(params) => collab.createBot(params)}
          onUpdate={(id, patch) => collab.updateBot(id, patch)}
          onDelete={(id) => collab.deleteBot(id)}
        />
      )}
    </div>
  );
}
