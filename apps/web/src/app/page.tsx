"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useDaemonChat } from "@/lib/use-daemon-chat";
import type { CreateEndpointInput, DagExecutionPlan, ExpertConfig, ModelPoolSnapshot } from "@myagent/protocol-sdk";
import { webConfig } from "@/lib/app-config";
import { DaemonRpcClient, type AgentRpcClient, type DaemonAuthState } from "@/lib/daemon-client";
import { CloudRelayClient } from "@/lib/cloud-client";
import { CLOUD_SESSION_EVENT, loadConnMode, saveConnMode, type ConnMode } from "@/lib/cloud-session";
import { TAB_HASH, tabFromHash, rpcErrorMessage, type WorkspaceTab } from "@/lib/workspace-tabs";
import type { VisualDagNode } from "@/components/DagVisualizer";
import { AccountPanel } from "@/components/AccountPanel";
import { BillingPanel } from "@/components/BillingPanel";
import { AppHeader } from "@/components/AppHeader";
import { ChatWorkspace } from "@/components/ChatWorkspace";
import { DaemonConsole, type ActiveTaskItem, type PendingApprovalItem } from "@/components/DaemonConsole";
import { ExpertCreatorModal } from "@/components/ExpertCreatorModal";
import { JobConsole } from "@/components/JobConsole";
import { LandingShowcase } from "@/components/LandingShowcase";
import { ModelPoolManager } from "@/components/ModelPoolManager";

