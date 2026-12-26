import { describe, expect, it } from "vitest";
import type { EndpointStatusView, LogicalModel, ModelPoolSnapshot, TaskModelOption } from "@myagent/protocol-sdk";
import {
  DEFAULT_MODEL_FILTERS,
  buildModelCatalog,
  canBatchProbe,
  computeModelPoolStats,
  filterModelCatalog,
  formatContextWindow,
  groupModelCatalog,
  selectModelByOffset,
  suggestPresetForModel,
  toggleHiddenId
} from "./model-pool-view";

const logicalModels: LogicalModel[] = [
  {
    id: "personal-1",
    displayName: "我的 DeepSeek",
    capabilities: ["coding", "reasoning", "tool_use", "structured_output", "vision"],
    contextWindow: 128_000,
    fallbackIds: ["cloud-glm"]
  },
  {
    id: "cloud-glm",
    displayName: "GLM 官方云",
    capabilities: ["coding", "tool_use", "structured_output"],
    contextWindow: 128_000,
    fallbackIds: [],
    builtIn: true,
    official: true,
    priceTier: "free"
  },
  {
    id: "claude-sonnet",
    displayName: "Claude Sonnet",
    capabilities: ["coding", "reasoning", "vision", "tool_use"],
    contextWindow: 200_000,
    fallbackIds: ["deepseek-coder"],
    builtIn: true,
    official: true,
    priceTier: "premium"
  },
  {
    id: "local-codex",
    displayName: "Codex CLI",
    capabilities: ["coding", "tool_use"],
    contextWindow: 128_000,
    fallbackIds: []
  },
  {
    id: "hidden-official",
    displayName: "已隐藏官方模型",
    capabilities: ["coding"],
    contextWindow: 64_000,
    fallbackIds: [],
    builtIn: true,
    official: true
  }
];

const endpoints: EndpointStatusView[] = [
  {
    endpointId: "ep-personal-1",
    logicalModelId: "personal-1",
    providerType: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1",
    actualModelName: "deepseek-chat",
    maskedKey: "sk-***1234",
    weight: 10,
    enabled: true,
    status: "circuit_open",
    consecutiveFailures: 3,
    circuitOpenRemainingSec: 42,
    totalCalls: 18,
    avgLatencyMs: 650
  },
  {
    endpointId: "ep-cloud-glm",
    logicalModelId: "cloud-glm",
    providerType: "official-cloud",
    baseUrl: "https://cloud.example.com/v1/ai",
    actualModelName: "glm-4.5",
    maskedKey: "云账号会话 · 动态注入",
    weight: 10,
    enabled: true,
    official: true,
    status: "healthy",
    consecutiveFailures: 0,
    circuitOpenRemainingSec: 0,
    totalCalls: 99,
    avgLatencyMs: 320
  },
  {
    endpointId: "ep-local-codex",
    logicalModelId: "local-codex",
    providerType: "local-cli",
    actualModelName: "gpt-5.4",
    maskedKey: "本机 CLI · 复用登录态",
    weight: 10,
    enabled: true,
    status: "healthy",
    consecutiveFailures: 0,
    circuitOpenRemainingSec: 0,
    totalCalls: 5,
    avgLatencyMs: 1200
  }
];

