"use client";

import { useCallback, useEffect, useState } from "react";
import { Loader2, PanelLeftOpen } from "lucide-react";
import { fetchCloudModels, type CloudModel } from "@/lib/cloud-ai";
import { useCloudChat } from "@/lib/use-cloud-chat";
import { cloudApi } from "@/lib/cloud-api";
import { CLOUD_SESSION_EVENT, loadCloudSession, saveCloudSession } from "@/lib/cloud-session";
import { TAB_HASH, tabFromHash, type WorkspaceTab } from "@/lib/workspace-tabs";
import {
  applyPrefs,
  clearAppliedPrefs,
  DEFAULT_PREFS,
  loadPrefs,
  PREFS_EVENT,
  savePrefs,
  type WebPrefs
} from "@/lib/prefs";
import { AccountPanel } from "@/components/AccountPanel";
import { AuthDialog } from "@/components/AuthDialog";
import { AppSidebar, TAB_LABELS } from "@/components/AppSidebar";
import { Button } from "@/components/ui/button";
import { BillingPanel } from "@/components/BillingPanel";
import { ChatWorkspace } from "@/components/ChatWorkspace";
import { CloudTaskHistoryPanel } from "@/components/CloudTaskHistoryPanel";
import { SettingsPanel } from "@/components/SettingsPanel";

/**
 * 网页工作台：只做 AI 对话（经云网关）。读写本地文件、执行终端命令等能力仅桌面端提供。
 */
export default function WorkspacePage() {
  const [sessionReady, setSessionReady] = useState(false);
  // 未登录 = 访客浏览：界面可见，触发实际动作时才要求登录
  const [signedIn, setSignedIn] = useState(false);
  const [authDialogOpen, setAuthDialogOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<WorkspaceTab>("chat");
  const [models, setModels] = useState<CloudModel[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [selectedModel, setSelectedModel] = useState("");
  // 侧栏：桌面可收起，移动端为抽屉
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [prefs, setPrefs] = useState<WebPrefs>(DEFAULT_PREFS);

  // 对话统一走云网关；挂在页面级，切换标签页记录不丢失
  const chat = useCloudChat(selectedModel, signedIn);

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

  // 会话建立 / 失效 → 同步登录态
  useEffect(() => {
    const onSessionChange = () => setSignedIn(Boolean(loadCloudSession()));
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

  // ---------- 个人偏好（主题 / 字号 / 昵称 / 发送快捷键） ----------
  useEffect(() => {
    const loaded = loadPrefs();
    setPrefs(loaded);
    applyPrefs(loaded);

    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onSystemThemeChange = () => {
      // 仅“跟随系统”需要响应；显式浅色/深色不被系统变化覆盖。
      const current = loadPrefs();
      if (current.theme === "system") applyPrefs(current);
    };
    media.addEventListener("change", onSystemThemeChange);

    const onPrefsChange = () => {
      const next = loadPrefs();
      setPrefs(next);
      applyPrefs(next);
    };
    window.addEventListener(PREFS_EVENT, onPrefsChange);

    return () => {
      media.removeEventListener("change", onSystemThemeChange);
      window.removeEventListener(PREFS_EVENT, onPrefsChange);
      clearAppliedPrefs();
    };
  }, []);

  // ---------- 账号可见的模型目录 ----------
  useEffect(() => {
    if (!sessionReady || !signedIn) {
      setModels([]);
      setSelectedModel("");
      return;
    }
    let cancelled = false;
    setModelsLoading(true);
    fetchCloudModels()
      .then((list) => {
        if (cancelled) return;
        setModels(list);
        setSelectedModel((prev) => (list.some((m) => m.id === prev) ? prev : (list[0]?.id ?? "")));
      })
      .catch(() => {
        if (cancelled) return;
        setModels([]);
        setSelectedModel("");
      })
      .finally(() => {
        if (!cancelled) setModelsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionReady, signedIn]);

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
        onSelect={switchTab}
        signedIn={signedIn}
        onLogin={() => setAuthDialogOpen(true)}
        chat={chat}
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
                models={models}
                modelsLoading={modelsLoading}
                selectedModel={selectedModel}
                onModelChange={setSelectedModel}
                requireAuth={!signedIn}
                onRequireAuth={() => setAuthDialogOpen(true)}
                sendShortcut={prefs.sendShortcut}
              />
            )}

            {activeTab === "tasks" && (
              <CloudTaskHistoryPanel signedIn={signedIn} onRequireAuth={() => setAuthDialogOpen(true)} />
            )}

            {activeTab === "billing" && <BillingPanel onGoAccount={() => switchTab("account")} />}

            {activeTab === "account" && (
              <AccountPanel
                signedIn={signedIn}
                nickname={prefs.nickname}
                onLogin={() => setAuthDialogOpen(true)}
                onGoBilling={() => switchTab("billing")}
                onGoSettings={() => switchTab("settings")}
              />
            )}

            {activeTab === "settings" && (
              <SettingsPanel
                prefs={prefs}
                signedIn={signedIn}
                onSavePrefs={handleSavePrefs}
                onLogin={() => setAuthDialogOpen(true)}
                onGoAccount={() => switchTab("account")}
              />
            )}
          </main>
        </div>
      </div>

      <AuthDialog open={authDialogOpen} onClose={() => setAuthDialogOpen(false)} />
    </div>
  );
}