export default function HomePage() {
  const [activeTab, setActiveTab] = useState<WorkspaceTab>("landing");
  const [selectedModel, setSelectedModel] = useState("auto");
  const [lockModel, setLockModel] = useState(false);
  const [expertModalOpen, setExpertModalOpen] = useState(false);

  const clientRef = useRef<AgentRpcClient | null>(null);
  const [wsUrl, setWsUrl] = useState(webConfig.defaultDaemonWsUrl);
  const [daemonConnected, setDaemonConnected] = useState(false);
  const [authState, setAuthState] = useState<DaemonAuthState>({ required: false, initialized: false });
  // 连接模式：local = 本地/Tailscale 直连；cloud = 云端中继（手机 4G/5G 远程控制）
  const [connMode, setConnMode] = useState<ConnMode>("local");
  const [clientEpoch, setClientEpoch] = useState(0);
  // 业务可用性 = 传输已连接 且 已通过连接级鉴权（未设密码时开放接入）
  const daemonReady = daemonConnected && !authState.required;

  // 对话推理统一走 Daemon 模型池（核壳分离基线）；挂在页面级，切换标签页记录不丢失
  const chat = useDaemonChat(clientRef, daemonReady, {
    preferredModelId: selectedModel === "auto" ? undefined : selectedModel,
    strict: lockModel
  });

  const [experts, setExperts] = useState<ExpertConfig[]>([]);
  const [modelSnapshot, setModelSnapshot] = useState<ModelPoolSnapshot | null>(null);
  const [selectedExpert, setSelectedExpert] = useState("");
  const [workspacePath, setWorkspacePath] = useState("/Users/hhhwenxin/XORE/my-agent-platform");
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

  // ---------- 标签页与 URL hash 同步（刷新保持 / 前进后退） ----------
  useEffect(() => {
    const applyHash = () => setActiveTab(tabFromHash(window.location.hash));
    applyHash();
    window.addEventListener("hashchange", applyHash);
    return () => window.removeEventListener("hashchange", applyHash);
  }, []);

  const switchTab = useCallback((tab: WorkspaceTab) => {
    const hash = TAB_HASH[tab];
    if ((window.location.hash || "") !== hash) {
      window.history.pushState(null, "", hash || window.location.pathname + window.location.search);
    }
    setActiveTab(tab);
  }, []);

  // ---------- 日志追加（带上限，避免长任务把内存撑爆） ----------
  const appendLog = useCallback((chunk: string) => {
    setLogs((prev) => {
      const next = [...prev, chunk];
      return next.length > 4000 ? next.slice(-3000) : next;
    });
  }, []);

  const refreshDaemonState = useCallback((client: AgentRpcClient) => {
    client.listExperts().then((list) => setExperts(list || [])).catch(() => {});
    client.getModelPoolSnapshot().then((snap) => setModelSnapshot(snap)).catch(() => {});
    // 共享队列种子：事件回放窗口外的积压任务也能出现在队列卡片（queued 未认领视为可认领积压）
    client.listTasks(50).then((rows) => {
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

  // 云端会话 / 连接模式变化（登录、登出、切换模式）→ 重建客户端
  useEffect(() => {
    setConnMode(loadConnMode());
    const onSessionChange = () => {
      setConnMode(loadConnMode());
      setClientEpoch((e) => e + 1);
    };
    window.addEventListener(CLOUD_SESSION_EVENT, onSessionChange);
    return () => window.removeEventListener(CLOUD_SESSION_EVENT, onSessionChange);
  }, []);

  const handleConnModeChange = useCallback((mode: ConnMode) => {
    saveConnMode(mode);
  }, []);

  useEffect(() => {
    const client: AgentRpcClient = connMode === "cloud" ? new CloudRelayClient() : new DaemonRpcClient(wsUrl);
    clientRef.current = client;

    const unsubConn = client.onConnectionChange((ok) => {
      setDaemonConnected(ok);
    });

    // 鉴权引导完成后（开放接入 / Token 续验 / 密码登录）再拉取业务快照
    const unsubAuth = client.onAuthChange((state) => {
      setAuthState(state);
      if (!state.required) {
        refreshDaemonState(client);
      }
    });

    const unsubEvent = client.onEvent((ev) => {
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
          client.getModelPoolSnapshot().then((snap) => setModelSnapshot(snap)).catch(() => {});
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
        client.getModelPoolSnapshot().then((snap) => setModelSnapshot(snap)).catch(() => {});
      } else if (ev.type === "approval.required") {
        // 重连补拉可能重复推送同一审批，按 approvalId 去重
        setApprovals((prev) =>
          prev.some((a) => a.approvalId === ev.approvalId) ? prev : [...prev, ev]
        );
      } else if (ev.type === "approval.resolved") {
        setApprovals((prev) => prev.filter((a) => a.approvalId !== ev.approvalId));
      }
    });

    client.connect();
    return () => {
      unsubConn();
      unsubAuth();
      unsubEvent();
      client.dispose();
      clientRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [appendLog, refreshDaemonState, connMode, clientEpoch]);

  // 进入模型池视图时刷新一次快照
  useEffect(() => {
    if (activeTab === "model-pool" && daemonReady && clientRef.current) {
      clientRef.current.getModelPoolSnapshot().then(setModelSnapshot).catch(() => {});
    }
  }, [activeTab, daemonReady]);

  const handleReconnect = () => {
    if (connMode === "cloud") clientRef.current?.connect();
    else clientRef.current?.connect(wsUrl);
  };

  const handleSaveExpert = async (newExpert: ExpertConfig) => {
    if (!clientRef.current) throw new Error("桌面端 Daemon 未连接，无法保存专家配置");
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
    setLogs([`▶ 下发任务至桌面端工作区 [${workspacePath}]: ${prompt}\n`]);
    try {
      await clientRef.current.startTask({
        prompt,
        workspace: workspacePath,
        expertId: selectedExpert || undefined
      });
      setTaskPrompt("");
    } catch (err) {
      setTaskError(rpcErrorMessage(err, "任务下发失败，请检查桌面端 Daemon 状态"));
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

  return (
    <div className="min-h-screen bg-background text-foreground">
      <AppHeader
        activeTab={activeTab}
        daemonConnected={daemonConnected}
        approvalCount={approvals.length}
        onSelect={switchTab}
      />

      {activeTab === "landing" && <LandingShowcase onEnterWorkspace={(tab) => switchTab(tab)} />}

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
        />
      )}

      {activeTab === "billing" && <BillingPanel onGoAccount={() => switchTab("account")} />}

      {activeTab === "account" && (
        <AccountPanel connMode={connMode} onConnModeChange={handleConnModeChange} />
      )}

      {activeTab === "remote-daemon" && (
        <DaemonConsole
          wsUrl={wsUrl}
          onWsUrlChange={setWsUrl}
          daemonConnected={daemonConnected}
          onReconnect={handleReconnect}
          cloudMode={connMode === "cloud"}
          authRequired={authState.required}
          authInitialized={authState.initialized}
          onLogin={async (password) => {
            if (!clientRef.current) throw new Error("桌面端 Daemon 未连接");
            await clientRef.current.login(password);
          }}
          onLogout={async () => {
            if (!clientRef.current) throw new Error("桌面端 Daemon 未连接");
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
            if (!clientRef.current) throw new Error("桌面端 Daemon 未连接");
            return clientRef.current.listJobs();
          }}
          onJobOutput={async (jobId, offset) => {
            if (!clientRef.current) throw new Error("桌面端 Daemon 未连接");
            return clientRef.current.jobOutput(jobId, offset);
          }}
          onKillJob={async (jobId) => {
            if (!clientRef.current) throw new Error("桌面端 Daemon 未连接");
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
              if (!clientRef.current) throw new Error("桌面端 Daemon 未连接");
              const snap = await clientRef.current.addModelEndpoint(inp);
              setModelSnapshot(snap);
            }}
            onToggleEndpoint={async (id, enabled) => {
              if (!clientRef.current) throw new Error("桌面端 Daemon 未连接");
              const snap = await clientRef.current.toggleModelEndpoint(id, enabled);
              setModelSnapshot(snap);
            }}
            onDeleteEndpoint={async (id) => {
              if (!clientRef.current) throw new Error("桌面端 Daemon 未连接");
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
              if (!clientRef.current) throw new Error("桌面端 Daemon 未连接");
              const snap = await clientRef.current.createLogicalModel(input);
              setModelSnapshot(snap);
            }}
            onDeleteLogicalModel={async (id) => {
              if (!clientRef.current) throw new Error("桌面端 Daemon 未连接");
              const snap = await clientRef.current.deleteLogicalModel(id);
              setModelSnapshot(snap);
            }}
            onFetchRemoteModels={async (input) => {
              if (!clientRef.current) return { ok: false, models: [], message: "桌面端 Daemon 未连接" };
              return clientRef.current.fetchRemoteModels(input);
            }}
            onScanLocalAgents={async () => {
              if (!clientRef.current) throw new Error("桌面端 Daemon 未连接");
              return clientRef.current.scanLocalAgents();
            }}
            onImportLocalAgent={async (input) => {
              if (!clientRef.current) throw new Error("桌面端 Daemon 未连接");
              const snap = await clientRef.current.importLocalAgent(input);
              setModelSnapshot(snap);
            }}
          />
        </div>
      )}

      <ExpertCreatorModal
        open={expertModalOpen}
        onClose={() => setExpertModalOpen(false)}
        onSave={handleSaveExpert}
      />
    </div>
  );
}