import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ArrowLeft, ArrowLeftFromLine, ArrowRightFromLine, ArrowUpRight, Check, FolderGit2, FolderOpen, GitBranch, GitCompareArrows, GitPullRequest,
  Globe, ListTodo, Maximize2, Minimize2, PanelRightClose, PanelRightOpen, Plus, Search, Terminal, X
} from "lucide-react";
import { DOCK_DEFAULT_WIDTH, DOCK_MIN_WIDTH, dockLayout, TAB_STRIP_MIN_WIDTH, TAB_STRIP_TIGHT_WIDTH } from "../lib/dock-layout";
import { useI18n } from "../lib/i18n";
import { bindingOf, formatKeys, subscribeShortcuts } from "../lib/shortcuts";
import { useShell, type DockTab } from "../store/shell";

interface RightDockProps {
  layout: ReturnType<typeof dockLayout>;
  projectLabel?: string;
  summaryPane: React.ReactNode;
  filesPane: React.ReactNode;
  browserPane: React.ReactNode;
  changesPane: React.ReactNode;
  terminalPane: React.ReactNode;
  gitPane: React.ReactNode;
  worktreesPane: React.ReactNode;
  filesBadge?: number;
  changesBadge?: number;
  onQuickOpenFile?: () => void;
  /** 原生浏览器 webview 需要避让添加工具的浮层。 */
  onMenuOpenChange?: (open: boolean) => void;
}

const FEATURES = [
  { id: "browser", label: "浏览器", desc: "打开网页、验证本地预览", icon: Globe, group: "workspace" },
  { id: "changes", label: "代码审查", desc: "检查工作区或任务工作树的差异", icon: GitCompareArrows, group: "workspace" },
  { id: "files", label: "文件", desc: "浏览、查找和编辑项目文件", icon: FolderOpen, group: "workspace" },
  { id: "terminal", label: "终端", desc: "保留当前命令行会话", icon: Terminal, group: "workspace" },
  { id: "summary", label: "任务摘要", desc: "查看执行进度、待办和关联文件", icon: ListTodo, group: "task" },
  { id: "git", label: "Git", desc: "管理提交、推送和 Pull Request", icon: GitPullRequest, group: "task" },
  { id: "worktrees", label: "工作树", desc: "管理分支和并行任务", icon: FolderGit2, group: "task" }
] as const satisfies readonly { id: DockTab; label: string; desc: string; icon: typeof Globe; group: string }[];
const FEATURE_BY_ID = Object.fromEntries(FEATURES.map((item) => [item.id, item])) as Record<DockTab, typeof FEATURES[number]>;
const ICON_BTN = "oc-button oc-button--icon oc-button--compact h-8 w-8 shrink-0";
const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.userAgent);

function Badge({ count }: { count?: number }) {
  if (!count) return null;
  return <span className="min-w-4 shrink-0 rounded-full bg-amber-bg px-1 text-center text-[10px] leading-4 font-medium text-amber">{count > 99 ? "99+" : count}</span>;
}

const quickTools = ["files", "changes", "terminal", "browser", "git", "worktrees"] as const;
const english = { files: "Files", changes: "Changes", terminal: "Terminal", browser: "Browser", git: "Git", worktrees: "Worktrees" };

