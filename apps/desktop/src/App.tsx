import React, { useEffect } from "react";
import { ConnectingScreen } from "./components/ConnectingScreen";
import { LoginPage } from "./components/LoginPage";
import { Workspace } from "./components/Workspace";
import { UpdateBanner } from "./components/UpdateBanner";
import { useDaemonAuth } from "./hooks/useDaemonAuth";
import { applyPrefs, loadPrefs, watchSystemTheme } from "./lib/prefs";

export function App() {
  const auth = useDaemonAuth();

  // 个性化偏好（主题 / 强调色 / 字号）启动即生效，跟随系统时监听系统切换
  useEffect(() => {
    applyPrefs(loadPrefs());
    return watchSystemTheme(loadPrefs);
  }, []);

  let screen: React.ReactNode;
  if (auth.phase === "connecting" || auth.phase === "offline") {
    screen = <ConnectingScreen offline={auth.phase === "offline"} onRetry={auth.retryConnect} />;
  } else if (auth.phase === "setup" || auth.phase === "login") {
    screen = (
      <LoginPage
        mode={auth.phase}
        busy={auth.busy}
        error={auth.error}
        onSubmit={auth.phase === "setup" ? auth.setup : auth.login}
      />
    );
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