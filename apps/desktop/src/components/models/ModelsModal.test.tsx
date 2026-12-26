import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EndpointStatusView, LogicalModel, ModelPoolSnapshot, TaskModelOption } from "@myagent/protocol-sdk";
import { setLanguage } from "../../lib/i18n";
import { ModelsModal } from "./ModelsModal";

const logicalModels: LogicalModel[] = [
  {
    id: "personal-1",
    displayName: "My DeepSeek",
    capabilities: ["coding", "reasoning", "tool_use", "structured_output", "vision"],
    contextWindow: 128_000,
    fallbackIds: []
  },
  {
    id: "claude-sonnet",
    displayName: "Claude Sonnet",
    capabilities: ["coding", "reasoning", "tool_use"],
    contextWindow: 200_000,
    fallbackIds: [],
    builtIn: true,
    official: true,
    priceTier: "premium"
  }
];

const endpoints: EndpointStatusView[] = [
  {
    endpointId: "ep-personal-1",
    logicalModelId: "personal-1",
    providerType: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1",
    actualModelName: "deepseek-chat",
    maskedKey: "sk-***9999",
    weight: 10,
    enabled: true,
    status: "healthy",
    consecutiveFailures: 0,
    circuitOpenRemainingSec: 0,
    totalCalls: 42,
    avgLatencyMs: 510
  }
];

const taskModels: TaskModelOption[] = [
  {
    id: "ep-personal-1",
    logicalModelId: "personal-1",
    displayName: "My DeepSeek",
    actualModelName: "deepseek-chat",
    source: "byok",
    personal: { providerType: "openai-compatible", baseUrl: "https://api.deepseek.com/v1", contextWindow: 128_000 },
    capabilities: ["coding", "reasoning", "tool_use", "structured_output", "vision"],
    enabled: true,
    available: true
  },
  {
    id: "pending:claude-sonnet",
    logicalModelId: "claude-sonnet",
    displayName: "Claude Sonnet",
    actualModelName: "claude-sonnet",
    source: "official",
    capabilities: ["coding", "reasoning", "tool_use"],
    priceTier: "premium",
    enabled: false,
    available: false,
    unavailableReason: "待激活：去模型池配 Key"
  }
];

const snapshot: ModelPoolSnapshot = {
  logicalModels,
  endpoints,
  taskModels,
  usageSummary: { totalCalls: 42, totalInputTokens: 12000, totalOutputTokens: 3000 }
};

const noopAsync = vi.fn(async () => undefined);
const noopProbe = vi.fn(async () => ({ ok: true, latencyMs: 120, message: "ok" }));
const noopRemote = vi.fn(async () => [] as string[]);

afterEach(() => setLanguage("zh"));

describe("ModelsModal", () => {
  it("renders wide master-detail workbench with tabs, search, health metrics, and actions", () => {
    const html = renderToStaticMarkup(
      <ModelsModal
        models={logicalModels}
        taskModels={taskModels}
        snapshot={snapshot}
        hiddenIds={[]}
        connected
        onAddPersonal={noopAsync}
        onUpdatePersonal={noopAsync}
        onAddEndpoint={noopAsync}
        onDeleteEndpoint={noopAsync}
        onProbeEndpoint={noopProbe}
        onUnimportLocal={noopAsync}
        onLoadRemoteModels={noopRemote}
        onToggle={noopAsync}
        onUpdateHiddenIds={noopAsync}
        onClose={vi.fn()}
        onRefresh={noopAsync}
      />
    );

    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain("模型池");
    expect(html).toContain("模型目录");
    expect(html).toContain("本机接入");
    expect(html).toContain("通道与健康");
    expect(html).toContain('data-model-select="ep-personal-1"');
    expect(html).toContain('data-model-detail="ep-personal-1"');
    expect(html).toContain("测试连通");
    expect(html).toContain("sk-***9999");
    expect(html).toContain("510 ms");
    expect(html).toContain("删除");
    expect(html).toContain("在选择器中隐藏");
  });

  it("localizes in English and renders offline warning and channels tab", () => {
    setLanguage("en");
    const html = renderToStaticMarkup(
      <ModelsModal
        models={logicalModels}
        taskModels={taskModels}
        snapshot={snapshot}
        hiddenIds={[]}
        connected={false}
        initialTab="channels"
        onAddPersonal={noopAsync}
        onUpdatePersonal={noopAsync}
        onDeleteEndpoint={noopAsync}
        onProbeEndpoint={noopProbe}
        onLoadRemoteModels={noopRemote}
        onToggle={noopAsync}
        onClose={vi.fn()}
        onRefresh={noopAsync}
      />
    );

    expect(html).toContain("Model Pool");
    expect(html).toContain("Local engine is disconnected");
    expect(html).toContain("Online Channels");
    expect(html).toContain("Total Tokens");
    expect(html).toContain("Probe All");
  });
});