export function DesktopToolbar({ project, title, branch, task, files, changes, onSearch }: {
  project?: string; title: string; branch?: string | null; task: boolean; files: number; changes: number; onSearch?: () => void;
}) {
  const dockOpen = useShell(s => s.dockOpen);
  const dockTab = useShell(s => s.dockTab);
  const toggleDock = useShell(s => s.toggleDock);
  const en = useI18n().lang === "en";
  const searchKey = React.useSyncExternalStore(
    subscribeShortcuts,
    () => formatKeys(bindingOf("app.search")),
    () => ""
  );
  const details = task ? (en ? "Task details" : "任务详情") : (en ? "Tools" : "工作面板");
  const markOpener = (target: HTMLElement) => {
    if (dockOpen) return;
    document.querySelectorAll<HTMLElement>("[data-tools-opener]").forEach((node) => delete node.dataset.toolsOpener);
    target.dataset.toolsOpener = "true";
  };
  return <header className="oc-toolbar" data-tauri-drag-region data-tools-primary>
    <div className="oc-crumb" data-tauri-drag-region>
      {project && <><FolderOpen size={15} /><span title={project}>{project}</span><span aria-hidden className="text-fg-faint">/</span></>}
      <strong title={title}>{title}</strong>
      {branch && <span className="oc-branch-pill" title={branch}><GitBranch size={11} aria-hidden /><span className="truncate">{branch}</span></span>}
    </div>
    {onSearch && (
      <button type="button" className="oc-cmd-trigger" onClick={onSearch}
        title={en ? `Search tasks, files or commands ${searchKey}` : `搜索任务、文件或命令 ${searchKey}`}
        aria-label={en ? "Search tasks, files or commands" : "搜索任务、文件或命令"}>
        <Search size={13} aria-hidden className="shrink-0 text-fg-faint" />
        <span className="min-w-0 flex-1 truncate text-left">{en ? "Search tasks, files, or bots…" : "搜索任务、文件或召唤 Bot…"}</span>
        {searchKey && <kbd className="oc-cmd-kbd">{searchKey}</kbd>}
      </button>
    )}
    <div className="oc-toolbar-actions">
      {quickTools.map(tab => {
        const { icon: Icon, label } = FEATURE_BY_ID[tab];
        const name = en ? english[tab] : label;
        const count = tab === "files" ? files : tab === "changes" ? changes : 0;
        return <button type="button" key={tab} title={name} aria-label={name} aria-controls="right-tools-dock"
          aria-pressed={dockOpen && dockTab === tab} className="oc-button oc-button--icon relative"
          onClick={(e) => { markOpener(e.currentTarget); toggleDock(tab); }}>
          <Icon size={16} />
          {count > 0 && <span className="oc-count absolute -top-1 -right-1">{count}</span>}
        </button>;
      })}
      <button type="button" className="oc-button oc-button--icon ml-3" title={details} aria-label={details}
        aria-expanded={dockOpen} aria-controls="right-tools-dock" aria-pressed={dockOpen && (!task || dockTab === "summary")}
        onClick={(e) => { markOpener(e.currentTarget); toggleDock(task ? "summary" : undefined); }}>
        {dockOpen ? <PanelRightClose size={16} /> : <PanelRightOpen size={16} />}
      </button>
    </div>
  </header>;
}

/** Compact opener for standalone views. */
export function DockToolsButton() {
  const open = useShell((s) => s.dockOpen);
  const setOpen = useShell((s) => s.setDockOpen);
  return (
    <button type="button" className={ICON_BTN} style={open ? { display: "none" } : undefined}
      aria-controls="right-tools-dock" aria-expanded={open}
      aria-label="打开右侧工作面板" title="打开右侧工作面板"
      onClick={(e) => {
        document.querySelectorAll<HTMLElement>("[data-tools-opener]").forEach(node => delete node.dataset.toolsOpener);
        e.currentTarget.dataset.toolsOpener = "true";
        setOpen(true);
      }}>
      <PanelRightOpen size={15} aria-hidden />
    </button>
  );
}

