import React, { useEffect, useRef, useState } from "react";
import {
  Check,
  FolderGit2,
  FolderOpen,
  GitCompareArrows,
  GitPullRequest,
  Globe,
  ListTodo,
  Maximize2,
  Minimize2,
  Network,
  PanelRightClose,
  Plus,
  Search,
  Terminal,
  X
} from "lucide-react";
import { useShell, type DockTab } from "../store/shell";

interface RightDockProps {
  suppressed?: boolean;
  summaryPane: React.ReactNode;
  visualPane: React.ReactNode;
  filesPane: React.ReactNode;
  browserPane: React.ReactNode;
  changesPane: React.ReactNode;
  terminalPane: React.ReactNode;
  gitPane: React.ReactNode;
  worktreesPane: React.ReactNode;
  visualBadge?: number;
  filesBadge?: number;
  changesBadge?: number;
  onQuickOpenFile?: () => void;
  /** `+` 下拉菜单打开/关闭通知：原生浏览器子 webview 需避让浮层 */
  onMenuOpenChange?: (open: boolean) => void;
}

interface DockFeatureMeta {
  id: DockTab;
  label: string;
  desc: string;
  icon: React.ReactNode;
  group: "primary" | "dev";
}

const FEATURES: DockFeatureMeta[] = [
  {
    id: "summary",
    label: "任务摘要",
    desc: "查看任务执行进展、待办汇总及关联文件",
    icon: <ListTodo size={14} />,
    group: "primary"
  },
  {
    id: "visual",
    label: "编程视图",
    desc: "可视化查看多 Agent 任务认领、实时进度与协作流程图",
    icon: <Network size={14} />,
    group: "primary"
  },
  {
    id: "files",
    label: "文件",
    desc: "浏览、预览和编辑项目文件",
    icon: <FolderOpen size={14} />,
    group: "primary"
  },
  {
    id: "browser",
    label: "浏览器",
    desc: "浏览及调试网页",
    icon: <Globe size={14} />,
    group: "primary"
  },
  {
    id: "changes",
    label: "代码变更",
    desc: "查看待提交、已提交和 AI 变更与审批",
    icon: <GitCompareArrows size={14} />,
    group: "dev"
  },
  {
    id: "terminal",
    label: "终端",
    desc: "运行命令及脚本",
    icon: <Terminal size={14} />,
    group: "dev"
  },
  {
    id: "git",
    label: "Git",
    desc: "提交、推送与 Pull Request 管理",
    icon: <GitPullRequest size={14} />,
    group: "dev"
  },
  {
    id: "worktrees",
    label: "工作树",
    desc: "并行隔离任务与分支管理",
    icon: <FolderGit2 size={14} />,
    group: "dev"
  }
];

const FEATURE_BY_ID: Record<DockTab, DockFeatureMeta> = Object.fromEntries(
  FEATURES.map((item) => [item.id, item])
) as Record<DockTab, DockFeatureMeta>;

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.userAgent);

/**
 * 右侧多标签工作面板（对齐图二至图五）：
 * - 始终与中央对话区并排，不覆盖聊天区（除非用户主动点击最大化）
 * - 空态显示「从这里开始」功能列表；点击任意功能在上方生成标签页
 * - 顶部右侧预留 `+` 按钮，随时添加/切换其他功能，所有功能统一在右侧展示
 */
