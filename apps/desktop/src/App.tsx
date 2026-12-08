import React from "react";
import { ConnectingScreen } from "./components/ConnectingScreen";
import { LoginPage } from "./components/LoginPage";
import { Workspace } from "./components/Workspace";
import { useDaemonAuth } from "./hooks/useDaemonAuth";

export function App() {
  const auth = useDaemonAuth();

  if (auth.phase === "connecting" || auth.phase === "offline") {
    return <ConnectingScreen offline={auth.phase === "offline"} onRetry={auth.retryConnect} />;
  }

  if (auth.phase === "setup" || auth.phase === "login") {
    return (
      <LoginPage
        mode={auth.phase}
        busy={auth.busy}
        error={auth.error}
        onSubmit={auth.phase === "setup" ? auth.setup : auth.login}
      />
    );
  }

  return <Workspace session={auth.session} busy={auth.busy} onLogout={auth.logout} />;
}