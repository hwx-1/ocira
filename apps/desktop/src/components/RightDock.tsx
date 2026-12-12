import React, { useEffect, useRef, useState } from "react";
import {
  FolderOpen,
  GitCompareArrows,
  Globe,
  Maximize2,
  Minimize2,
  PanelRightClose,
  Terminal
} from "lucide-react";
import { useShell, type DockTab } from "../store/shell";

interface RightDockProps {
  filesPane: React.ReactNode;
  changesPane: React.ReactNode;
  terminalPane: React.ReactNode;
  browserPane: React.ReactNode;
  filesBadge?: number;
  changesBadge?: number;
}

const TABS: Array<{ id: DockTab; label: string; icon: React.ReactNode }> = [
  { id: "files", label: "文件", icon: <FolderOpen size={14} /> },
  { id: "changes", label: "变更", icon: <GitCompareArrows size={14} /> },
  { id: "terminal", label: "终端", icon: <Terminal size={14} /> },
  { id: "browser", label: "浏览器", icon: <Globe size={14} /> }
];

/**
 * 右侧工作面板（对齐 Trae / Cursor 的 Dock）：
 * 与中央对话并排，文件 / 变更 / 终端 / 浏览器共用一个容器。
 * 访问过的面板保持挂载，关闭 Dock 只隐藏，不丢编辑器标签、草稿和 PTY 会话。
 */
export function RightDock(props: RightDockProps) {
  const open = useShell((state) => state.dockOpen);
  const tab = useShell((state) => state.dockTab);
  const width = useShell((state) => state.dockWidth);
  const maximized = useShell((state) => state.dockMaximized);
  const setDockTab = useShell((state) => state.setDockTab);
  const setDockOpen = useShell((state) => state.setDockOpen);
  const setDockWidth = useShell((state) => state.setDockWidth);
  const toggleMaximized = useShell((state) => state.toggleDockMaximized);

  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const [visited, setVisited] = useState<Set<DockTab>>(() => new Set(open ? [tab] : []));
  const compactTabs = !maximized && width < 360;

  // 首次展开才挂载对应面板；之后关闭 Dock 只隐藏，保留 Monaco / PTY / 浏览器状态
  useEffect(() => {
    if (!open) return;
    setVisited((prev) => (prev.has(tab) ? prev : new Set(prev).add(tab)));
  }, [open, tab]);

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    dragRef.current = { startX: e.clientX, startWidth: width };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag) return;
    setDockWidth(drag.startWidth + drag.startX - e.clientX);
  };
  const onPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    setDockWidth(useShell.getState().dockWidth, true);
  };

  const panes: Record<DockTab, React.ReactNode> = {
    files: props.filesPane,
    changes: props.changesPane,
    terminal: props.terminalPane,
    browser: props.browserPane
  };

  return (
    <>
      {open && !maximized && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="右侧面板宽度"
          aria-valuenow={width}
          aria-valuemin={320}
          aria-valuemax={Math.max(480, (typeof window === "undefined" ? 1440 : window.innerWidth) - 360)}
          tabIndex={0}
          className="w-1 shrink-0 cursor-col-resize bg-transparent outline-none hover:bg-amber-border focus-visible:bg-amber-border"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onDoubleClick={() => setDockWidth(620, true)}
          onKeyDown={(e) => {
            if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
              e.preventDefault();
              setDockWidth(width + (e.key === "ArrowLeft" ? 24 : -24), true);
            }
          }}
          title="拖拽调整右侧面板宽度，双击恢复默认宽度；聚焦后可用方向键调整"
        />
      )}
      <aside
        className={`${
          open ? (maximized ? "flex min-w-0 flex-1" : "flex shrink-0") : "hidden"
        } h-full min-h-0 flex-col border-l border-line bg-surface`}
        style={open && !maximized ? { width } : undefined}
        aria-label="右侧工作面板"
      >
        <div className="flex h-11 shrink-0 items-center gap-0.5 border-b border-line px-2">
          {TABS.map((item) => {
            const active = tab === item.id;
            const badge = item.id === "files" ? props.filesBadge : item.id === "changes" ? props.changesBadge : 0;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setDockTab(item.id)}
                aria-pressed={active}
                className={`relative flex h-7 items-center gap-1.5 rounded-md px-2 text-xs whitespace-nowrap ${
                  compactTabs ? "px-1.5" : ""
                } ${active ? "bg-active text-fg" : "text-fg-muted hover:bg-hover hover:text-fg"}`}
              >
                {item.icon}
                {!compactTabs && <span>{item.label}</span>}
                {compactTabs && <span className="sr-only">{item.label}</span>}
                {badge ? (
                  <span className="flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-bg px-1 text-[10px] font-medium text-amber">
                    {badge > 99 ? "99+" : badge}
                  </span>
                ) : null}
              </button>
            );
          })}
          <div className="flex-1" />
          <button
            type="button"
            className="flex h-7 w-7 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg"
            title={maximized ? "恢复右侧面板" : "展开为完整工作区"}
            onClick={toggleMaximized}
          >
            {maximized ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          </button>
          <button
            type="button"
            className="flex h-7 w-7 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg"
            title="关闭右侧面板"
            onClick={() => setDockOpen(false)}
          >
            <PanelRightClose size={14} />
          </button>
        </div>

        <div className="relative min-h-0 flex-1">
          {TABS.map((item) => (
            <div key={item.id} className={tab === item.id ? "h-full min-h-0" : "hidden"} aria-hidden={tab !== item.id}>
              {visited.has(item.id) ? panes[item.id] : null}
            </div>
          ))}
        </div>
      </aside>
    </>
  );
}