const taskModels: TaskModelOption[] = [
  {
    id: "ep-personal-1",
    logicalModelId: "personal-1",
    displayName: "我的 DeepSeek",
    actualModelName: "deepseek-chat",
    source: "byok",
    personal: { providerType: "openai-compatible", baseUrl: "https://api.deepseek.com/v1", contextWindow: 128_000 },
    capabilities: ["coding", "reasoning", "tool_use", "structured_output", "vision"],
    enabled: true,
    available: false,
    unavailableReason: "通道故障恢复中"
  },
  {
    id: "ep-cloud-glm",
    logicalModelId: "cloud-glm",
    displayName: "GLM 官方云",
    actualModelName: "glm-4.5",
    upstreamModelIds: ["glm-4.5-air"],
    source: "official",
    capabilities: ["coding", "tool_use", "structured_output"],
    pricing: { input_per_1k: 0, output_per_1k: 0 },
    enabled: true,
    available: true
  },
  {
    id: "pending:claude-sonnet",
    logicalModelId: "claude-sonnet",
    displayName: "Claude Sonnet",
    actualModelName: "claude-sonnet",
    source: "official",
    capabilities: ["coding", "reasoning", "vision", "tool_use"],
    priceTier: "premium",
    enabled: false,
    available: false,
    unavailableReason: "待激活：去模型池配 Key"
  },
  {
    id: "ep-local-codex",
    logicalModelId: "local-codex",
    displayName: "Codex CLI",
    actualModelName: "gpt-5.4",
    source: "local",
    capabilities: ["coding", "tool_use"],
    enabled: true,
    available: true
  },
  {
    id: "plugin-model-1",
    logicalModelId: "plugin-model-1",
    displayName: "插件模型",
    actualModelName: "custom-plugin-v1",
    source: "byok",
    providerId: "acme-provider",
    capabilities: ["coding", "tool_use"],
    enabled: true,
    available: true
  }
];

const snapshot: ModelPoolSnapshot = {
  logicalModels,
  endpoints,
  taskModels,
  usageSummary: { totalCalls: 122, totalInputTokens: 50_000, totalOutputTokens: 20_000 }
};

describe("model-pool-view", () => {
  it("merges snapshot data, enforces per-source action permissions, and reconstructs hidden items", () => {
    const items = buildModelCatalog({
      models: logicalModels,
      taskModels,
      snapshot,
      hiddenIds: ["hidden-official"]
    });

    const personal = items.find((i) => i.key === "ep-personal-1")!;
    expect(personal).toMatchObject({
      group: "byok",
      status: "circuit_open",
      canEdit: true,
      canDelete: true,
      canToggle: true,
      canProbe: true,
      canResetCircuit: true
    });
    expect(personal.endpoint?.circuitOpenRemainingSec).toBe(42);

    const cloud = items.find((i) => i.key === "ep-cloud-glm")!;
    expect(cloud).toMatchObject({
      group: "official",
      status: "healthy",
      canEdit: false,
      canDelete: false,
      canToggle: false,
      canActivate: false
    });

    const pending = items.find((i) => i.key === "pending:claude-sonnet")!;
    expect(pending).toMatchObject({
      group: "official",
      status: "pending",
      canActivate: true,
      canDelete: false,
      canProbe: false
    });

    const local = items.find((i) => i.key === "ep-local-codex")!;
    expect(local).toMatchObject({
      group: "local",
      status: "healthy",
      canUnimport: true,
      canDelete: false,
      canToggle: true
    });

    const plugin = items.find((i) => i.key === "plugin-model-1")!;
    expect(plugin).toMatchObject({
      group: "plugin",
      providerId: "acme-provider",
      canDelete: false,
      canToggle: false
    });

    const hidden = items.find((i) => i.key === "pending:hidden-official")!;
    expect(hidden).toMatchObject({
      hidden: true,
      status: "hidden"
    });
  });

  it("filters by query, status, vision, and showHidden cleanly", () => {
    const items = buildModelCatalog({
      models: logicalModels,
      taskModels,
      snapshot,
      hiddenIds: ["hidden-official"]
    });

    expect(filterModelCatalog(items, DEFAULT_MODEL_FILTERS).some((i) => i.hidden)).toBe(false);
    expect(filterModelCatalog(items, { ...DEFAULT_MODEL_FILTERS, showHidden: true }).some((i) => i.hidden)).toBe(true);
    expect(filterModelCatalog(items, { ...DEFAULT_MODEL_FILTERS, visionOnly: true }).map((i) => i.key)).toEqual([
      "ep-personal-1",
      "pending:claude-sonnet"
    ]);
    expect(filterModelCatalog(items, { ...DEFAULT_MODEL_FILTERS, status: "issues" }).map((i) => i.key)).toEqual([
      "ep-personal-1"
    ]);
    expect(filterModelCatalog(items, { ...DEFAULT_MODEL_FILTERS, query: "glm-4.5-air" }).map((i) => i.key)).toEqual([
      "ep-cloud-glm"
    ]);

    const groups = groupModelCatalog(filterModelCatalog(items, DEFAULT_MODEL_FILTERS));
    expect(groups.map((g) => g.group)).toEqual(["byok", "local", "official", "plugin"]);

    const stats = computeModelPoolStats(items, endpoints);
    expect(stats).toMatchObject({ available: 3, pending: 1, issues: 1, hidden: 1, localImported: 1 });
  });

  it("handles visibility updates, preset inference, window formatting, and keyboard offset", () => {
    const items = buildModelCatalog({ models: logicalModels, taskModels, snapshot, hiddenIds: [] });
    const cloud = items.find((i) => i.key === "ep-cloud-glm")!;
    const afterHide = toggleHiddenId(["pending:cloud-glm", "other"], cloud, false);
    expect(afterHide).toEqual(["other", "cloud-glm"]);
    expect(toggleHiddenId(afterHide, cloud, true)).toEqual(["other"]);

    expect(suggestPresetForModel("claude-sonnet")?.id).toBe("anthropic");
    expect(suggestPresetForModel("deepseek-coder")?.id).toBe("deepseek");
    expect(suggestPresetForModel("qwen-coder")?.id).toBe("dashscope");
    expect(suggestPresetForModel("unknown-custom")).toBeUndefined();

    expect(formatContextWindow(128_000)).toBe("128K");
    expect(formatContextWindow(1_000_000)).toBe("1M");
    expect(formatContextWindow(undefined)).toBe("—");

    expect(selectModelByOffset(["a", "b", "c"], "a", "ArrowDown")).toBe("b");
    expect(selectModelByOffset(["a", "b", "c"], "a", "ArrowUp")).toBe("c");
    expect(selectModelByOffset(["a", "b", "c"], "b", "Home")).toBe("a");
    expect(selectModelByOffset(["a", "b", "c"], "b", "End")).toBe("c");
  });
});

