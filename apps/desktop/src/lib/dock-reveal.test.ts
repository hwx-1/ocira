import { afterEach, describe, expect, it, vi } from "vitest";
import { handleAgentFileChange } from "./dock-reveal";
import { useShell } from "../store/shell";

/** 模拟 daemon 广播的 Agent 写盘事件 */
function agentWriteEvent(taskId = "task_1", path = "/repo/src/a.ts") {
  return { type: "fs.changed", source: "agent", taskId, path, kind: "write" };
}

describe("文件改动不自动展开右侧栏", () => {
  const initial = useShell.getState();
  /** 重置为指定的侧栏状态，其余 shell 状态（含 action）沿用初始快照 */
  const seedDock = (dock: Pick<ReturnType<typeof useShell.getState>, "dockOpen" | "dockTab" | "dockTabs">) => {
    useShell.setState({ ...initial, ...dock });
  };
  afterEach(() => {
    vi.unstubAllGlobals();
    useShell.setState(initial, true);
  });

  it("Agent 写盘事件未打开侧栏时保持收起，且不写入任何持久化偏好", () => {
    const save = vi.fn();
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: save });
    seedDock({ dockOpen: false, dockTab: null, dockTabs: [] });

    expect(handleAgentFileChange(agentWriteEvent(), "task_1")).toBe(true);

    expect(useShell.getState()).toMatchObject({ dockOpen: false, dockTab: null, dockTabs: [] });
    expect(save).not.toHaveBeenCalled();
  });

  it("Agent 写盘事件在侧栏已打开时不切换当前标签，也不重复持久化", () => {
    const save = vi.fn();
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: save });
    seedDock({ dockOpen: true, dockTab: "files", dockTabs: ["files"] });

    expect(handleAgentFileChange(agentWriteEvent(), "task_1")).toBe(true);

    expect(useShell.getState()).toMatchObject({ dockOpen: true, dockTab: "files", dockTabs: ["files"] });
    expect(save).not.toHaveBeenCalled();
  });

  it("用户手动收起后，后续改动事件不会把侧栏重新打开", () => {
    seedDock({ dockOpen: false, dockTab: null, dockTabs: [] });
    useShell.getState().openDockTab("changes");
    expect(useShell.getState()).toMatchObject({ dockOpen: true, dockTab: "changes" });
    useShell.getState().setDockOpen(false);
    expect(useShell.getState()).toMatchObject({ dockOpen: false, dockTab: "changes" });

    handleAgentFileChange(agentWriteEvent(), "task_1");
    handleAgentFileChange({ ...agentWriteEvent(), kind: "create" }, "task_1");

    expect(useShell.getState()).toMatchObject({ dockOpen: false, dockTab: "changes" });
  });

  it("用户手动展开/快捷键切换的既有语义不变", () => {
    seedDock({ dockOpen: false, dockTab: null, dockTabs: [] });
    useShell.getState().setDockOpen(true);
    expect(useShell.getState().dockOpen).toBe(true);
    useShell.getState().toggleDock("changes");
    expect(useShell.getState()).toMatchObject({ dockOpen: true, dockTab: "changes" });
    useShell.getState().toggleDock("changes");
    expect(useShell.getState().dockOpen).toBe(false);
  });

  it("只识别当前任务的 Agent 写盘事件（其他事件返回 false）", () => {
    expect(handleAgentFileChange({ type: "fs.changed", source: "user", taskId: "task_1" }, "task_1")).toBe(false);
    expect(handleAgentFileChange(agentWriteEvent("task_2"), "task_1")).toBe(false);
    expect(handleAgentFileChange({ type: "fs.changed", source: "agent" }, "task_1")).toBe(false);
    expect(handleAgentFileChange({ type: "git.changed", source: "agent", taskId: "task_1" }, "task_1")).toBe(false);
    expect(handleAgentFileChange(agentWriteEvent(), null)).toBe(false);
  });
});
