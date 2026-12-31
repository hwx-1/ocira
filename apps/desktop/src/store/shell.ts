import { create } from "zustand";
import { DOCK_DEFAULT_WIDTH, normalizeDockWidth, normalizeTabStripLimit, TAB_STRIP_TIGHT_WIDTH } from "../lib/dock-layout";

/**
 * 工作区布局：标签 + 分屏树（对齐 Orca 的 tabs / split panes）。
 * 叶子是 pane，pane 可以是终端、编辑器或变更审阅；切换标签不会卸载 pane。
 */

export type PaneKind = "terminal" | "editor" | "diff" | "browser";
export type DockTab = "summary" | "files" | "preview" | "browser" | "changes" | "terminal" | "git" | "worktrees";

/** Legacy routes stay callable, but all three occupy one persistent Changes tab. */
export function dockTabId(tab: DockTab): DockTab {
  return tab === "git" || tab === "worktrees" ? "changes" : tab;
}
export type ChangesPage = "review" | "git" | "worktrees";
export type GitDestination = { paths?: string[]; cwd?: string; action?: "commit" | "history"; taskId?: string; nonce: number };

const VALID_DOCK_TABS = new Set<DockTab>(["summary", "files", "preview", "browser", "changes", "terminal", "git", "worktrees"]);
function isDockTab(value: unknown): value is DockTab {
  return typeof value === "string" && VALID_DOCK_TABS.has(value as DockTab);
}

export interface PaneInit {
  kind?: PaneKind;
  title?: string;
  /** 终端工作目录 */
  cwd?: string;
  /** 编辑器要打开的文件（绝对路径） */
  filePath?: string;
  /** 变更审阅对应的任务 */
  taskId?: string;
  /** 内置浏览器要打开的地址 */
  url?: string;
}

export interface Pane extends PaneInit {
  id: string;
  kind: PaneKind;
  title: string;
}

export type SplitNode =
  | { type: "pane"; paneId: string }
  | { type: "split"; id: string; direction: "row" | "column"; sizes: number[]; children: SplitNode[] };

export interface Tab {
  id: string;
  title: string;
  root: SplitNode;
}

const DOCK_PREFS_KEY = "myagent.desktop.rightDock";

interface DockPrefs {
  open: boolean;
  tabs: DockTab[];
  tab: DockTab | null;
  width: number;
  maximized: boolean;
  tabStripLimit: number | null;
}

