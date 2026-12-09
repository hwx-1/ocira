"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, PanelLeftOpen } from "lucide-react";
import { useDaemonChat } from "@/lib/use-daemon-chat";
import type { CloudDevice, CreateEndpointInput, ModelPoolSnapshot } from "@myagent/protocol-sdk";
import { CloudRelayClient, type AgentRpcClient, type DaemonAuthState } from "@/lib/cloud-client";
import { cloudApi } from "@/lib/cloud-api";
import { CLOUD_SESSION_EVENT, loadCloudSession, saveCloudSession } from "@/lib/cloud-session";
import { TAB_HASH, tabFromHash, type WorkspaceTab } from "@/lib/workspace-tabs";
import { applyPrefs, DEFAULT_PREFS, loadPrefs, savePrefs, type WebPrefs } from "@/lib/prefs";
import { AccountPanel } from "@/components/AccountPanel";
import { AuthDialog } from "@/components/AuthDialog";
import { AppSidebar, TAB_LABELS } from "@/components/AppSidebar";
import { Button } from "@/components/ui/button";
import { BillingPanel } from "@/components/BillingPanel";
import { ChatWorkspace } from "@/components/ChatWorkspace";
import { ModelPoolManager } from "@/components/ModelPoolManager";
import { SettingsPanel } from "@/components/SettingsPanel";

/**
 * 网页工作台：只做 AI 对话。读写本地文件、执行终端命令等能力仅桌面端提供。
 */
export default function WorkspacePage() {
  const [sessionReady, setSessionReady] = useState(false);
  // 未登录 = 访客浏览：界面可见，触发实际动作时才要求登录
  const [signedIn, setSignedIn] = useState(false);
  const [authDialogOpen, setAuthDialogOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<WorkspaceTab>("chat");
  const [selectedModel, setSelectedModel] = useState("auto");
  const [lockModel, setLockModel] = useState(false);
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
  const [modelSnapshot, setModelSnapshot] = useState<ModelPoolSnapshot | null>(null);
  // 业务可用性 = 传输已连接 且 已登录云端账号
  const daemonReady = daemonConnected && !authState.required;

  // 对话推理统一走 Daemon 模型池（核壳分离基线）；挂在页面级，切换标签页记录不丢失
  const chat = useDaemonChat(clientRef, daemonReady, {
    preferredModelId: selectedModel === "auto" ? undefined : selectedModel,
    strict: lockModel
  });

  // ---------- 登录门禁 + OAuth 回跳 otc 兑换 ----------
  // 未登录不跳转：工作台以访客身份可浏览，只有真正开始对话时才弹登录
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

  // ---------- 个人偏好（字号 / 昵称） ----------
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

  const refreshDaemonState = useCallback((c: AgentRpcClient) => {
    c.getModelPoolSnapshot().then((snap) => setModelSnapshot(snap)).catch(() => {});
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
      if (ev.type === "models.updated") {
        c.getModelPoolSnapshot().then((snap) => setModelSnapshot(snap)).catch(() => {});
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
  }, [refreshDaemonState, clientEpoch, sessionReady]);

  // 进入模型池视图时刷新一次快照
  useEffect(() => {
    if (activeTab === "model-pool" && daemonReady && clientRef.current) {
      clientRef.current.getModelPoolSnapshot().then(setModelSnapshot).catch(() => {});
    }
  }, [activeTab, daemonReady]);

  const handleSelectDevice = useCallback(
    (deviceId: string) => {
      const c = clientRef.current;
      if (!c || deviceId === selectedDeviceId) return;
      c.selectDevice(deviceId);
      setSelectedDeviceId(deviceId);
      // 上一台设备的对话与模型快照全部清空：离线设备加载会失败，残留数据会被误读成当前设备的
      chat.clear();
      setModelSnapshot(null);
      refreshDaemonState(c);
    },
    [selectedDeviceId, chat.clear, refreshDaemonState]
  );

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
                <span className="text-caption text-muted-foreground">正在以访客身份浏览：登录后即可开始对话。</span>
                <Button size="sm" onClick={() => setAuthDialogOpen(true)} className="h-7 rounded-full text-caption">
                  登录 / 注册
                </Button>
              </div>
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
                onManageModels={() => switchTab("model-pool")}
                requireAuth={!signedIn}
                onRequireAuth={() => setAuthDialogOpen(true)}
              />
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
    </div>
  );
}
