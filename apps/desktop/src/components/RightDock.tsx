import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ArrowLeft, Check, Eye, FolderOpen, GitCompareArrows,
  Globe, ListTodo, Maximize2, Minimize2, PanelRightClose, PanelRightOpen, Plus, Search, Terminal, X
} from "lucide-react";
import { DOCK_DEFAULT_WIDTH, DOCK_MIN_WIDTH, dockLayout, TAB_STRIP_MIN_WIDTH, TAB_STRIP_TIGHT_WIDTH } from "../lib/dock-layout";
import { useI18n } from "../lib/i18n";
import { useShell, type DockTab } from "../store/shell";

interface RightDockProps {
  layout: ReturnType<typeof dockLayout>;
  hasTask: boolean;
  summaryPane: React.ReactNode;
  filesPane: React.ReactNode;
  previewPane?: React.ReactNode;
  browserPane: React.ReactNode;
  changesPane: React.ReactNode;
  terminalPane: React.ReactNode;
  gitPane: React.ReactNode;
  worktreesPane: React.ReactNode;
  filesBadge?: number;
  previewBadge?: number;
  changesBadge?: number;
  onQuickOpenFile?: () => void;
  /** 原生浏览器 webview 需要避让添加工具的浮层。 */
  onMenuOpenChange?: (open: boolean) => void;
}

const FEATURES = [
  { id: "changes", label: "变更", desc: "审阅改动、提交记录与分支", icon: GitCompareArrows },
  { id: "files", label: "文件", desc: "浏览、查找和编辑项目文件", icon: FolderOpen },
  { id: "preview", label: "预览", desc: "浏览 Markdown 文档与交互原型", icon: Eye },
  { id: "terminal", label: "终端", desc: "保留当前命令行会话", icon: Terminal },
  { id: "browser", label: "浏览器", desc: "打开网页、验证本地预览", icon: Globe },
  { id: "summary", label: "任务详情", desc: "查看执行进度、待办和关联文件", icon: ListTodo }
] as const satisfies readonly { id: DockTab; label: string; desc: string; icon: typeof Globe }[];
const FEATURE_BY_ID = Object.fromEntries(FEATURES.map((item) => [item.id, item])) as Record<DockTab, typeof FEATURES[number]>;
const ICON_BTN = "oc-button oc-button--icon oc-button--compact h-8 w-8 shrink-0";
const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.userAgent);

function Badge({ count }: { count?: number }) {
  if (!count) return null;
  return <span className="min-w-4 shrink-0 rounded-full bg-active px-1 text-center text-[10px] leading-4 font-medium text-fg-muted">{count > 99 ? "99+" : count}</span>;
}

export function DesktopToolbar(
  props: ({ project?: string; title: string } | { children: React.ReactNode }) & { actions?: React.ReactNode }
) {
  const task = "children" in props;
  const dockOpen = useShell(s => s.dockOpen);
  const en = useI18n().lang === "en";
  const details = task ? (en ? "Task details" : "任务详情") : (en ? "Tools" : "工作面板");
  const markOpener = (target: HTMLElement) => {
    if (dockOpen) return;
    document.querySelectorAll<HTMLElement>("[data-tools-opener]").forEach((node) => delete node.dataset.toolsOpener);
    target.dataset.toolsOpener = "true";
  };
  return <header className={task ? "oc-toolbar oc-thread" : "oc-toolbar"} data-thread-header={task || undefined} data-tauri-drag-region data-tools-primary>
    {task ? props.children : <div className="oc-crumb" data-tauri-drag-region>
      {props.project && <><FolderOpen size={15} /><span title={props.project}>{props.project}</span>
        <span aria-hidden className="text-fg-faint">/</span></>}
      <strong title={props.title}>{props.title}</strong>
    </div>}
    {props.actions}
    <button type="button" className="oc-button oc-button--icon" style={dockOpen ? { display: "none" } : undefined} title={details} aria-label={details}
      aria-controls="right-tools-dock" aria-expanded={dockOpen}
      onClick={(e) => {
        markOpener(e.currentTarget);
        const shell = useShell.getState();
        const previous = shell.dockTab === "summary" && !task
          ? shell.dockTabs.slice().reverse().find(id => id !== "summary")
          : shell.dockTab;
        shell.openDockTab(previous ?? (task ? "summary" : "files"), true);
      }}>
      <PanelRightOpen size={17} aria-hidden />
    </button>
  </header>;
}

