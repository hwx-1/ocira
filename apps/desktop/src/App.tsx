import React, { useEffect } from "react";
import { ConnectingScreen } from "./components/ConnectingScreen";
import { LoginPage } from "./components/LoginPage";
import { Workspace } from "./components/Workspace";
import { UpdateBanner } from "./components/UpdateBanner";
import { useCloudAuth } from "./hooks/useCloudAuth";
import { applyPrefs, loadPrefs, watchSystemTheme } from "./lib/prefs";

export function App() {
  const auth = useCloudAuth();

  // 个性化偏好（主题 / 强调色 / 字号）启动即生效，跟随系统时监听系统切换
  useEffect(() => {
    applyPrefs(loadPrefs());
    return watchSystemTheme(loadPrefs);
  }, []);

  let screen: React.ReactNode;
  if (auth.phase === "login") {
    screen = (
      <LoginPage
        busy={auth.busy}
        error={auth.error}
        onSubmit={auth.login}
        browserWaiting={auth.browserWaiting !== null}
        browserError={auth.browserError}
        onBrowserLogin={(provider) => void auth.startBrowserLogin(provider)}
        onCancelBrowser={auth.cancelBrowserLogin}
      />
    );
  } else if (auth.phase === "connecting" || auth.phase === "offline") {
    screen = <ConnectingScreen offline={auth.phase === "offline"} onRetry={auth.retryConnect} />;
  } else {
    screen = <Workspace session={auth.session} busy={auth.busy} onLogout={auth.logout} />;
  }

  return (
    <>
      <UpdateBanner />
      {screen}
    </>
  );
}