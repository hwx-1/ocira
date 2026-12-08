import React from "react";
import { ConnectingScreen } from "./components/ConnectingScreen";
import { LoginPage } from "./components/LoginPage";
import { Workspace } from "./components/Workspace";
import { UpdateBanner } from "./components/UpdateBanner";
import { useDaemonAuth } from "./hooks/useDaemonAuth";

export function App() {
  const auth = useDaemonAuth();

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