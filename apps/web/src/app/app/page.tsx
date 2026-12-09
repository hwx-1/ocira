"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Loader2, PanelLeftOpen, ShieldAlert } from "lucide-react";
import { useDaemonChat } from "@/lib/use-daemon-chat";
import type { CloudDevice, CreateEndpointInput, DagExecutionPlan, ExpertConfig, ModelPoolSnapshot } from "@myagent/protocol-sdk";
import { CloudRelayClient, type AgentRpcClient, type DaemonAuthState } from "@/lib/cloud-client";
import { cloudApi } from "@/lib/cloud-api";
import { CLOUD_SESSION_EVENT, loadCloudSession, saveCloudSession } from "@/lib/cloud-session";
import { TAB_HASH, tabFromHash, rpcErrorMessage, type WorkspaceTab } from "@/lib/workspace-tabs";
import { applyPrefs, DEFAULT_PREFS, loadPrefs, savePrefs, type WebPrefs } from "@/lib/prefs";
import { useWorkspace } from "@/lib/use-workspace";
import { useCollab } from "@/lib/use-collab";
import type { VisualDagNode } from "@/components/DagVisualizer";
import { AccountPanel } from "@/components/AccountPanel";
import { AuthDialog } from "@/components/AuthDialog";
import { AppSidebar, TAB_LABELS } from "@/components/AppSidebar";
import { Button } from "@/components/ui/button";
import { BillingPanel } from "@/components/BillingPanel";
import { ChatWorkspace } from "@/components/ChatWorkspace";
import { DaemonConsole, type ActiveTaskItem, type PendingApprovalItem } from "@/components/DaemonConsole";
import { ExpertCreatorModal } from "@/components/ExpertCreatorModal";
import { FilesPanel } from "@/components/FilesPanel";
import { GroupChatPanel } from "@/components/GroupChatPanel";
import { JobConsole } from "@/components/JobConsole";
import { ModelPoolManager } from "@/components/ModelPoolManager";
import { SettingsPanel } from "@/components/SettingsPanel";
import { TaskThreadsPanel } from "@/components/TaskThreadsPanel";