export function RightDock(props: RightDockProps) {
  const { layout, onMenuOpenChange } = props;
  const open = useShell((state) => state.dockOpen);
  const tabs = useShell((state) => state.dockTabs);
  const active = useShell((state) => state.dockTab);
  const openTab = useShell((state) => state.openDockTab);
  const closeTab = useShell((state) => state.closeDockTab);
  const setOpen = useShell((state) => state.setDockOpen);
  const setWidth = useShell((state) => state.setDockWidth);
  const toggleMaximized = useShell((state) => state.toggleDockMaximized);
  const stripLimit = useShell((state) => state.dockTabStripLimit);
  const setStripLimit = useShell((state) => state.setDockTabStripLimit);
  const toggleStrip = useShell((state) => state.toggleDockTabStrip);
  const [visited, setVisited] = useState<Set<DockTab>>(() => new Set(open && active ? [active] : []));
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const tabList = useRef<HTMLDivElement>(null);
  const stripSlot = useRef<HTMLDivElement>(null);
  const [stripAvailable, setStripAvailable] = useState(Math.max(0, layout.width - 168));
  const stripRendered = Math.min(stripLimit ?? Infinity, Math.max(0, stripAvailable - 9));
  const compactTabs = (stripLimit !== null && stripLimit <= TAB_STRIP_TIGHT_WIDTH) || stripRendered / Math.max(1, tabs.length) < 82;
  const stripDrag = useRef<{ startX: number; initial: number; width: number } | null>(null);
  const setRenderedStrip = (width: number, persist = false) => {
    if (width >= stripAvailable - 9) setStripLimit(null, persist);
    else setStripLimit(Math.max(TAB_STRIP_MIN_WIDTH, width), persist);
  };
  const finishStripDrag = () => {
    const state = stripDrag.current;
    stripDrag.current = null;
    if (state && state.width !== state.initial) setRenderedStrip(state.width, true);
  };
  useLayoutEffect(() => {
    const el = stripSlot.current;
    if (!el || !open || !tabs.length) return;
    const measure = () => setStripAvailable(el.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [open, tabs.length]);
  const tabRefs = useRef<Partial<Record<DockTab, HTMLButtonElement | null>>>({});
  const drag = useRef<{ startX: number; startWidth: number; liveWidth: number } | null>(null);
  const returnFocus = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    onMenuOpenChange?.(open && menuOpen);
  }, [open, menuOpen, onMenuOpenChange]);
  useEffect(() => {
    if (!open) setMenuOpen(false);
    // Collapse and tab switches keep live panes; an explicitly closed tab must release them.
    setVisited((previous) => {
      const next = new Set([...previous].filter(id => tabs.includes(id)));
      if (open && active) next.add(active);
      return next.size === previous.size && [...next].every(id => previous.has(id)) ? previous : next;
    });
  }, [open, active, tabs]);
  useLayoutEffect(() => {
    if (open && active) {
      const list = tabList.current;
      const chip = tabRefs.current[active]?.parentElement;
      if (list && chip) {
        const bounds = list.getBoundingClientRect();
        const target = chip.getBoundingClientRect();
        if (target.left < bounds.left) list.scrollLeft -= bounds.left - target.left;
        else if (target.right > bounds.right) list.scrollLeft += target.right - bounds.right;
      }
    }
  }, [open, active, layout.width, stripRendered]);
  useEffect(() => {
    if (!menuOpen) return;
    menuRef.current?.querySelector<HTMLButtonElement>("button[data-tool-menu]")?.focus();
    const closeOutside = (e: PointerEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    const closeOnEscape = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        setMenuOpen(false);
        menuButton.current?.focus();
      }
    };
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("keydown", closeOnEscape);
    };
  }, [menuOpen]);

  /** Focus is moved only for keyboard actions or when a hidden primary view owned focus. */
  useLayoutEffect(() => {
    if (!open) return;
    const current = document.activeElement;
    const opener = document.querySelector<HTMLElement>("[data-tools-opener]");
    if (opener) delete opener.dataset.toolsOpener;
    if (opener || (current instanceof HTMLElement && current.closest("[data-tools-primary]"))) {
      returnFocus.current = opener ?? current as HTMLElement;
      if (opener || (layout.focused && !current?.closest("#right-tools-dock"))) (active ? tabRefs.current[active] : menuButton.current)?.focus();
    }
  }, [open, layout.focused, active]);
  const collapse = () => {
    setOpen(false);
    const previous = returnFocus.current;
    returnFocus.current = null;
    requestAnimationFrame(() => {
      const opener = previous?.isConnected && previous.getClientRects().length
        ? previous : Array.from(document.querySelectorAll<HTMLElement>('[data-tools-primary] [aria-controls="right-tools-dock"]')).find(node => node.getClientRects().length);
      opener?.focus();
    });
  };
  const select = (id: DockTab, focus = false) => {
    openTab(id);
    if (focus) requestAnimationFrame(() => tabRefs.current[id]?.focus());
  };
  const remove = (id: DockTab) => {
    closeTab(id);
    const next = useShell.getState().dockTab;
    requestAnimationFrame(() => (next ? tabRefs.current[next] : menuButton.current)?.focus());
  };
  const setRenderedWidth = (candidate: number, persist = false) =>
    setWidth(Math.max(DOCK_MIN_WIDTH, Math.min(candidate, layout.maxWidth)), persist);
  const finishDrag = () => {
    const current = drag.current;
    drag.current = null;
    if (current && current.startWidth !== current.liveWidth) setRenderedWidth(current.liveWidth, true);
  };
  const badgeOf = (id: DockTab) => id === "files" ? props.filesBadge : id === "changes" ? props.changesBadge : undefined;
  const panes: Record<DockTab, React.ReactNode> = {
    summary: props.summaryPane, files: props.filesPane, browser: props.browserPane,
    changes: props.changesPane, terminal: props.terminalPane, git: props.gitPane, worktrees: props.worktreesPane
  };

  return (
    <>
      {open && !layout.focused && <div role="separator" aria-orientation="vertical" aria-label="工作面板宽度"
        aria-valuenow={layout.width} aria-valuemin={DOCK_MIN_WIDTH} aria-valuemax={layout.maxWidth} tabIndex={0}
        className="group relative w-[5px] shrink-0 touch-none cursor-col-resize outline-none before:absolute before:inset-y-0 before:left-1/2 before:w-px before:bg-line hover:before:w-[2px] hover:before:bg-line-strong focus-visible:before:w-[2px] focus-visible:before:bg-accent"
        title="拖动调整分栏宽度，双击恢复默认"
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          drag.current = { startX: e.clientX, startWidth: layout.width, liveWidth: layout.width };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerMove={(e) => {
          const current = drag.current;
          if (!current) return;
          current.liveWidth = current.startWidth + current.startX - e.clientX;
          setRenderedWidth(current.liveWidth);
        }}
        onLostPointerCapture={finishDrag}
        onPointerUp={finishDrag}
        onPointerCancel={finishDrag}
        onDoubleClick={() => setWidth(DOCK_DEFAULT_WIDTH, true)}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
            e.preventDefault();
            setRenderedWidth(layout.width + (e.key === "ArrowLeft" ? 24 : -24), true);
          }
        }} />}
      <aside id="right-tools-dock" data-titlebar-inset="pane" data-tauri-drag-region
        aria-label="右侧工作面板" data-dock-mode={layout.focused ? "focused" : "split"}
        className={`${open ? "flex" : "hidden"} ${layout.focused ? "flex-1" : "shrink-0"} h-full min-h-0 min-w-0 flex-col bg-surface`}
        style={open && !layout.focused ? { width: layout.width } : undefined}>
        <header className="flex h-[48px] shrink-0 items-center gap-1 border-b border-line px-2.5">
          {layout.focused && <button type="button" className={ICON_BTN} title="返回对话" aria-label="返回对话" onClick={collapse}><ArrowLeft size={15} /></button>}
          {tabs.length > 0 ? (
            <div ref={stripSlot} className="flex min-w-0 flex-1 items-center">
              <div ref={tabList} role="tablist" aria-label="工作面板标签" data-compact={compactTabs}
                style={{ width: stripRendered }}
                className="no-scrollbar flex min-w-0 shrink-0 items-center gap-1 overflow-x-auto px-0.5 py-0.5">
              {tabs.map((id, index) => {
                const { icon: Icon, label } = FEATURE_BY_ID[id];
                const selected = active === id;
                return <div key={id} role="presentation" style={{ flex: selected ? "1.25 0 0%" : "1 0 0%" }}
                  className={`group flex items-center rounded-md pr-0.5 ${compactTabs ? "min-w-[46px]" : "min-w-[72px]"} ${selected ? "bg-active" : "hover:bg-hover"}`}>
                  <button ref={(node) => { tabRefs.current[id] = node; }} type="button" role="tab" id={`dock-tab-${id}`}
                    aria-label={label} title={label} aria-selected={selected} aria-controls={`dock-pane-${id}`} tabIndex={selected ? 0 : -1}
                    className={`oc-button oc-button--compact flex h-7 min-w-0 flex-1 items-center justify-start gap-1.5 rounded-md pl-2 pr-1 text-xs whitespace-nowrap focus-visible:outline-offset-[-2px]! ${selected ? "font-medium text-fg" : "text-fg-muted"}`}
                    onClick={() => select(id)}
                    onKeyDown={(e) => {
                      const next = e.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length :
                        e.key === "ArrowRight" ? (index + 1) % tabs.length : e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : -1;
                      if (next >= 0) { e.preventDefault(); select(tabs[next], true); }
                      else if (e.key === "Delete") { e.preventDefault(); remove(id); }
                    }}>
                    <Icon size={13} aria-hidden className="shrink-0" />
                    {!compactTabs && <span className="min-w-0 truncate">{label}</span>}
                    {!compactTabs && <Badge count={badgeOf(id)} />}
                  </button>
                  <button type="button" title={`关闭 ${label}`} aria-label={`关闭 ${label}`}
                    className="oc-button oc-button--icon oc-button--compact h-6 min-h-6 w-5 shrink-0 focus-visible:outline-offset-[-2px]!"
                    onClick={() => remove(id)}><X size={11} /></button>
                </div>;
              })}
              </div>
              <div role="separator" aria-label="顶部标签栏长度" aria-orientation="vertical"
                aria-valuemin={Math.min(TAB_STRIP_MIN_WIDTH, stripRendered)} aria-valuemax={Math.max(stripRendered, stripAvailable - 9)}
                aria-valuenow={stripRendered} tabIndex={0}
                title="拖动调整顶部标签栏长度，双击展开至可用宽度"
                className="relative h-7 w-[9px] shrink-0 touch-none cursor-col-resize rounded focus-visible:outline-none before:absolute before:inset-y-1 before:left-[3px] before:w-[2px] before:rounded-full before:bg-line-strong hover:before:bg-accent focus-visible:before:bg-accent"
                onPointerDown={(e) => {
                  if (e.button !== 0) return;
                  stripDrag.current = { startX: e.clientX, initial: stripRendered, width: stripRendered };
                  e.currentTarget.setPointerCapture(e.pointerId);
                }}
                onPointerMove={(e) => {
                  const current = stripDrag.current;
                  if (!current) return;
                  current.width = current.initial + e.clientX - current.startX;
                  setRenderedStrip(current.width);
                }}
                onLostPointerCapture={finishStripDrag} onPointerUp={finishStripDrag} onPointerCancel={finishStripDrag}
                onDoubleClick={() => setStripLimit(null, true)}
                onKeyDown={(e) => {
                  if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) {
                    e.preventDefault();
                    if (e.key === "End") setStripLimit(null, true);
                    else if (e.key === "Home") setStripLimit(TAB_STRIP_MIN_WIDTH, true);
                    else setRenderedStrip(stripRendered + (e.key === "ArrowLeft" ? -24 : 24), true);
                  }
                }} />
            </div>
          ) : (
            <div className="flex min-w-0 flex-1 items-center gap-2 pl-1 text-[13px] font-semibold text-fg">
              <span className="truncate">工具面板</span>
            </div>
          )}
          {tabs.length > 0 && (
            <button type="button" className={ICON_BTN}
              aria-label={stripLimit === null ? "缩短顶部标签栏" : "展开顶部标签栏"}
              title={stripLimit === null ? "缩短顶部标签栏" : "展开顶部标签栏"}
              onClick={toggleStrip}>{stripLimit === null ? <ArrowLeftFromLine size={14} /> : <ArrowRightFromLine size={14} />}</button>
          )}
          <div ref={menuRef} className="relative shrink-0">
            <button ref={menuButton} type="button" className={`${ICON_BTN} ${menuOpen ? "bg-active text-fg" : ""}`}
              title="添加功能标签" aria-label="添加功能标签" aria-expanded={menuOpen} aria-controls="dock-tool-menu"
              onClick={() => setMenuOpen((prev) => !prev)}>
              <Plus size={16} />
            </button>
            {menuOpen && (
              <div id="dock-tool-menu" role="group" aria-label="所有工具" className="oc-popover absolute right-0 top-full z-[70] mt-1.5 max-h-[calc(100vh-98px)] w-56 overflow-y-auto p-1.5">
                <div className="px-2 pt-1.5 pb-1 text-[11px] text-fg-muted">所有工具</div>
                {FEATURES.map(({ id, label, icon: Icon, desc }) => (
                  <button data-tool-menu type="button" key={id} title={desc}
                    className="oc-button flex w-full items-center justify-start gap-2 px-2.5 py-2 text-left text-xs"
                    onClick={() => { setMenuOpen(false); select(id, true); }}>
                    <Icon size={14} className="shrink-0 text-fg-muted" aria-hidden />
                    <span className="flex-1">{label}</span>
                    <Badge count={badgeOf(id)} />
                    {tabs.includes(id) && <Check size={13} className="text-fg-faint" aria-hidden />}
                  </button>
                ))}
                {props.onQuickOpenFile && <div className="mt-1 border-t border-line pt-1">
                  <button data-tool-menu type="button" className="oc-button flex w-full items-center justify-start gap-2 px-2.5 py-2 text-left text-xs"
                    onClick={() => { setMenuOpen(false); props.onQuickOpenFile?.(); }}>
                    <Search size={14} className="text-fg-muted" /><span className="flex-1">快速打开文件</span>
                    <kbd className="text-[10px] text-fg-faint">{IS_MAC ? "⌘P" : "Ctrl+P"}</kbd>
                  </button>
                </div>}
              </div>
            )}
          </div>
          {!layout.narrow && <button type="button" className={ICON_BTN}
            title={layout.focused ? "恢复分栏视图" : "最大化工作面板"} aria-label={layout.focused ? "恢复分栏视图" : "最大化工作面板"}
            onClick={toggleMaximized}>{layout.focused ? <Minimize2 size={14} /> : <Maximize2 size={14} />}</button>}
          {!layout.focused && <button type="button" className={ICON_BTN} title="收起右侧工作面板" aria-label="收起右侧工作面板" onClick={collapse}>
            <PanelRightClose size={15} />
          </button>}
        </header>

        <div className="relative min-h-0 flex-1 bg-surface">
          {!active && <section className="h-full overflow-y-auto px-4 py-5 sm:px-6" aria-label="工具启动台">
            <div className="mx-auto max-w-[650px]">
              <div className="mb-5">
                <p className="m-0 text-[11px] font-medium text-fg-faint">{props.projectLabel || "工作空间"}</p>
                <h2 className="m-0 mt-1 text-base font-semibold tracking-tight text-fg">在当前对话旁打开工具</h2>
                <p className="m-0 mt-1 text-xs leading-5 text-fg-muted">标签可并排切换；收起面板不会中断终端或浏览器会话。</p>
              </div>
              {(["workspace", "task"] as const).map((group) => (
                <div key={group} className="mb-4">
                  <h3 className="mb-2 text-[11px] font-medium text-fg-faint">{group === "workspace" ? "工作空间" : "任务和版本"}</h3>
                  <div className={`grid gap-1.5 ${layout.width >= 490 ? "grid-cols-2" : "grid-cols-1"}`}>
                    {FEATURES.filter((feature) => feature.group === group).map(({ id, icon: Icon, label, desc }) => (
                      <button key={id} type="button" onClick={() => select(id, true)}
                        className="oc-button group flex min-w-0 items-center justify-start gap-2.5 rounded-lg px-2.5 py-2.5 text-left">
                        <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center text-fg-muted group-hover:text-fg">
                          <Icon size={15} aria-hidden />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block text-[13px] font-medium text-fg">{label}</span>
                          <span className="block truncate text-[11px] text-fg-muted" title={desc}>{desc}</span>
                        </span>
                        <Badge count={badgeOf(id)} />
                        <ArrowUpRight size={13} className="shrink-0 text-fg-faint" aria-hidden />
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </section>}
          {FEATURES.map(({ id }) => (
            <div key={id} role="tabpanel" id={`dock-pane-${id}`} aria-labelledby={`dock-tab-${id}`}
              className={open && active === id ? "h-full min-h-0" : "hidden"}
              hidden={!open || active !== id}>
              {tabs.includes(id) && (visited.has(id) || (open && active === id)) ? panes[id] : null}
            </div>
          ))}
        </div>
      </aside>
    </>
  );
}
