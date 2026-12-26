import { beforeEach, describe, expect, it, vi } from "vitest";
import { ModelPoolGateway } from "./gateway.js";

const state = vi.hoisted(() => ({
  save: vi.fn(), probe: vi.fn(), plan: vi.fn(), stream: vi.fn(), deleteEndpoint: vi.fn(), deleteLogicalModel: vi.fn()
}));
vi.mock("ai", async (actual) => ({
  ...await actual<typeof import("ai")>(),
  generateText: state.probe, generateObject: state.plan, streamText: state.stream
}));
vi.mock("../config.js", () => ({ daemonConfig: { homeDir: "/nonexistent/ocira-test" } }));
vi.mock("../db/sqlite.js", () => ({
  daemonDb: {
    listLogicalModels: () => [{
      id: "personal-123", display_name: "Old", context_window: 64000,
      capabilities: '["reasoning","tool_use","structured_output","fast"]', fallback_ids: '["other"]'
    }],
    listPersistedEndpoints: () => [{
      endpoint_id: "ep-personal-123", logical_model_id: "personal-123", provider_type: "openai-compatible",
      base_url: "https://example.org/v1", actual_model_name: "test-1", api_key: "stored-fixture-key",
      enabled: 0, weight: 7, extra_config: null
    }],
    getUsageStats: () => ({ perEndpoint: new Map() }),
    saveModelWithEndpoint: state.save, deleteEndpoint: state.deleteEndpoint, deleteLogicalModel: state.deleteLogicalModel
  }
}));
vi.mock("../model-provider-runtime/global.js", () => ({ providerRegistry: { taskModels: () => [] } }));
vi.mock("../system/settings.js", () => ({ engineSettings: { get: () => ({ models: { hiddenIds: [] } }) } }));