function loadDockPrefs(): DockPrefs {
  const fallback: DockPrefs = { open: false, tabs: [], tab: null, width: DOCK_DEFAULT_WIDTH, maximized: false, tabStripLimit: null };
  try {
    const raw = localStorage.getItem(DOCK_PREFS_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<Omit<DockPrefs, "tab" | "tabs">> & { tab?: unknown; tabs?: unknown };
    const tabs: DockTab[] = Array.isArray(parsed.tabs)
      ? Array.from(new Set(parsed.tabs.filter(isDockTab).map(dockTabId)))
      : isDockTab(parsed.tab)
        ? [dockTabId(parsed.tab)]
        : [];
    const tab = isDockTab(parsed.tab) && tabs.includes(dockTabId(parsed.tab))
      ? dockTabId(parsed.tab)
      : (tabs[0] ?? null);
    const width = Number(parsed.width);
    return {
      open: parsed.tab === "visual" && tabs.length === 0 ? false : typeof parsed.open === "boolean" ? parsed.open : fallback.open,
      tabs,
      tab,
      width: Number.isFinite(width) ? normalizeDockWidth(width) : fallback.width,
      maximized: Boolean(parsed.open && parsed.maximized && tab),
      tabStripLimit: normalizeTabStripLimit(parsed.tabStripLimit)
    };
  } catch {
    return fallback;
  }
}

function persistDockPrefs(state: Pick<ShellState, "dockOpen" | "dockTabs" | "dockTab" | "dockWidth" | "dockMaximized" | "dockTabStripLimit">) {
  try {
    localStorage.setItem(
      DOCK_PREFS_KEY,
      JSON.stringify({
        open: state.dockOpen,
        tabs: state.dockTabs,
        tab: state.dockTab,
        width: state.dockWidth,
        maximized: state.dockMaximized,
        tabStripLimit: state.dockTabStripLimit
      })
    );
  } catch {
    /* 隐私模式下偏好无法持久化：仅影响下次启动的布局 */
  }
}

interface ShellState {
  tabs: Tab[];
  activeTabId: string | null;
  panes: Record<string, Pane>;
  /** 当前聚焦的 pane：分屏与「在分屏中打开」以它为基准 */
  focusedPaneId: string | null;
  /** 右侧工作面板：与中央对话并排，所有功能标签在右侧多开与切换，不覆盖对话区 */
  dockOpen: boolean;
  hideTaskSummary: () => void;
  dockTabs: DockTab[];
  changesPage: ChangesPage;
  gitDestination: GitDestination | null;
  returnFromGit: () => void;
  gitWasMaximized: boolean;
  openGitPage: (destination: Omit<GitDestination, "nonce">) => void;
  dockTab: DockTab | null;
  dockWidth: number;
  dockMaximized: boolean;
  dockTabStripLimit: number | null;
  setDockTabStripLimit: (width: number | null, persist?: boolean) => void;
  toggleDockTabStrip: () => void;
  setDockOpen: (open: boolean) => void;
  openDockTab: (tab: DockTab, restorePage?: boolean) => void;
  closeDockTab: (tab: DockTab) => void;
  setDockTab: (tab: DockTab) => void;
  toggleDock: (tab?: DockTab) => void;
  setDockWidth: (width: number, persist?: boolean) => void;
  setDockMaximized: (maximized: boolean) => void;
  toggleDockMaximized: () => void;
  /** 右侧终端 / 浏览器标签：复用已有会话，没有时再创建 */
  activateKind: (kind: "terminal" | "browser", cwd?: string) => void;
  openTab: (init?: PaneInit) => string;
  /** 在当前标签的聚焦 pane 旁开一个新 pane；没有可用标签时退化为新建标签 */
  openInSplit: (init: PaneInit, direction?: "row" | "column") => string;
  closeTab: (tabId: string) => void;
  setActiveTab: (tabId: string) => void;
  setFocusedPane: (paneId: string) => void;
  splitPane: (paneId: string, direction: "row" | "column", init?: PaneInit) => void;
  closePane: (paneId: string) => void;
  setSizes: (tabId: string, splitId: string, sizes: number[]) => void;
}

let seq = 0;
const nextId = (prefix: string) => `${prefix}_${Date.now().toString(36)}_${(seq++).toString(36)}`;

const baseName = (path: string) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;

function makePane(init?: PaneInit, index = 1): Pane {
  const kind = init?.kind ?? "terminal";
  const fallback =
    kind === "editor"
      ? init?.filePath
        ? baseName(init.filePath)
        : "编辑器"
      : kind === "diff"
        ? `变更审阅${init?.taskId ? ` · ${init.taskId}` : ""}`
        : kind === "browser"
          ? "浏览器"
          : `终端 ${index}`;
  return {
    id: nextId("pane"),
    kind,
    title: init?.title ?? fallback,
    cwd: init?.cwd,
    filePath: init?.filePath,
    taskId: init?.taskId,
    url: init?.url
  };
}

/** 同一个文件 / 同一个任务的 pane 视为同一个，避免重复开 */
function sameTarget(a: Pane, init: PaneInit): boolean {
  if (a.kind !== (init.kind ?? "terminal")) return false;
  if (a.kind === "editor") return Boolean(init.filePath) && a.filePath === init.filePath;
  if (a.kind === "diff") return Boolean(init.taskId) && a.taskId === init.taskId;
  if (a.kind === "browser") return Boolean(init.url) && a.url === init.url;
  return false;
}

/** 从树里摘掉一个 pane；子树空了返回 null */
function removePane(node: SplitNode, paneId: string): SplitNode | null {
  if (node.type === "pane") return node.paneId === paneId ? null : node;
  const children: SplitNode[] = [];
  const sizes: number[] = [];
  node.children.forEach((child, i) => {
    const next = removePane(child, paneId);
    if (next) {
      children.push(next);
      sizes.push(node.sizes[i] ?? 100 / node.children.length);
    }
  });
  if (children.length === 0) return null;
  if (children.length === 1) return children[0];
  const total = sizes.reduce((sum, size) => sum + size, 0) || 1;
  return { ...node, children, sizes: sizes.map((size) => (size / total) * 100) };
}

/** 把某个 pane 换成「原 pane + 新 pane」的分割节点 */
function splitAt(node: SplitNode, paneId: string, direction: "row" | "column", newPaneId: string): SplitNode {
  if (node.type === "pane") {
    if (node.paneId !== paneId) return node;
    return {
      type: "split",
      id: nextId("split"),
      direction,
      sizes: [50, 50],
      children: [node, { type: "pane", paneId: newPaneId }]
    };
  }
  return { ...node, children: node.children.map((child) => splitAt(child, paneId, direction, newPaneId)) };
}

function setSplitSizes(node: SplitNode, splitId: string, sizes: number[]): SplitNode {
  if (node.type === "pane") return node;
  if (node.id === splitId) return { ...node, sizes };
  return { ...node, children: node.children.map((child) => setSplitSizes(child, splitId, sizes)) };
}

function paneIds(node: SplitNode): string[] {
  return node.type === "pane" ? [node.paneId] : node.children.flatMap(paneIds);
}

const initialDockPrefs = loadDockPrefs();

export const useShell = create<ShellState>((set, get) => ({
  tabs: [],
  activeTabId: null,
  panes: {},
  focusedPaneId: null,
  dockOpen: initialDockPrefs.open,
  dockTabs: initialDockPrefs.tabs,
  changesPage: "review",
  gitDestination: null,
  gitWasMaximized: false,
  openGitPage(destination) {
    const state = get();
    const gitWasMaximized = state.changesPage === "review" ? state.dockMaximized : state.gitWasMaximized;
    set({
      dockOpen: true, dockTab: "changes", changesPage: "git", dockMaximized: true, gitWasMaximized,
      dockTabs: state.dockTabs.includes("changes") ? state.dockTabs : [...state.dockTabs, "changes"],
      gitDestination: { ...destination, nonce: Date.now() }
    });
    persistDockPrefs(get());
  },
  returnFromGit() {
    const state = get();
    set({ dockTab: "changes", changesPage: "review", dockMaximized: state.gitWasMaximized, gitDestination: null });
    persistDockPrefs(get());
  },
  dockTab: initialDockPrefs.tab,
  dockWidth: initialDockPrefs.width,
  dockMaximized: initialDockPrefs.maximized,
  dockTabStripLimit: initialDockPrefs.tabStripLimit,

  setDockTabStripLimit(width, persist = false) {
    set({ dockTabStripLimit: normalizeTabStripLimit(width) });
    if (persist) persistDockPrefs(get());
  },

  toggleDockTabStrip() {
    const state = get();
    state.setDockTabStripLimit(state.dockTabStripLimit === null ? TAB_STRIP_TIGHT_WIDTH : null, true);
  },

  hideTaskSummary() {
    // The task-only tab can be restored when a task is opened again.
    if (get().dockTab === "summary") set({ dockOpen: false, dockMaximized: false });
  },
  setDockOpen(open) {
    // 关闭最大化面板时同时还原布局，避免下次打开仍然只剩右侧工作区
    set(open ? { dockOpen: true } : { dockOpen: false, dockMaximized: false });
    persistDockPrefs(get());
  },

  openDockTab(route, restorePage = false) {
    if (route === "git") { get().openGitPage({}); return; }
    const tab = dockTabId(route);
    set((state) => ({
      dockOpen: true,
      dockTabs: state.dockTabs.includes(tab) ? state.dockTabs : [...state.dockTabs, tab],
      dockTab: tab,
      ...(tab === "changes" && !(restorePage && state.dockTabs.includes(tab)) ? { changesPage: route === "worktrees" ? route : "review" as const, gitDestination: null } : {})
    }));
    persistDockPrefs(get());
  },

  closeDockTab(route) {
    const tab = dockTabId(route);
    set((state) => {
      const index = state.dockTabs.indexOf(tab);
      if (index === -1) return state;
      const nextTabs = state.dockTabs.filter((item) => item !== tab);
      const nextTab =
        state.dockTab === tab
          ? (nextTabs[Math.min(index, nextTabs.length - 1)] ?? null)
          : state.dockTab;
      return { dockTabs: nextTabs, dockTab: nextTab, dockMaximized: nextTab !== null && state.dockMaximized,
        ...(tab === "changes" ? { changesPage: "review" as const, gitDestination: null } : {}) };
    });
    persistDockPrefs(get());
  },

  setDockTab(tab) {
    get().openDockTab(tab);
  },

  toggleDock(tab) {
    const state = get();
    if (!tab) {
      const nextOpen = !state.dockOpen;
      set({ dockOpen: nextOpen, dockMaximized: nextOpen ? state.dockMaximized : false });
      persistDockPrefs(get());
      return;
    }
    if (state.dockOpen && state.dockTab === dockTabId(tab) &&
        (dockTabId(tab) !== "changes" || (tab === "changes" ? "review" : tab) === state.changesPage)) {
      set({ dockOpen: false, dockMaximized: false });
      persistDockPrefs(get());
      return;
    }
    get().openDockTab(tab);
  },

  setDockWidth(width, persist = false) {
    const next = normalizeDockWidth(width);
    set({ dockWidth: next });
    if (persist) persistDockPrefs(get());
  },

  setDockMaximized(maximized) {
    set({ dockMaximized: maximized });
    persistDockPrefs(get());
  },

  toggleDockMaximized() {
    get().setDockMaximized(!get().dockMaximized);
  },

  activateKind(kind, cwd) {
    const init: PaneInit = kind === "browser" ? { kind, url: "https://www.bing.com" } : { kind, cwd };
    const state = get();
    const existing = Object.values(state.panes).find((pane) => pane.kind === kind);
    if (existing) {
      const tab = state.tabs.find((item) => paneIds(item.root).includes(existing.id));
      if (tab) set({ activeTabId: tab.id, focusedPaneId: existing.id });
    } else {
      get().openTab(init);
    }
    get().openDockTab(kind);
  },

  openTab(init) {
    const state = get();
    const existing = init ? Object.values(state.panes).find((pane) => sameTarget(pane, init)) : undefined;
    if (existing) {
      const tab = state.tabs.find((item) => paneIds(item.root).includes(existing.id));
      if (tab) {
        set({ activeTabId: tab.id, focusedPaneId: existing.id });
        return existing.id;
      }
    }
    const pane = makePane(init, state.tabs.length + 1);
    const tab: Tab = { id: nextId("tab"), title: pane.title, root: { type: "pane", paneId: pane.id } };
    set((current) => ({
      tabs: [...current.tabs, tab],
      activeTabId: tab.id,
      focusedPaneId: pane.id,
      panes: { ...current.panes, [pane.id]: pane }
    }));
    return pane.id;
  },

  openInSplit(init, direction = "row") {
    const state = get();
    const existing = Object.values(state.panes).find((pane) => sameTarget(pane, init));
    if (existing) {
      const tab = state.tabs.find((item) => paneIds(item.root).includes(existing.id));
      if (tab) {
        set({ activeTabId: tab.id, focusedPaneId: existing.id });
        return existing.id;
      }
    }
    const tab = state.tabs.find((item) => item.id === state.activeTabId);
    const target =
      state.focusedPaneId && tab && paneIds(tab.root).includes(state.focusedPaneId) ? state.focusedPaneId : null;
    if (!tab || !target) return get().openTab(init);
    const pane = makePane(init, Object.keys(state.panes).length + 1);
    set((current) => ({
      panes: { ...current.panes, [pane.id]: pane },
      focusedPaneId: pane.id,
      tabs: current.tabs.map((item) =>
        item.id === tab.id ? { ...item, root: splitAt(item.root, target, direction, pane.id) } : item
      )
    }));
    return pane.id;
  },

  closeTab(tabId) {
    set((state) => {
      const tab = state.tabs.find((item) => item.id === tabId);
      if (!tab) return state;
      const panes = { ...state.panes };
      const removed = paneIds(tab.root);
      for (const id of removed) delete panes[id];
      const tabs = state.tabs.filter((item) => item.id !== tabId);
      const activeTabId = state.activeTabId === tabId ? (tabs[tabs.length - 1]?.id ?? null) : state.activeTabId;
      const focusedPaneId = state.focusedPaneId && removed.includes(state.focusedPaneId) ? null : state.focusedPaneId;
      return { tabs, activeTabId, panes, focusedPaneId };
    });
  },

  setActiveTab(tabId) {
    const tab = get().tabs.find((item) => item.id === tabId);
    set({ activeTabId: tabId, focusedPaneId: tab ? (paneIds(tab.root)[0] ?? null) : null });
  },

  setFocusedPane(paneId) {
    set({ focusedPaneId: paneId });
  },

  splitPane(paneId, direction, init) {
    const state = get();
    const source = state.panes[paneId];
    if (!source) return;
    // 默认拆出一个终端：沿用当前 pane 的工作目录
    const pane = makePane(init ?? { kind: "terminal", cwd: source.cwd }, Object.keys(state.panes).length + 1);
    set((current) => ({
      panes: { ...current.panes, [pane.id]: pane },
      focusedPaneId: pane.id,
      tabs: current.tabs.map((tab) => ({ ...tab, root: splitAt(tab.root, paneId, direction, pane.id) }))
    }));
  },

  closePane(paneId) {
    set((state) => {
      const panes = { ...state.panes };
      delete panes[paneId];
      const tabs: Tab[] = [];
      for (const tab of state.tabs) {
        const root = removePane(tab.root, paneId);
        if (root) tabs.push({ ...tab, root });
      }
      const activeTabId = tabs.some((tab) => tab.id === state.activeTabId) ? state.activeTabId : (tabs[tabs.length - 1]?.id ?? null);
      const focusedPaneId = state.focusedPaneId === paneId ? null : state.focusedPaneId;
      return { tabs, activeTabId, panes, focusedPaneId };
    });
  },

  setSizes(tabId, splitId, sizes) {
    set((state) => ({
      tabs: state.tabs.map((tab) => (tab.id === tabId ? { ...tab, root: setSplitSizes(tab.root, splitId, sizes) } : tab))
    }));
  }
}));