it("keeps both legacy and new platform models out of billable batch probes", () => {
  const ep = { enabled: true, providerType: "openai-compatible" as const, logicalModelId: "platform-personal" };
  expect(canBatchProbe(ep)).toBe(true);
  expect(canBatchProbe({ ...ep, enabled: false })).toBe(false);
  expect(canBatchProbe({ ...ep, providerType: "official-cloud" })).toBe(false);
  for (const prefix of ["platform-", "evose-"]) {
    expect(canBatchProbe({ ...ep, logicalModelId: prefix + "a".repeat(24) })).toBe(false);
  }
});

it("groups multiple platform accounts by platform name and strips redundant platform prefixes", () => {
  const multi: TaskModelOption[] = [
    {
      id: "ep-evose-1",
      logicalModelId: "evose-" + "a".repeat(24),
      displayName: "Claude Sonnet 4",
      actualModelName: "claude-sonnet-4",
      source: "platform",
      platformAccountId: "default",
      platformLabel: "研发平台",
      capabilities: ["coding", "tool_use"],
      enabled: true,
      available: true
    },
    {
      id: "ep-platform-2",
      logicalModelId: "platform-" + "b".repeat(24),
      displayName: "开放平台 · deepseek-chat",
      actualModelName: "deepseek-chat",
      source: "platform",
      platformAccountId: "acct-2",
      platformLabel: "开放平台",
      capabilities: ["coding", "tool_use"],
      enabled: true,
      available: true
    }
  ];
  const items = buildModelCatalog({ models: [], taskModels: multi, hiddenIds: [] });
  const grouped = groupModelCatalog(items);
  expect(grouped.map((g) => g.label)).toEqual(["研发平台", "开放平台"]);
  expect(grouped[0].items[0].name).toBe("Claude Sonnet 4");
  expect(grouped[1].items[0].name).toBe("deepseek-chat");
});