const edit = {
  endpointId: "ep-personal-123", actualModelName: "test-1", displayName: "New",
  providerType: "openai-compatible", baseUrl: "https://example.org/v1/", vision: true
};
describe("编辑个人模型", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    state.probe.mockResolvedValue({ text: "white" });
  });

  it("只发送内置测试图，保留原密钥、停用状态、ID 及其他配置", async () => {
    const pool = new ModelPoolGateway();
    const snap = await pool.updatePersonalModel(edit);
    const model = snap.taskModels?.find((m) => m.id === edit.endpointId);
    expect(model).toMatchObject({ logicalModelId: "personal-123", displayName: "New", enabled: false,
      personal: { providerType: edit.providerType, baseUrl: "https://example.org/v1" } });
    expect(model?.capabilities).toEqual(["reasoning", "tool_use", "structured_output", "fast", "vision"]);
    expect(JSON.stringify(snap)).not.toContain("stored-fixture-key");
    expect(state.probe).toHaveBeenCalledOnce();
    expect(state.probe.mock.calls[0][0].messages[0].content[1]).toMatchObject({ type: "image", mimeType: "image/png" });
    expect(state.plan).not.toHaveBeenCalled();
    expect(state.stream).not.toHaveBeenCalled();
    expect(state.save).toHaveBeenCalledWith(
      expect.objectContaining({ id: "personal-123", context_window: 64000, fallback_ids: '["other"]' }),
      expect.objectContaining({ endpoint_id: edit.endpointId, api_key: "stored-fixture-key", enabled: 0, weight: 7 })
    );
    const result = await pool.updatePersonalModel({ ...edit, vision: false });
    expect(result.taskModels?.find((m) => m.id === edit.endpointId)?.capabilities).not.toContain("vision");
    expect(state.probe).toHaveBeenCalledOnce();
  });

  it("个人模型窗口可显式声明 128k，旧客户端修改名称时保留，显式留空回退 8192", async () => {
    const pool = new ModelPoolGateway();
    const options = { ...edit, vision: false };
    const saveWindow = async (contextWindow?: number | null) => {
      const snapshot = await pool.updatePersonalModel({ ...options, contextWindow });
      return snapshot.taskModels?.find(m => m.id === edit.endpointId)?.personal;
    };
    expect((await saveWindow(128_000))?.contextWindow).toBe(128_000);
    expect((await saveWindow())?.contextWindow).toBe(128_000);
    expect(state.save.mock.calls.at(-1)?.[1].extra_config).toContain('"personalWindowDeclared":true');
    expect((await saveWindow(null))?.contextWindow).toBeUndefined();
    expect(state.save.mock.calls.at(-1)?.[0].context_window).toBe(8192);
    expect(state.save.mock.calls.at(-1)?.[1].extra_config).toContain('"personalWindowDeclared":false');
    expect(state.plan).not.toHaveBeenCalled();
    expect(state.stream).not.toHaveBeenCalled();
    expect(state.probe).not.toHaveBeenCalled();
  });

  it("不接受小数、过小和过大窗口，换型号不继承旧窗口", async () => {
    const pool = new ModelPoolGateway();
    for (const contextWindow of [1023, 1234.5, 10_000_001, NaN, Infinity]) {
      await expect(pool.updatePersonalModel({ ...edit, contextWindow })).rejects.toThrow();
    }
    expect(state.save).not.toHaveBeenCalled();
    expect(state.probe).not.toHaveBeenCalled();
    state.stream.mockReturnValue({ fullStream: (async function* () {
      yield { type: "tool-call", toolName: "verify_connection" };
    })() });
    const changed = await pool.updatePersonalModel({ ...edit, actualModelName: "another", vision: false });
    expect(changed.taskModels?.find(m => m.id === edit.endpointId)?.personal?.contextWindow).toBeUndefined();
    expect(state.save.mock.calls[0][0].context_window).toBe(8192);
  });

  it("不把已有密钥传给新地址或协议，不允许编辑非个人模型", async () => {
    const pool = new ModelPoolGateway();
    await expect(pool.updatePersonalModel({ ...edit, baseUrl: "https://other.example.org" })).rejects.toThrow("API Key");
    await expect(pool.updatePersonalModel({ ...edit, providerType: "google" })).rejects.toThrow("API Key");
    await expect(pool.updatePersonalModel({ ...edit, endpointId: "ep-cloud" })).rejects.toThrow("仅可编辑");
    expect(state.plan).not.toHaveBeenCalled();
    expect(state.probe).not.toHaveBeenCalled();
    expect(state.save).not.toHaveBeenCalled();
  });

  it("验证或持久化失败都不能改动当前模型", async () => {
    const pool = new ModelPoolGateway();
    const before = pool.getSnapshot().taskModels;
    state.probe.mockRejectedValueOnce(new Error("no vision"));
    await expect(pool.updatePersonalModel(edit)).rejects.toThrow("图片输入测试失败");
    expect(state.save).not.toHaveBeenCalled();
    state.save.mockImplementationOnce(() => { throw new Error("disk error"); });
    await expect(pool.updatePersonalModel(edit)).rejects.toThrow("disk error");
    expect(pool.getSnapshot().taskModels).toEqual(before);
  });

  it("验证过程中删除不会被迟到的写入复活", async () => {
    const pool = new ModelPoolGateway();
    state.probe.mockImplementationOnce(async () => { pool.deleteEndpoint(edit.endpointId); });
    await expect(pool.updatePersonalModel(edit)).rejects.toThrow("已变化");
    expect(state.save).not.toHaveBeenCalled();
  });

  it("删除个人模型唯一通道时一并清理对应逻辑模型，不残留待激活条目", () => {
    const pool = new ModelPoolGateway();
    const snap = pool.deleteEndpoint(edit.endpointId);
    expect(state.deleteEndpoint).toHaveBeenCalledWith(edit.endpointId);
    expect(state.deleteLogicalModel).toHaveBeenCalledWith("personal-123");
    expect(snap.endpoints.some((ep) => ep.endpointId === edit.endpointId)).toBe(false);
    expect(snap.logicalModels.some((m) => m.id === "personal-123")).toBe(false);
    expect(snap.taskModels?.some((m) => m.logicalModelId === "personal-123")).toBe(false);
  });
});
