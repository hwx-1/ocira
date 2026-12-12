import { beforeEach, describe, expect, it, vi } from "vitest";

const { open } = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open }));

async function loadModule() {
  vi.resetModules();
  return await import("./folder-picker");
}

describe("pickPluginZip", () => {
  beforeEach(() => {
    open.mockReset();
    vi.unstubAllGlobals();
  });

  it("浏览器预览返回 null，保留手工路径输入", async () => {
    const mod = await loadModule();
    expect(await mod.pickPluginZip()).toBeNull();
    expect(open).not.toHaveBeenCalled();
  });

  it("Tauri 只选择单个 zip，并返回所选路径", async () => {
    vi.stubGlobal("window", { __TAURI_INTERNALS__: {} });
    open.mockResolvedValue("/Users/me/Downloads/demo.zip");
    const mod = await loadModule();

    await expect(mod.pickPluginZip()).resolves.toBe("/Users/me/Downloads/demo.zip");
    expect(open).toHaveBeenCalledWith({
      directory: false,
      multiple: false,
      title: "选择插件 zip 包",
      filters: [{ name: "Plugin archive", extensions: ["zip"] }]
    });
  });
});
