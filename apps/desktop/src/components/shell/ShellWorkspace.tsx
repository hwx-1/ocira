import React, { useEffect, useRef } from "react";
import { Globe, Plus, Terminal as TerminalIcon, X } from "lucide-react";
import { useShell } from "../../store/shell";
import { useShortcuts } from "../../lib/shortcuts";
import type { TaskSummary } from "../../lib/workspace-types";
import { PaneTree } from "./PaneTree";

interface ShellWorkspaceProps {
  defaultCwd?: string;
  connected: boolean;
  tasks: TaskSummary[];
  /** 视图是否可见：不可见时不劫持快捷键（组件常驻挂载以保住 PTY 会话） */
  visible?: boolean;
  onBack?: () => void;
}

/** 工作区：标签栏 + 分屏树（终端 / 编辑器 / 变更审阅）。所有标签常驻挂载，切标签不重启 pane */
export function ShellWorkspace({ onBack, defaultCwd, connected, tasks, visible = true }: ShellWorkspaceProps) {
  const tabs = useShell((state) => state.tabs);
  const activeTabId = useShell((state) => state.activeTabId);
  const openTab = useShell((state) => state.openTab);
  const closeTab = useShell((state) => state.closeTab);
  const setActiveTab = useShell((state) => state.setActiveTab);
  const autoOpenedRef = useRef(false);

  // 首次进入且引擎在线：自动开一个终端。用户主动关完最后一个标签后保持空状态。
  useEffect(() => {
    if (!connected || autoOpenedRef.current) return;
    autoOpenedRef.current = true;
    if (useShell.getState().tabs.length === 0) openTab({ kind: "terminal", cwd: defaultCwd });
  }, [connected, openTab, defaultCwd]);

  // ⌘T 新建终端标签（可在设置页重绑定）
  useShortcuts(
    {
      "workspace.newTerminal": () => {
        if (!connected) return false;
        openTab({ kind: "terminal", cwd: defaultCwd });
        return true;
      }
    },
    visible
  );

  return (
    <div className="flex h-full w-full min-h-0 flex-col bg-surface">
      <div className="oc-workspace-tabs flex shrink-0 items-center gap-1 border-b border-line px-2 py-1">
        {onBack && <button type="button" className="oc-button oc-button--compact" onClick={onBack}>返回任务</button>}
        {tabs.map((tab) => (
          <div
            key={tab.id}
            data-current={tab.id === activeTabId}
            onClick={() => setActiveTab(tab.id)}
            className={`group flex cursor-pointer items-center gap-1 rounded px-2 py-1 text-xs ${
              tab.id === activeTabId ? "bg-active text-fg" : "text-fg-muted hover:bg-hover"
            }`}
          >
            {tab.title === "浏览器" ? <Globe size={12} /> : <TerminalIcon size={12} />}
            <button type="button" aria-pressed={tab.id === activeTabId} className="max-w-[160px] truncate">{tab.title}</button>
            <button
              type="button"
              className="rounded p-0.5 opacity-0 hover:bg-hover group-hover:opacity-100"
              title="关闭标签"
              onClick={(e) => {
                e.stopPropagation();
                closeTab(tab.id);
              }}
            >
              <X size={11} />
            </button>
          </div>
        ))}
        <button
          type="button"
          className="flex items-center gap-1 rounded px-2 py-1 text-xs text-fg-muted hover:bg-hover disabled:opacity-50"
          onClick={() => openTab({ kind: "terminal", cwd: defaultCwd })}
          disabled={!connected}
          title="新建终端标签"
        >
          <Plus size={13} />
          新建终端
        </button>
        <button
          type="button"
          className="flex items-center gap-1 rounded px-2 py-1 text-xs text-fg-muted hover:bg-hover disabled:opacity-50"
          onClick={() => openTab({ kind: "browser", url: "https://www.bing.com" })}
          disabled={!connected}
          title="新建内置浏览器标签（安全策略见设置页「浏览器」）"
        >
          <Globe size={13} />
          浏览器
        </button>
      </div>

      <div className="relative min-h-0 flex-1">
        {tabs.length === 0 ? (
          <div className="flex h-full items-center justify-center text-xs text-fg-muted">
            {connected ? "还没有标签，点「新建终端」开始" : "本机引擎未连接"}
          </div>
        ) : (
          tabs.map((tab) => (
            <div key={tab.id} className={tab.id === activeTabId ? "h-full w-full" : "hidden"}>
              <PaneTree tabId={tab.id} node={tab.root} visible={visible && tab.id === activeTabId} tasks={tasks} />
            </div>
          ))
        )}
      </div>
    </div>
  );
}
