import React, { useLayoutEffect } from "react";
import { ConnectingScreen } from "./components/ConnectingScreen";
import { LocalUnlockPage } from "./components/LocalUnlockPage";
import { LoginPage } from "./components/LoginPage";
import { Workspace } from "./components/Workspace";
import { UpdateBanner } from "./components/UpdateBanner";
import { useDesktopAuth } from "./hooks/useDesktopAuth";
import { applyPrefs, loadPrefs, watchSystemTheme } from "./lib/prefs";

export function App() {
  const auth = useDesktopAuth();

  // 个性化偏好（主题 / 强调色 / 字号）启动即生效，跟随系统时监听系统切换
  useLayoutEffect(() => {
    applyPrefs(loadPrefs());
    return watchSystemTheme(loadPrefs);
  }, []);

  let screen: React.ReactNode;
  if (auth.phase === "connecting" || auth.phase === "offline") {
    screen = (
      <ConnectingScreen
        offline={auth.phase === "offline"}
        detail={auth.connDetail}
        onRetry={auth.retryConnect}
        onCleanup={auth.cleanupAndRetry}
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
        browserWaiting={auth.browserWaiting !== null}
        browserError={auth.browserError}
        onBrowserLogin={(provider) => void auth.startBrowserLogin(provider)}
        onCancelBrowser={auth.cancelBrowserLogin}
      />
    );
  } else {
    screen = <Workspace session={auth.session} busy={auth.busy} onLogout={auth.logout} />;
  }

  return (
    <div className="flex h-screen flex-col overflow-hidden">
      <UpdateBanner />
      <div className="min-h-0 flex-1">{screen}</div>
    </div>
  );
}