export function RightDock(props: RightDockProps) {
  const { layout, onMenuOpenChange } = props;
  const open = useShell((state) => state.dockOpen);
  const allTabs = useShell((state) => state.dockTabs);
  const selectedTab = useShell((state) => state.dockTab);
  const tabs = props.hasTask ? allTabs : allTabs.filter(id => id !== "summary");
  const active = selectedTab === "summary" && !props.hasTask ? tabs[tabs.length - 1] ?? null : selectedTab;
  const features = FEATURES.filter(feature => feature.id !== "summary" || props.hasTask);
  const openTab = useShell((state) => state.openDockTab);
  const closeTab = useShell((state) => state.closeDockTab);
  const setOpen = useShell((state) => state.setDockOpen);
  const setWidth = useShell((state) => state.setDockWidth);
  const toggleMaximized = useShell((state) => state.toggleDockMaximized);
  const stripLimit = useShell((state) => state.dockTabStripLimit);
  const setStripLimit = useShell((state) => state.setDockTabStripLimit);
  const changesPage = useShell(state => state.changesPage);
  const management = active === "changes" && changesPage !== "review";
  const [visitedPages, setVisitedPages] = useState(() => new Set([changesPage]));
  useEffect(() => {
    if (!allTabs.includes("changes")) setVisitedPages(prev => prev.size ? new Set() : prev);
    else if (open && active === "changes") {
      setVisitedPages(prev => prev.has(changesPage) ? prev : new Set([...prev, changesPage]));
    }
  }, [open, active, allTabs, changesPage]);
  const [visited, setVisited] = useState<Set<DockTab>>(() => new Set(open && active ? [active] : []));
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const tabList = useRef<HTMLDivElement>(null);
  const stripSlot = useRef<HTMLDivElement>(null);
  const [stripAvailable, setStripAvailable] = useState(Math.max(0, layout.width - 140));
  const naturalWidth = tabs.reduce((w, id) => w + (id === "summary" ? 139 : 114), 0);
  const stripRendered = Math.min(stripLimit ?? naturalWidth, Math.max(0, stripAvailable - 9));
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
    const header = el.parentElement!;
    const measure = () => setStripAvailable(Math.max(0, header.clientWidth - (layout.focused && layout.narrow ? 96 : layout.focused ? 132 : 132)));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(header);
    return () => observer.disconnect();
  }, [open, tabs.length, layout.focused, layout.narrow, management]);
  const tabRefs = useRef<Partial<Record<DockTab, HTMLButtonElement | null>>>({});
  const drag = useRef<{ startX: number; startWidth: number; liveWidth: number } | null>(null);
  const returnFocus = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    onMenuOpenChange?.(open && menuOpen);
  }, [open, menuOpen, onMenuOpenChange]);
  useEffect(() => {
    if (!open || management) setMenuOpen(false);
    // Collapse and tab switches keep live panes; an explicitly closed tab must release them.
    setVisited((previous) => {
      const next = new Set([...previous].filter(id => allTabs.includes(id)));
      if (open && active) next.add(active);
      return next.size === previous.size && [...next].every(id => previous.has(id)) ? previous : next;
    });
  }, [open, active, allTabs, management]);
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
  }, [open, active, layout.width, stripRendered, tabs.length]);
  useEffect(() => {
    if (!menuOpen) return;
    menuRef.current?.querySelector<HTMLButtonElement>("button[data-tool-menu]")?.focus();
    const closeOutside = (e: Event) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    const closeOnEscape = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        setMenuOpen(false);
        menuButton.current?.focus();
      }
    };
    document.addEventListener("focusin", closeOutside);
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("keydown", closeOnEscape);
    return () => {
      document.removeEventListener("focusin", closeOutside);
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
    openTab(id, true);
    if (focus) requestAnimationFrame(() => tabRefs.current[id]?.focus());
  };
  const remove = (id: DockTab) => {
    closeTab(id);
    const current = useShell.getState();
    const next = !props.hasTask && current.dockTab === "summary"
      ? current.dockTabs.filter(id => id !== "summary").pop() : current.dockTab;
    if (!next) {
      collapse();
      return;
    }
    if (next !== current.dockTab) openTab(next);
    requestAnimationFrame(() => (next ? tabRefs.current[next] : menuButton.current)?.focus());
  };
  const setRenderedWidth = (candidate: number, persist = false) =>
    setWidth(Math.max(DOCK_MIN_WIDTH, Math.min(candidate, layout.maxWidth)), persist);
  const finishDrag = () => {
    const current = drag.current;
    drag.current = null;
    if (current && current.startWidth !== current.liveWidth) setRenderedWidth(current.liveWidth, true);
  };
  const badgeOf = (id: DockTab) =>
    id === "files" ? props.filesBadge : id === "preview" ? props.previewBadge : id === "changes" ? props.changesBadge : undefined;
  const panes: Record<DockTab, React.ReactNode> = {
    summary: props.summaryPane, files: props.filesPane, preview: props.previewPane, browser: props.browserPane,
    changes: (["review", "git", "worktrees"] as const).map(page =>
      (visitedPages.has(page) || changesPage === page) && (
        <div key={page} data-changes-page={page} hidden={changesPage !== page}
          className={changesPage === page ? "flex h-full min-h-0 flex-col" : "hidden"}>
          <div className="min-h-0 flex-1">{page === "review" ? props.changesPane : page === "git" ? props.gitPane : props.worktreesPane}</div>
        </div>
      )),
    terminal: props.terminalPane, git: null, worktrees: null
  };

  return (
    <>
      {open && !layout.focused && <div role="separator" aria-orientation="vertical" aria-label="工作面板宽度"
        aria-valuenow={layout.width} aria-valuemin={DOCK_MIN_WIDTH} aria-valuemax={layout.maxWidth} tabIndex={0}
        className="group relative w-[5px] shrink-0 touch-none cursor-col-resize outline-none before:absolute before:inset-y-0 before:left-1/2 before:w-px before:bg-transparent hover:before:w-[2px] hover:before:bg-line-strong focus-visible:before:w-[2px] focus-visible:before:bg-accent"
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
        <header className="oc-tool-header flex shrink-0 items-center gap-1" data-tauri-drag-region>
          {management && <>
            <button type="button" className="oc-button oc-button--compact gap-2 px-2 text-[13px]"
              onClick={() => useShell.getState().returnFromGit()} aria-label="返回变更"><ArrowLeft size={15} />变更</button>
            <span className="px-1 text-fg-faint">›</span>
            <strong id="dock-management-title" className="min-w-0 truncate pl-1.5 text-[13px] font-semibold">{changesPage === "git" ? "工作树与分支" : "并行任务"}</strong>
          </>}
          {!management && <>
          {layout.focused && <button type="button" className={ICON_BTN} title="返回对话" aria-label="返回对话" onClick={collapse}><ArrowLeft size={15} /></button>}
          {tabs.length > 0 ? (
            <div ref={stripSlot} className="flex min-w-0 items-center" style={{width: (stripLimit ?? naturalWidth) + 9}}>
              <div ref={tabList} role="tablist" aria-label="工作面板标签" data-compact={compactTabs}
                style={{ width: stripRendered }}
                className="no-scrollbar flex min-w-0 shrink-0 items-center gap-1 overflow-x-auto px-0.5 py-0.5">
              {tabs.map((id, index) => {
                const { icon: Icon, label } = FEATURE_BY_ID[id];
                const selected = active === id;
                return <div key={id} role="presentation" data-selected={selected}
                  className={`oc-tool-tab group flex flex-none items-center rounded-lg pr-0.5 ${selected ? "bg-active" : "hover:bg-hover"}`}>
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
                    {(!compactTabs || selected) && <span className="min-w-0 truncate">{label}</span>}
                    {(!compactTabs || selected) && <Badge count={badgeOf(id)} />}
                  </button>
                  <button type="button" title={`关闭 ${label}`} aria-label={`关闭 ${label}`}
                    className="oc-tool-tab-close oc-button oc-button--icon oc-button--compact h-6 min-h-6 w-5 shrink-0 focus-visible:outline-offset-[-2px]!"
                    onClick={() => remove(id)}><X size={11} /></button>
                </div>;
              })}
              </div>
              <div role="separator" aria-label="顶部标签栏长度" aria-orientation="vertical"
                aria-valuemin={Math.min(TAB_STRIP_MIN_WIDTH, stripRendered)} aria-valuemax={Math.max(stripRendered, stripAvailable - 9)}
                aria-valuenow={stripRendered} tabIndex={0}
                title="拖动调整顶部标签栏长度，双击展开至可用宽度"
                className="relative h-7 w-[9px] shrink-0 touch-none cursor-col-resize rounded focus-visible:outline-none before:absolute before:inset-y-1 before:left-[3px] before:w-[2px] before:rounded-full before:bg-transparent hover:before:bg-accent focus-visible:before:bg-accent"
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
          <div ref={menuRef} className="relative shrink-0">
            <button ref={menuButton} type="button" className={`${ICON_BTN} ${menuOpen ? "bg-active text-fg" : ""}`}
              title="添加页面" aria-label="添加页面" aria-expanded={menuOpen} aria-controls="dock-tool-menu"
              onClick={() => setMenuOpen((prev) => !prev)}>
              <Plus size={16} />
            </button>
            {menuOpen && (
              <div id="dock-tool-menu" role="group" aria-label="添加页面" className="oc-popover absolute top-full z-[70] mt-1.5 max-h-[calc(100vh-80px)] w-[218px] overflow-y-auto p-1.5"
                style={{ left: Math.min(0, (menuRef.current?.closest("header")?.getBoundingClientRect().right ?? 0) -
                  (menuRef.current?.getBoundingClientRect().left ?? 0) - 228) }}
                onKeyDown={e => {
                  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
                  e.preventDefault();
                  const items = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>("button[data-tool-menu]"));
                  const index = items.indexOf(e.target as HTMLButtonElement);
                  const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1
                    : (index + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
                  items[next]?.focus();
                }}>
                {features.map(({ id, label, icon: Icon, desc }) => (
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
          </>}
          <div className="flex-1" data-tauri-drag-region />
          {!layout.narrow && (
            <button type="button" className={ICON_BTN} title={layout.focused ? "恢复分栏视图" : "最大化工作面板"}
              aria-label={layout.focused ? "恢复分栏视图" : "最大化工作面板"} onClick={toggleMaximized}>
              {layout.focused ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
            </button>
          )}
          {(!layout.focused || management) && <button type="button" className={ICON_BTN} title="收起右侧工作面板" aria-label="收起右侧工作面板" onClick={collapse}>
            <PanelRightClose size={15} />
          </button>}
        </header>

        <div className="relative min-h-0 flex-1 bg-surface">
          {!active && <section className="mx-auto h-full max-w-sm overflow-y-auto p-3" aria-label="工具启动台">
            {features.map(({ id, icon: Icon, label, desc }) => (
              <button key={id} type="button" title={desc} onClick={() => select(id, true)}
                className="oc-button flex w-full items-center justify-start gap-3 px-3 py-2.5 text-left text-[13px]">
                <Icon size={15} aria-hidden />
                <span className="flex-1">{label}</span>
                <Badge count={badgeOf(id)} />
              </button>
            ))}
          </section>}
          {FEATURES.map(({ id }) => (
            <div key={id} role="tabpanel" id={`dock-pane-${id}`} aria-labelledby={management ? id === active ? "dock-management-title" : undefined : tabs.includes(id) ? `dock-tab-${id}` : undefined}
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
