import React, { lazy, Suspense, useLayoutEffect, useState } from "react";
import { cloudUserIdentity } from "@myagent/protocol-sdk";
import { ConnectingScreen } from "./components/ConnectingScreen";
import { LocalUnlockPage } from "./components/LocalUnlockPage";
import { LoginPage } from "./components/LoginPage";
import { UpdateBanner } from "./components/UpdateBanner";
import { CloudAccountContext } from "./lib/cloud-client";
import { useDesktopAuth } from "./hooks/useDesktopAuth";
import { applyPrefs, loadPrefs, watchSystemTheme } from "./lib/prefs";

// Keep the native handshake, recovery and auth screens runnable without
// downloading/parsing the workspace editor and visualization modules.
const Workspace = lazy(() => import("./components/Workspace").then(module => ({ default: module.Workspace })));

class WorkspaceLoadBoundary extends React.Component<{ children: React.ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() {
    if (!this.state.failed) return this.props.children;
    return <div role="alert" className="flex h-full flex-col items-center justify-center gap-3 bg-surface px-4 text-sm text-fg">
      工作区未能加载。重新加载界面不会重启引擎。
      <button type="button" className="oc-button oc-button--primary" onClick={() => window.location.reload()}>重新加载界面</button>
    </div>;
  }
}

export function App() {
  const auth = useDesktopAuth();
  // Keep UI-only state through a transport interruption, but never through
  // logout, unlock, or an account switch. Offline and re-auth paths hide it.
  const currentOwner = auth.session?.user.id
    ? JSON.stringify([auth.session.cloudUrl, auth.session.user.id, cloudUserIdentity(auth.session.user)])
    : null;
  const activeOwner = auth.phase === "authenticated" ? currentOwner : null;
  const [lastAuthenticated, setLastAuthenticated] = useState<typeof auth.session>(null);
  useLayoutEffect(() => {
    if (auth.phase === "authenticated") setLastAuthenticated(auth.session);
    if (auth.phase === "unlock" || auth.phase === "login" ||
      (auth.phase !== "authenticated" && !auth.session)) setLastAuthenticated(null);
  }, [auth.phase, auth.session]);

  const previousOwner = lastAuthenticated?.user.id
    ? JSON.stringify([lastAuthenticated.cloudUrl, lastAuthenticated.user.id, cloudUserIdentity(lastAuthenticated.user)])
    : null;
  const workspaceVisible = auth.phase === "authenticated" && !!activeOwner;
  const mayKeepWorkspace = (auth.phase === "connecting" || auth.phase === "offline") &&
    lastAuthenticated !== null && currentOwner === previousOwner;

  // 个性化偏好（主题 / 强调色 / 字号）启动即生效，跟随系统时监听系统切换
  useLayoutEffect(() => {
    applyPrefs(loadPrefs());
    return watchSystemTheme(loadPrefs);
  }, []);

  let screen: React.ReactNode;
  if (auth.phase === "connecting" || auth.phase === "offline" || (auth.phase === "authenticated" && !activeOwner)) {
    screen = (
      <ConnectingScreen
        offline={auth.phase === "offline"}
        detail={auth.connDetail}
        onRetry={auth.retryConnect}
        onLoadLogs={auth.loadEngineLogs}
      />
    );
  } else if (auth.phase === "unlock") {
    screen = <LocalUnlockPage busy={auth.busy} error={auth.error} onSubmit={(password) => void auth.unlock(password)} />;
  } else if (auth.phase === "login") {
    screen = (
      <LoginPage
        busy={auth.busy}
        error={auth.error}
        browserWaiting={auth.browserWaiting}
        browserError={auth.browserError}
        onBrowserLogin={(provider) => void auth.startBrowserLogin(provider)}
        onCancelBrowser={auth.cancelBrowserLogin}
        onCodeLoginSuccess={auth.completeCodeLogin}
      />
    );
  }

  return (
    <div className="flex h-screen flex-col overflow-clip">
      <UpdateBanner />
      <div className="relative min-h-0 flex-1">
        {!workspaceVisible && <div className="absolute inset-0">{screen}</div>}
        {(workspaceVisible || mayKeepWorkspace) && (
          <div className="h-full" hidden={!workspaceVisible} inert={!workspaceVisible}>
            <WorkspaceLoadBoundary key={activeOwner ?? previousOwner}>
              <Suspense fallback={<div role="status" className="grid h-full place-items-center bg-surface text-sm text-fg-muted">正在加载工作区…</div>}>
                <CloudAccountContext.Provider value={workspaceVisible ? auth.session : null}>
                  <Workspace session={workspaceVisible ? auth.session : lastAuthenticated} busy={auth.busy}
                    authenticated={workspaceVisible} onLogout={auth.logout} />
                </CloudAccountContext.Provider>
              </Suspense>
            </WorkspaceLoadBoundary>
          </div>
        )}
      </div>
    </div>
  );
}