export default function WorkspacePage() {
  const [sessionReady, setSessionReady] = useState(false);
  // 未登录 = 访客浏览：界面可见，触发实际动作时才要求登录
  const [signedIn, setSignedIn] = useState(false);
  const [authDialogOpen, setAuthDialogOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<WorkspaceTab>("threads");
  const [selectedModel, setSelectedModel] = useState("auto");
  const [lockModel, setLockModel] = useState(false);
  const [expertModalOpen, setExpertModalOpen] = useState(false);
  // 侧栏：桌面可收起，移动端为抽屉
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [prefs, setPrefs] = useState<WebPrefs>(DEFAULT_PREFS);

  const clientRef = useRef<AgentRpcClient | null>(null);
  const [client, setClient] = useState<AgentRpcClient | null>(null);
  const [daemonConnected, setDaemonConnected] = useState(false);
  const [authState, setAuthState] = useState<DaemonAuthState>({ required: true, initialized: true });
  const [clientEpoch, setClientEpoch] = useState(0);
  const [devices, setDevices] = useState<CloudDevice[]>([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null);
  // 切换设备后任务 / 群聊面板整体重挂载，避免展示上一台设备的缓存
  const [deviceEpoch, setDeviceEpoch] = useState(0);
  // 选中的任务线程：页面级持有，切换标签页不丢失
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  // 业务可用性 = 传输已连接 且 已登录云端账号
  const daemonReady = daemonConnected && !authState.required;

  // 对话推理统一走 Daemon 模型池（核壳分离基线）；挂在页面级，切换标签页记录不丢失
  const chat = useDaemonChat(clientRef, daemonReady, {
    preferredModelId: selectedModel === "auto" ? undefined : selectedModel,
    strict: lockModel
  });

  const workspace = useWorkspace(client, daemonReady);
  const collab = useCollab(client, daemonReady);

  const [experts, setExperts] = useState<ExpertConfig[]>([]);
  const [modelSnapshot, setModelSnapshot] = useState<ModelPoolSnapshot | null>(null);
  const [selectedExpert, setSelectedExpert] = useState("");
  const [workspacePath, setWorkspacePath] = useState("/srv/my-agent-platform");
  const [taskPrompt, setTaskPrompt] = useState("");
  const [dispatching, setDispatching] = useState(false);
  const [taskError, setTaskError] = useState<string | null>(null);
  const [logs, setLogs] = useState<string[]>([]);
  const [approvals, setApprovals] = useState<PendingApprovalItem[]>([]);
  const [approvalPending, setApprovalPending] = useState<Record<string, "approve" | "reject">>({});
  const [approvalError, setApprovalError] = useState<string | null>(null);
  const [dagPlan, setDagPlan] = useState<DagExecutionPlan | null>(null);
  const [dagNodes, setDagNodes] = useState<Record<string, VisualDagNode>>({});
  // job.started / job.finished 事件驱动后台任务面板刷新
  const [jobRefreshTick, setJobRefreshTick] = useState(0);
  // 运行/排队中的任务（task.queued / task.started / task.finished 事件维护）
  const [activeTasks, setActiveTasks] = useState<ActiveTaskItem[]>([]);

  const pendingApprovalIds = useMemo(
    () => new Set(workspace.approvals.map((a) => a.approvalId)),
    [workspace.approvals]
  );

  // ---------- 登录门禁 + OAuth 回跳 otc 兑换 ----------
  // 未登录不跳转：工作台以访客身份可浏览，只有真正开始对话 / 派发任务时才弹登录
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const otc = params.get("otc");
    if (!otc) {
      setSignedIn(Boolean(loadCloudSession()));
      setSessionReady(true);
      return;
    }
    // otc 一次性兑换，兑换后立即从 URL 抹掉，避免被历史记录/分享泄露
    params.delete("otc");
    const query = params.toString();
    window.history.replaceState(null, "", window.location.pathname + (query ? `?${query}` : "") + window.location.hash);
    cloudApi
      .exchangeOAuth(otc, "Web 工作台")
      .then((session) => {
        saveCloudSession(session);
        setSignedIn(true);
        setSessionReady(true);
      })
      .catch(() => {
        setSessionReady(true);
        setAuthDialogOpen(true);
      });
  }, []);

  // 会话建立 / 失效 → 重建客户端；失效时回到访客态而不是跳走
  useEffect(() => {
    const onSessionChange = () => {
      setSignedIn(Boolean(loadCloudSession()));
      setClientEpoch((e) => e + 1);
    };
    window.addEventListener(CLOUD_SESSION_EVENT, onSessionChange);
    return () => window.removeEventListener(CLOUD_SESSION_EVENT, onSessionChange);
  }, []);

  // ---------- 标签页与 URL hash 同步（刷新保持 / 前进后退） ----------
  useEffect(() => {
    const applyHash = () => setActiveTab(tabFromHash(window.location.hash));
    applyHash();
    window.addEventListener("hashchange", applyHash);
    return () => window.removeEventListener("hashchange", applyHash);
  }, []);

  // ---------- 个人偏好（字号 / 昵称 / 默认隔离） ----------
  useEffect(() => {
    const loaded = loadPrefs();
    setPrefs(loaded);
    applyPrefs(loaded);
  }, []);

  const switchTab = useCallback((tab: WorkspaceTab) => {
    const hash = TAB_HASH[tab];
    if ((window.location.hash || "") !== hash) {
      window.history.pushState(null, "", hash || window.location.pathname + window.location.search);
    }
    setActiveTab(tab);
  }, []);

  const handleSavePrefs = useCallback((next: WebPrefs) => {
    savePrefs(next);
    setPrefs(next);
  }, []);

  // ---------- 日志追加（带上限，避免长任务把内存撑爆） ----------
  const appendLog = useCallback((chunk: string) => {
    setLogs((prev) => {
      const next = [...prev, chunk];
      return next.length > 4000 ? next.slice(-3000) : next;
    });
  }, []);

  const refreshDaemonState = useCallback((c: AgentRpcClient) => {
    c.listExperts().then((list) => setExperts(list || [])).catch(() => {});
    c.getModelPoolSnapshot().then((snap) => setModelSnapshot(snap)).catch(() => {});
    // 共享队列种子：事件回放窗口外的积压任务也能出现在队列卡片（queued 未认领视为可认领积压）
    c.listTasks(50).then((rows) => {
      const live = (rows || []).filter((r) => r.status === "queued" || r.status === "running");
      if (live.length === 0) return;
      setActiveTasks((prev) => {
        const known = new Set(prev.map((t) => t.taskId));
        const seeded: ActiveTaskItem[] = live
          .filter((r) => !known.has(r.id))
          .map((r) => ({
            taskId: r.id,
            status: r.status === "running" ? "running" : r.claimedBy ? "queued" : "enqueued",
            prompt: r.prompt,
            priority: r.priority,
            claimedBy: r.claimedBy,
            claimMode: r.claimMode,
            parentTaskId: r.parentTaskId
          }));
        return seeded.length > 0 ? [...prev, ...seeded] : prev;
      });
    }).catch(() => {});
  }, []);

  useEffect(() => {
    if (!sessionReady) return;
    const c: AgentRpcClient = new CloudRelayClient();
    clientRef.current = c;
    setClient(c);

    const unsubConn = c.onConnectionChange((ok) => {
      setDaemonConnected(ok);
    });

    const unsubDevices = c.onDevicesChange((list) => {
      setDevices(list);
      setSelectedDeviceId(c.getDeviceId());
    });

    // 鉴权引导完成后（开放接入 / Token 续验 / 密码登录）再拉取业务快照
    const unsubAuth = c.onAuthChange((state) => {
      setAuthState(state);
      if (!state.required) {
        refreshDaemonState(c);
      }
    });

    const unsubEvent = c.onEvent((ev) => {
      if (ev.type === "dag.plan_created") {
        setDagPlan(ev.plan);
        const initialMap: Record<string, VisualDagNode> = {};
        for (const n of ev.plan.nodes) {
          initialMap[n.id] = {
            id: n.id,
            title: n.title,
            expertId: n.expertId,
            dependsOn: n.dependsOn || [],
            isVerificationStep: n.isVerificationStep,
            status: "pending"
          };
        }
        setDagNodes(initialMap);
      } else if (ev.type === "dag.node_update") {
        if (!["planner", "summary", "orchestrator-error"].includes(ev.nodeId)) {
          setDagNodes((prev) => {
            const existing = prev[ev.nodeId];
            return {
              ...prev,
              [ev.nodeId]: {
                id: ev.nodeId,
                title: ev.title || existing?.title || ev.nodeId,
                expertId: ev.expertId,
                dependsOn: existing?.dependsOn || [],
                isVerificationStep: existing?.isVerificationStep || ev.nodeId.startsWith("reverify_"),
                status: ev.status,
                lastChunk: ev.outputChunk ? ev.outputChunk : existing?.lastChunk
              }
            };
          });
        }
        if (ev.outputChunk) {
          appendLog(ev.outputChunk);
        }
        if (ev.status === "completed" || ev.status === "failed") {
          c.getModelPoolSnapshot().then((snap) => setModelSnapshot(snap)).catch(() => {});
        }
      } else if (ev.type === "pty.stdout") {
        appendLog(ev.chunk);
      } else if (ev.type === "job.started" || ev.type === "job.finished") {
        setJobRefreshTick((t) => t + 1);
      } else if (ev.type === "task.enqueued") {
        setActiveTasks((prev) => {
          const rest = prev.filter((t) => t.taskId !== ev.taskId);
          return [...rest, { taskId: ev.taskId, status: "enqueued", prompt: ev.prompt, priority: ev.priority, claimMode: ev.claimMode, claimedBy: null, parentTaskId: ev.parentTaskId ?? null }];
        });
      } else if (ev.type === "task.claimed") {
        setActiveTasks((prev) => prev.map((t) => t.taskId === ev.taskId ? { ...t, status: "queued", claimedBy: ev.workerId } : t));
      } else if (ev.type === "task.released") {
        setActiveTasks((prev) => prev.map((t) => t.taskId === ev.taskId ? { ...t, status: "enqueued", claimedBy: null } : t));
      } else if (ev.type === "task.queued") {
        setActiveTasks((prev) => {
          const existing = prev.find((t) => t.taskId === ev.taskId);
          if (existing) return prev.map((t) => t.taskId === ev.taskId ? { ...t, status: "queued" } : t);
          return [...prev, { taskId: ev.taskId, status: "queued" }];
        });
      } else if (ev.type === "task.started") {
        setActiveTasks((prev) => {
          const existing = prev.find((t) => t.taskId === ev.taskId);
          const rest = prev.filter((t) => t.taskId !== ev.taskId);
          return [...rest, { ...existing, taskId: ev.taskId, status: "running" }];
        });
      } else if (ev.type === "task.finished") {
        setActiveTasks((prev) => prev.filter((t) => t.taskId !== ev.taskId));
      } else if (ev.type === "models.updated") {
        c.getModelPoolSnapshot().then((snap) => setModelSnapshot(snap)).catch(() => {});
      } else if (ev.type === "approval.required") {
        // 重连补拉可能重复推送同一审批，按 approvalId 去重
        setApprovals((prev) =>
          prev.some((a) => a.approvalId === ev.approvalId) ? prev : [...prev, ev]
        );
      } else if (ev.type === "approval.resolved") {
        setApprovals((prev) => prev.filter((a) => a.approvalId !== ev.approvalId));
      }
    });

    c.connect();
    return () => {
      unsubConn();
      unsubDevices();
      unsubAuth();
      unsubEvent();
      c.dispose();
      clientRef.current = null;
      setClient(null);
      setDevices([]);
      setSelectedDeviceId(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appendLog, refreshDaemonState, clientEpoch, sessionReady]);

  // 进入模型池视图时刷新一次快照
  useEffect(() => {
    if (activeTab === "model-pool" && daemonReady && clientRef.current) {
      clientRef.current.getModelPoolSnapshot().then(setModelSnapshot).catch(() => {});
    }
  }, [activeTab, daemonReady]);

  // 设备掉线后重新上线（如守护进程重启）：重拉快照，避免残留上一进程的挂起审批
  const selectedDeviceOnline = useMemo(
    () => devices.find((d) => d.id === selectedDeviceId)?.online ?? false,
    [devices, selectedDeviceId]
  );
  const deviceOnlineRef = useRef(true);
  useEffect(() => {
    if (selectedDeviceOnline && !deviceOnlineRef.current) {
      void workspace.reload();
    }
    deviceOnlineRef.current = selectedDeviceOnline;
  }, [selectedDeviceOnline, workspace]);

  const handleReconnect = () => {
    clientRef.current?.connect();
  };

  const handleSelectDevice = useCallback(
    (deviceId: string) => {
      const c = clientRef.current;
      if (!c || deviceId === selectedDeviceId) return;
      c.selectDevice(deviceId);
      setSelectedDeviceId(deviceId);
      setSelectedTaskId(null);
      setDeviceEpoch((e) => e + 1);
      // 上一台设备的缓存全部清空：离线设备加载会失败，残留数据会被误读成当前设备的
      workspace.reset();
      collab.reset();
      chat.clear();
      setActiveTasks([]);
      setApprovals([]);
      setApprovalPending({});
      setApprovalError(null);
      setDagPlan(null);
      setDagNodes({});
      setLogs([]);
      setTaskError(null);
      setExperts([]);
      setModelSnapshot(null);
      refreshDaemonState(c);
      void workspace.reload();
      void collab.refreshBots().catch(() => undefined);
      void collab.refreshGroups().catch(() => undefined);
    },
    [selectedDeviceId, workspace, collab, chat.clear, refreshDaemonState]
  );

  const handleSaveExpert = async (newExpert: ExpertConfig) => {
    if (!clientRef.current) throw new Error("云端引擎未连接，无法保存专家配置");
    await clientRef.current.saveExpert(newExpert);
    const updated = await clientRef.current.listExperts();
    setExperts(updated || []);
  };

  const handleDispatchTask = async () => {
    const prompt = taskPrompt.trim();
    if (!prompt || !clientRef.current || dispatching) return;
    setDispatching(true);
    setTaskError(null);
    setDagPlan(null);
    setDagNodes({});
    setLogs([`▶ 下发任务至云端工作区 [${workspacePath}]: ${prompt}\n`]);
    try {
      await clientRef.current.startTask({
        prompt,
        workspace: workspacePath,
        expertId: selectedExpert || undefined
      });
      setTaskPrompt("");
    } catch (err) {
      setTaskError(rpcErrorMessage(err, "任务下发失败，请检查云端引擎状态"));
    } finally {
      setDispatching(false);
    }
  };

  const handleForwardChatToDesktop = (aiContent: string) => {
    setTaskPrompt(`请基于以下设计方案在当前工作区落地实现并验证：\n${aiContent.slice(0, 1500)}`);
    switchTab("remote-daemon");
  };

  const handleApproval = async (approvalId: string, approved: boolean) => {
    if (approvalPending[approvalId]) return;
    setApprovalPending((prev) => ({ ...prev, [approvalId]: approved ? "approve" : "reject" }));
    setApprovalError(null);
    try {
      await clientRef.current?.resolveApproval(approvalId, approved);
      setApprovals((prev) => prev.filter((a) => a.approvalId !== approvalId));
    } catch (err) {
      setApprovalError(rpcErrorMessage(err, "审批提交失败，请重试"));
    } finally {
      setApprovalPending((prev) => {
        const next = { ...prev };
        delete next[approvalId];
        return next;
      });
    }
  };

  if (!sessionReady) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background text-muted-foreground">
        <Loader2 className="h-5 w-5 animate-spin" aria-label="正在校验登录状态" />
      </div>
    );
  }

  return (
    <div className="flex h-dvh overflow-hidden bg-background text-foreground">
      <AppSidebar
        activeTab={activeTab}
        daemonConnected={daemonConnected}
        approvalCount={workspace.approvals.length}
        devices={devices}
        selectedDeviceId={selectedDeviceId}
        onSelectDevice={handleSelectDevice}
        onSelect={switchTab}
        signedIn={signedIn}
        onLogin={() => setAuthDialogOpen(true)}
        mobileOpen={mobileNavOpen}
        onCloseMobile={() => setMobileNavOpen(false)}
        collapsed={sidebarCollapsed}
        onCollapse={() => {
          setSidebarCollapsed(true);
          setMobileNavOpen(false);
        }}
      />

      <div className="flex min-w-0 flex-1 flex-col">
        {/* 窄屏顶栏：抽屉入口 + 当前页标题 */}
        <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border px-3 lg:hidden">
          <button
            type="button"
            onClick={() => setMobileNavOpen(true)}
            aria-label="打开导航"
            className="rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-surface hover:text-foreground"
          >
            <PanelLeftOpen className="h-4 w-4" />
          </button>
          <span className="truncate text-sm font-medium">{TAB_LABELS[activeTab]}</span>
          {workspace.approvals.length > 0 && (
            <button
              type="button"
              onClick={() => switchTab("remote-daemon")}
              className="ml-auto flex shrink-0 items-center gap-1.5 rounded-full bg-destructive px-2.5 py-1 text-caption font-medium text-destructive-foreground"
            >
              <ShieldAlert className="h-3.5 w-3.5" />
              {workspace.approvals.length} 项待审批
            </button>
          )}
        </header>

        <div className="relative flex min-h-0 flex-1 flex-col">
          {sidebarCollapsed && (
            <button
              type="button"
              onClick={() => setSidebarCollapsed(false)}
              aria-label="展开侧边栏"
              title="展开侧边栏"
              className="absolute left-3 top-3 z-20 hidden rounded-md p-1.5 text-muted-foreground transition-colors hover:bg-surface hover:text-foreground lg:block"
            >
              <PanelLeftOpen className="h-4 w-4" />
            </button>
          )}

          <main className="min-h-0 flex-1 overflow-y-auto">
            {!signedIn && (
              <div className="flex flex-wrap items-center gap-3 border-b border-border bg-surface px-4 py-2.5">
                <span className="text-caption text-muted-foreground">
                  正在以访客身份浏览：登录后即可开始对话、派发任务与远程审批。
                </span>
                <Button size="sm" onClick={() => setAuthDialogOpen(true)} className="h-7 rounded-full text-caption">
                  登录 / 注册
                </Button>
              </div>
            )}

            {activeTab === "threads" && (
          <TaskThreadsPanel
            key={`threads-${deviceEpoch}`}
            workspace={workspace}
            experts={experts}
            models={modelSnapshot?.logicalModels ?? []}
            connected={daemonReady}
            defaultIsolation={prefs.defaultIsolation}
            selectedId={selectedTaskId}
            onSelect={setSelectedTaskId}
          />
        )}

        {activeTab === "chat" && (
          <ChatWorkspace
            chat={chat}
            selectedModel={selectedModel}
            onModelChange={setSelectedModel}
            lockModel={lockModel}
            onLockChange={setLockModel}
            logicalModels={modelSnapshot?.logicalModels ?? []}
            endpoints={modelSnapshot?.endpoints ?? []}
            daemonConnected={daemonReady}
            onForwardToDesktop={handleForwardChatToDesktop}
            onManageModels={() => switchTab("model-pool")}
            requireAuth={!signedIn}
            onRequireAuth={() => setAuthDialogOpen(true)}
          />
        )}

        {activeTab === "group" && (
          <GroupChatPanel
            key={`group-${deviceEpoch}`}
            collab={collab}
            experts={experts}
            projects={workspace.projects}
            connected={daemonReady}
            pendingApprovalIds={pendingApprovalIds}
            onResolveApproval={(approvalId, approved) => void workspace.resolveApproval(approvalId, approved)}
          />
        )}

        {activeTab === "files" && (
          <FilesPanel key={`files-${deviceEpoch}`} client={client} projects={workspace.projects} connected={daemonReady} />
        )}

        {activeTab === "billing" && <BillingPanel onGoAccount={() => switchTab("account")} />}

        {activeTab === "account" && <AccountPanel />}

        {activeTab === "settings" && (
          <SettingsPanel
            client={client}
            connected={daemonReady}
            devices={devices}
            selectedDeviceId={selectedDeviceId}
            onSelectDevice={handleSelectDevice}
            prefs={prefs}
            onSavePrefs={handleSavePrefs}
          />
        )}

        {activeTab === "remote-daemon" && (
          <DaemonConsole
            daemonConnected={daemonConnected}
            onReconnect={handleReconnect}
            authRequired={authState.required}
            onLogout={async () => {
              if (!clientRef.current) throw new Error("云端引擎未连接");
              await clientRef.current.logout();
            }}
            experts={experts}
            onNewExpert={() => setExpertModalOpen(true)}
            workspacePath={workspacePath}
            onWorkspacePathChange={setWorkspacePath}
            selectedExpert={selectedExpert}
            onSelectedExpertChange={setSelectedExpert}
            taskPrompt={taskPrompt}
            onTaskPromptChange={setTaskPrompt}
            dispatching={dispatching}
            taskError={taskError}
            onDispatch={handleDispatchTask}
            approvals={approvals}
            approvalPending={approvalPending}
            approvalError={approvalError}
            onApproval={handleApproval}
            dagPlan={dagPlan}
            dagNodes={dagNodes}
            logs={logs}
            onClearLogs={() => setLogs([])}
            activeTasks={activeTasks}
            onCancelTask={(taskId) => {
              clientRef.current?.cancelTask(taskId).catch((err) => setTaskError(rpcErrorMessage(err, "取消任务失败")));
            }}
            onClaimTask={(taskId) => {
              clientRef.current?.claimTask({ taskId, workerId: "web" })
                .then((res) => {
                  if (!res.claimed) setTaskError(res.message || "认领失败");
                })
                .catch((err) => setTaskError(rpcErrorMessage(err, "认领任务失败")));
            }}
          />
        )}

        {activeTab === "jobs" && (
          <JobConsole
            connected={daemonReady}
            refreshTick={jobRefreshTick}
            onListJobs={async () => {
              if (!clientRef.current) throw new Error("云端引擎未连接");
              return clientRef.current.listJobs();
            }}
            onJobOutput={async (jobId, offset) => {
              if (!clientRef.current) throw new Error("云端引擎未连接");
              return clientRef.current.jobOutput(jobId, offset);
            }}
            onKillJob={async (jobId) => {
              if (!clientRef.current) throw new Error("云端引擎未连接");
              return clientRef.current.killJob(jobId);
            }}
          />
        )}

        {activeTab === "model-pool" && (
          <div className="pt-4">
            <ModelPoolManager
              snapshot={modelSnapshot}
              connected={daemonReady}
              onAddEndpoint={async (inp: CreateEndpointInput) => {
                if (!clientRef.current) throw new Error("云端引擎未连接");
                const snap = await clientRef.current.addModelEndpoint(inp);
                setModelSnapshot(snap);
              }}
              onToggleEndpoint={async (id, enabled) => {
                if (!clientRef.current) throw new Error("云端引擎未连接");
                const snap = await clientRef.current.toggleModelEndpoint(id, enabled);
                setModelSnapshot(snap);
              }}
              onDeleteEndpoint={async (id) => {
                if (!clientRef.current) throw new Error("云端引擎未连接");
                const snap = await clientRef.current.deleteModelEndpoint(id);
                setModelSnapshot(snap);
              }}
              onProbeEndpoint={async (id) => {
                if (!clientRef.current) return { ok: false, latencyMs: 0, message: "未连接" };
                const res = await clientRef.current.probeModelEndpoint(id);
                const snap = await clientRef.current.getModelPoolSnapshot();
                setModelSnapshot(snap);
                return res;
              }}
              onCreateLogicalModel={async (input) => {
                if (!clientRef.current) throw new Error("云端引擎未连接");
                const snap = await clientRef.current.createLogicalModel(input);
                setModelSnapshot(snap);
              }}
              onDeleteLogicalModel={async (id) => {
                if (!clientRef.current) throw new Error("云端引擎未连接");
                const snap = await clientRef.current.deleteLogicalModel(id);
                setModelSnapshot(snap);
              }}
              onFetchRemoteModels={async (input) => {
                if (!clientRef.current) return { ok: false, models: [], message: "云端引擎未连接" };
                return clientRef.current.fetchRemoteModels(input);
              }}
              onScanLocalAgents={async () => {
                if (!clientRef.current) throw new Error("云端引擎未连接");
                return clientRef.current.scanLocalAgents();
              }}
              onImportLocalAgent={async (input) => {
                if (!clientRef.current) throw new Error("云端引擎未连接");
                const snap = await clientRef.current.importLocalAgent(input);
                setModelSnapshot(snap);
              }}
            />
          </div>
        )}
          </main>
        </div>
      </div>

      <AuthDialog open={authDialogOpen} onClose={() => setAuthDialogOpen(false)} />

      <ExpertCreatorModal
        open={expertModalOpen}
        onClose={() => setExpertModalOpen(false)}
        onSave={handleSaveExpert}
      />
    </div>
  );
}
