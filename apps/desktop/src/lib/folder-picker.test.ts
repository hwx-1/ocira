import { beforeEach, describe, expect, it, vi } from "vitest";

const { open } = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open }));

async function loadModule() {
  vi.resetModules();
  return await import("./folder-picker");
}

describe("folder-picker", () => {
  beforeEach(() => {
    open.mockReset();
    vi.unstubAllGlobals();
  });

  it("非 Tauri 环境返回 null，调用方回退到路径输入", async () => {
    const mod = await loadModule();
    expect(mod.canPickFolder).toBe(false);
    expect(await mod.pickFolders()).toBeNull();
    expect(await mod.pickFolder()).toBeNull();
    expect(open).not.toHaveBeenCalled();
  });

  it("Tauri 环境多选返回数组", async () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    open.mockResolvedValue(["/a", "/b"]);
    const mod = await loadModule();
    expect(mod.canPickFolder).toBe(true);
    expect(await mod.pickFolders("选目录")).toEqual(["/a", "/b"]);
    expect(open).toHaveBeenCalledWith({ directory: true, multiple: true, title: "选目录" });
  });

  it("单选结果包装为数组", async () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    open.mockResolvedValue("/only");
    const mod = await loadModule();
    expect(await mod.pickFolders()).toEqual(["/only"]);
  });

  it("取消选择返回 null", async () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    open.mockResolvedValue(null);
    const mod = await loadModule();
    expect(await mod.pickFolders()).toBeNull();
  });

  it("pickFolder 保持单选语义", async () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    open.mockResolvedValue("/single");
    const mod = await loadModule();
    expect(await mod.pickFolder()).toBe("/single");
    expect(open).toHaveBeenCalledWith({ directory: true, multiple: false, title: "选择要引入的文件夹" });
  });
});