export function RightDock(props: RightDockProps) {
  const open = useShell((state) => state.dockOpen) && !props.suppressed;
  const dockTabs = useShell((state) => state.dockTabs);
  const activeTab = useShell((state) => state.dockTab);
  const width = useShell((state) => state.dockWidth);
  const maximized = useShell((state) => state.dockMaximized);
  const openDockTab = useShell((state) => state.openDockTab);
  const closeDockTab = useShell((state) => state.closeDockTab);
  const setDockOpen = useShell((state) => state.setDockOpen);
  const setDockWidth = useShell((state) => state.setDockWidth);
  const toggleMaximized = useShell((state) => state.toggleDockMaximized);

  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [visited, setVisited] = useState<Set<DockTab>>(() => new Set(open && activeTab ? [activeTab] : []));

  useEffect(() => {
    props.onMenuOpenChange?.(menuOpen);
  }, [menuOpen, props.onMenuOpenChange]);

  useEffect(() => {
    if (!open) setMenuOpen(false);
  }, [open]);

  // 首次激活某标签后保持挂载，切走或关闭 Dock 不丢编辑器标签、草稿与 PTY 会话
  useEffect(() => {
    if (!open || !activeTab) return;
    setVisited((prev) => (prev.has(activeTab) ? prev : new Set(prev).add(activeTab)));
  }, [open, activeTab]);

  // 窗口缩放时重新约束宽度，避免右侧面板挤压或覆盖聊天区
  useEffect(() => {
    const onResize = () => setDockWidth(useShell.getState().dockWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [setDockWidth]);

  // 点击外部或按 Escape 关闭 `+` 菜单
  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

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

  const badgeOf = (id: DockTab) =>
    id === "visual" ? props.visualBadge : id === "files" ? props.filesBadge : id === "changes" ? props.changesBadge : 0;

  const panes: Record<DockTab, React.ReactNode> = {
    summary: props.summaryPane,
    visual: props.visualPane,
    files: props.filesPane,
    browser: props.browserPane,
    changes: props.changesPane,
    terminal: props.terminalPane,
    git: props.gitPane,
    worktrees: props.worktreesPane
  };

  const showLauncher = dockTabs.length === 0 || !activeTab;

  return (
    <>
      {open && !maximized && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="右侧面板宽度"
          aria-valuenow={width}
          aria-valuemin={320}
          aria-valuemax={Math.max(420, (typeof window === "undefined" ? 1440 : window.innerWidth) - 580)}
          tabIndex={0}
          className="w-1 shrink-0 cursor-col-resize bg-transparent outline-none hover:bg-amber-border focus-visible:bg-amber-border"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onDoubleClick={() => setDockWidth(540, true)}
          onKeyDown={(e) => {
            if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
              e.preventDefault();
              setDockWidth(width + (e.key === "ArrowLeft" ? 24 : -24), true);
            }
          }}
          title="拖拽调整右侧面板宽度，双击恢复默认宽度"
        />
      )}

      <aside
        className={`${
          open ? (maximized ? "flex min-w-0 flex-1" : "flex shrink-0") : "hidden"
        } h-full min-h-0 flex-col bg-sidebar/45`}
        style={open && !maximized ? { width } : undefined}
        aria-label="右侧工作面板"
        data-titlebar-inset="pane"
        data-tauri-drag-region
      >
        {/* 顶部标签栏：已开标签 + 加号添加按钮 + 最大化 / 收起 */}
        <div className="flex h-[46px] shrink-0 items-center gap-1 px-2">
          <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto no-scrollbar">
            {dockTabs.map((tabId) => {
              const meta = FEATURE_BY_ID[tabId];
              const isActive = activeTab === tabId;
              const badge = badgeOf(tabId);
              return (
                <div
                  key={tabId}
                  role="tab"
                  aria-selected={isActive}
                  tabIndex={0}
                  onClick={() => openDockTab(tabId)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      openDockTab(tabId);
                    }
                  }}
                  className={`group flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs whitespace-nowrap transition-colors ${
                    isActive
                      ? "bg-active font-medium text-fg"
                      : "text-fg-muted hover:bg-hover hover:text-fg"
                  }`}
                >
                  <span className="shrink-0 text-fg-muted">{meta.icon}</span>
                  <span>{meta.label}</span>
                  {badge ? (
                    <span className="flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-bg px-1 text-[10px] font-medium text-amber">
                      {badge > 99 ? "99+" : badge}
                    </span>
                  ) : null}
                  <button
                    type="button"
                    aria-label={`关闭 ${meta.label}`}
                    className={`-mr-0.5 flex h-4 w-4 items-center justify-center rounded text-fg-faint hover:bg-hover hover:text-fg ${
                      isActive ? "opacity-70 hover:opacity-100" : "opacity-0 group-hover:opacity-100"
                    }`}
                    onClick={(e) => {
                      e.stopPropagation();
                      closeDockTab(tabId);
                    }}
                  >
                    <X size={11} />
                  </button>
                </div>
              );
            })}

            {/* + 号添加功能菜单 */}
            <div ref={menuRef} className="relative shrink-0">
              <button
                type="button"
                aria-label="添加功能标签"
                aria-expanded={menuOpen}
                title="添加功能标签"
                onClick={() => setMenuOpen((v) => !v)}
                className={`flex h-7 w-7 items-center justify-center rounded-md text-fg-muted transition-colors ${
                  menuOpen ? "bg-active text-fg" : "hover:bg-hover hover:text-fg"
                }`}
              >
                <Plus size={14} />
              </button>

              {menuOpen && (
                <div
                  role="menu"
                  className="fixed z-50 mt-1.5 w-52 rounded-2xl bg-surface p-1.5 shadow-[0_12px_36px_rgba(15,23,42,0.14)] ring-1 ring-line"
                  style={{
                    top: menuRef.current ? menuRef.current.getBoundingClientRect().bottom + 4 : 50,
                    left: menuRef.current
                      ? Math.min(menuRef.current.getBoundingClientRect().left, window.innerWidth - 224)
                      : undefined
                  }}
                >
                  {props.onQuickOpenFile && (
                    <div className="mb-1.5">
                      <button
                        type="button"
                        role="menuitem"
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-fg hover:bg-hover"
                        onClick={() => {
                          setMenuOpen(false);
                          props.onQuickOpenFile?.();
                        }}
                      >
                        <Search size={13} className="shrink-0 text-fg-muted" />
                        <span className="flex-1">搜索文件名</span>
                        <kbd className="text-[10px] text-fg-faint">{IS_MAC ? "⌘P" : "Ctrl+P"}</kbd>
                      </button>
                    </div>
                  )}

                  {FEATURES.filter((f) => f.group === "primary").map((item) => {
                    const opened = dockTabs.includes(item.id);
                    const badge = badgeOf(item.id);
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="menuitem"
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-fg hover:bg-hover"
                        onClick={() => {
                          setMenuOpen(false);
                          openDockTab(item.id);
                        }}
                      >
                        <span className="shrink-0 text-fg-muted">{item.icon}</span>
                        <span className="flex-1">{item.label}</span>
                        {badge ? (
                          <span className="rounded-full bg-amber-bg px-1.5 py-0.5 text-[10px] font-medium text-amber">
                            {badge > 99 ? "99+" : badge}
                          </span>
                        ) : opened ? (
                          <Check size={12} className="shrink-0 text-fg-faint" />
                        ) : null}
                      </button>
                    );
                  })}

                  <div className="mt-1.5 pt-1">
                    {FEATURES.filter((f) => f.group === "dev").map((item) => {
                    const opened = dockTabs.includes(item.id);
                    const badge = badgeOf(item.id);
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="menuitem"
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs text-fg hover:bg-hover"
                        onClick={() => {
                          setMenuOpen(false);
                          openDockTab(item.id);
                        }}
                      >
                        <span className="shrink-0 text-fg-muted">{item.icon}</span>
                        <span className="flex-1">{item.label}</span>
                        {badge ? (
                          <span className="rounded-full bg-amber-bg px-1.5 py-0.5 text-[10px] font-medium text-amber">
                            {badge > 99 ? "99+" : badge}
                          </span>
                        ) : opened ? (
                          <Check size={12} className="shrink-0 text-fg-faint" />
                        ) : null}
                      </button>
                    );
                  })}
                  </div>
                </div>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-0.5 pl-1">
            <button
              type="button"
              className="flex h-7 w-7 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg"
              title={maximized ? "恢复分栏视图" : "展开右侧面板"}
              onClick={toggleMaximized}
            >
              {maximized ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
            </button>
            <button
              type="button"
              className="flex h-7 w-7 items-center justify-center rounded-md text-fg-muted hover:bg-hover hover:text-fg"
              title="收起右侧面板"
              onClick={() => setDockOpen(false)}
            >
              <PanelRightClose size={14} />
            </button>
          </div>
        </div>

        {/* 主体区域：空态「从这里开始」或已打开的功能页 */}
        <div className="relative min-h-0 flex-1">
          {showLauncher ? (
            <div className="flex h-full flex-col justify-center overflow-y-auto px-8 py-8">
              <div className="mx-auto flex w-full max-w-[400px] flex-col gap-1">
                <div className="mb-3 px-2.5 text-xs font-medium text-fg-faint">从这里开始</div>
                {FEATURES.map((item) => {
                  const badge = badgeOf(item.id);
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => openDockTab(item.id)}
                      className="group flex items-center gap-3 rounded-xl px-3 py-2.5 text-left transition-colors hover:bg-hover"
                    >
                      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-subtle text-fg-muted group-hover:text-fg">
                        {item.icon}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2">
                          <span className="shrink-0 whitespace-nowrap text-[13px] font-medium text-fg">{item.label}</span>
                          <span className="min-w-0 truncate text-xs text-fg-faint">{item.desc}</span>
                        </div>
                      </div>
                      {badge ? (
                        <span className="shrink-0 rounded-full bg-amber-bg px-1.5 py-0.5 text-[10px] font-medium text-amber">
                          {badge > 99 ? "99+" : badge}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : (
            FEATURES.map((item) => (
              <div
                key={item.id}
                className={activeTab === item.id ? "h-full min-h-0" : "hidden"}
                aria-hidden={activeTab !== item.id}
              >
                {visited.has(item.id) ? panes[item.id] : null}
              </div>
            ))
          )}
        </div>
      </aside>
    </>
  );
}
