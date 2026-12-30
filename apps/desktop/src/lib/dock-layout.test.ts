import { afterEach, describe, expect, it } from "vitest";
import { dockLayout, normalizeDockWidth } from "./dock-layout";
import { useShell } from "../store/shell";

describe("工具面板分栏", () => {
  it("在保留对话与分栏间隔后限制工具宽度，未改变用户原偏好", () => {
    expect(dockLayout(1005, 600, false)).toEqual({ narrow: false, focused: false, maxWidth: 640, width: 600 });
    expect(dockLayout(805, 600, false)).toMatchObject({ narrow: false, width: 440 });
    expect(dockLayout(1005, 600, false)).toMatchObject({ width: 600 });
  });

  it("容不下两个区域时自然退化为聚焦视图", () => {
    expect(dockLayout(685, 600, false)).toMatchObject({ narrow: false, width: 320 });
    expect(dockLayout(684, 600, false)).toMatchObject({ narrow: true, focused: true, width: 684 });
    expect(dockLayout(990, 440, true)).toMatchObject({ narrow: false, focused: true, width: 990 });
    expect(normalizeDockWidth(Number.NaN)).toBe(585);
  });
});

describe("工具标签状态", () => {
  const initial = useShell.getState();
  afterEach(() => useShell.setState(initial, true));

  it("工作树和分支共用变更标签，关闭后清理二级页面", () => {
    const state = useShell.getState();
    state.openDockTab("changes");
    state.openDockTab("git");
    state.openDockTab("worktrees");
    expect(useShell.getState()).toMatchObject({ dockTabs: ["changes"], dockTab: "changes", changesPage: "worktrees" });
    state.openGitPage({ cwd: "/project", action: "history" });
    state.openDockTab("files");
    state.closeDockTab("files");
    expect(useShell.getState()).toMatchObject({ dockTab: "changes", changesPage: "git", gitDestination: { action: "history" } });
    state.openDockTab("changes");
    expect(useShell.getState()).toMatchObject({ changesPage: "review", gitDestination: null });
    state.closeDockTab("changes");
    expect(useShell.getState().dockTabs).toEqual([]);
  });

  it("标签栏缩放与主体宽度相互独立，恢复自动扩展不更改标签", () => {
    const state = useShell.getState();
    state.openDockTab("browser");
    state.setDockWidth(580);
    state.toggleDockTabStrip();
    expect(useShell.getState()).toMatchObject({ dockTabStripLimit: 160, dockWidth: 580, dockTab: "browser" });
    state.setDockTabStripLimit(201);
    expect(useShell.getState().dockTabStripLimit).toBe(201);
    state.toggleDockTabStrip();
    expect(useShell.getState().dockTabStripLimit).toBeNull();
  });

  it("切换、收起和再打开时保留标签，只有关闭才移出标签栏", () => {
    const state = useShell.getState();
    state.openDockTab("browser");
    state.openDockTab("changes");
    state.openDockTab("browser");
    state.setDockMaximized(true);
    state.setDockOpen(false);
    expect(useShell.getState()).toMatchObject({ dockOpen: false, dockMaximized: false, dockTabs: ["browser", "changes"], dockTab: "browser" });
    state.toggleDock();
    state.closeDockTab("browser");
    expect(useShell.getState()).toMatchObject({ dockOpen: true, dockTabs: ["changes"], dockTab: "changes" });
    state.setDockMaximized(true);
    state.closeDockTab("changes");
    expect(useShell.getState()).toMatchObject({ dockOpen: true, dockMaximized: false, dockTabs: [], dockTab: null });
  });
});
