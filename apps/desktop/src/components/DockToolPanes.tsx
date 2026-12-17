import React, { lazy, useEffect, useState } from "react";
import { useShell } from "../store/shell";
import type { BrowserNavigationRequest } from "./shell/BrowserPane";

const TerminalPane = lazy(() => import("./shell/TerminalPane").then(m => ({ default: m.TerminalPane })));
const BrowserPane = lazy(() => import("./shell/BrowserPane").then(m => ({ default: m.BrowserPane })));

/**
 * RightDock 自己的单例会话。
 * 与「在分屏中打开」的工作区 pane 使用不同 paneId，避免同一个 PTY / 浏览器
 * 被两个 React 实例同时接管；Dock 关闭只隐藏，不销毁会话。
 */
export function DockTerminalPane({ cwd, connected }: { cwd?: string; connected: boolean }) {
  const visible = useShell((state) => state.dockOpen && state.dockTab === "terminal");
  const [ready, setReady] = useState(connected);
  const [initialCwd, setInitialCwd] = useState(cwd);

  useEffect(() => {
    if (connected) setReady(true);
  }, [connected]);

  useEffect(() => {
    if (!initialCwd && cwd) setInitialCwd(cwd);
  }, [cwd, initialCwd]);

  if (!ready) {
    return <div className="flex h-full items-center justify-center text-xs text-fg-muted">等待本机引擎连接…</div>;
  }
  return <TerminalPane paneId="right-dock-terminal" cwd={initialCwd} visible={visible} />;
}

export function DockBrowserPane({
  overlayOpen = false,
  navigationRequest
}: {
  overlayOpen?: boolean;
  navigationRequest?: BrowserNavigationRequest;
}) {
  const visible = useShell((state) => state.dockOpen && state.dockTab === "browser") && !overlayOpen;
  return <BrowserPane paneId="right-dock-browser" navigationRequest={navigationRequest} visible={visible} />;
}
