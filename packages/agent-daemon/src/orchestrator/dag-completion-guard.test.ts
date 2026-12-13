import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  stream: vi.fn(),
  upsertDagNode: vi.fn()
}));

vi.mock("../db/sqlite.js", () => ({
  daemonDb: {
    getTask: () => undefined,
    getBot: () => undefined,
    upsertDagNode: state.upsertDagNode,
    recordUsage: vi.fn(),
    recordToolCall: vi.fn()
  }
}));

vi.mock("../experts/loader.js", () => {
  const expert = {
    id: "coder",
    name: "Coder",
    systemPrompt: "expert-system",
    allowedTools: [],
    verification: [],
    capabilities: ["code"],
    modelPreference: { temperature: 0, tier: "coding", preferredModelId: "m1" }
  };
  return {
    expertRegistry: {
      getExpert: (id: string) => (id === "coder" ? expert : undefined),
      listExperts: () => [expert],
      listAutoRoutableExperts: () => [],
      filterToolsForExpert: () => ({})
    },
    rankExperts: () => [{ expert, score: 1 }],
    resolveExpertCandidate: () => expert,
    hasCapability: () => true
  };
});

vi.mock("../model-pool/gateway.js", () => ({ modelPool: { streamWithFallback: state.stream } }));
vi.mock("../system/settings.js", () => ({
  engineSettings: { get: () => ({ execution: { maxNodesPerTask: 1 } }) }
}));
vi.mock("../system/directives.js", () => ({ buildDirectives: () => "" }));
vi.mock("../system/bot-store.js", () => ({ loadBotPrompt: () => "" }));
vi.mock("../model-provider-runtime/global.js", () => ({ providerRegistry: { generate: vi.fn() } }));
vi.mock("../plugin-runtime/manager.js", () => ({
  pluginRuntime: { skillPrompt: () => "", readSkill: () => "" }
}));
vi.mock("../plugin-runtime/task-tools.js", () => ({
  resolveTaskTools: () => ({ tools: {}, toolNames: [] })
}));

import { MultiExpertDagOrchestrator } from "./dag-engine.js";

const plan = {
  goalSummary: "节点完成度守卫",
  nodes: [{
    id: "step_1",
    title: "调研并给出结论",
    expertId: "coder",
    instruction: "调研记忆自动总结方案并输出报告",
    dependsOn: [],
    isVerificationStep: false
  }]
};

function streamOf(parts: Array<Record<string, unknown>>) {
  return {
    fullStream: (async function* () {
      for (const part of parts) yield part;
    })()
  };
}

function makeOrchestrator() {
  const broadcast = vi.fn();
  const orchestrator = new MultiExpertDagOrchestrator({ broadcast, getAllSystemTools: () => ({}) as never });
  vi.spyOn(orchestrator, "planDag").mockResolvedValue(plan as never);
  return { orchestrator, broadcast };
}

const modelSelection = { endpointId: "provider:cDE=.eA==", source: "byok" as const, strict: true };

describe("DAG 节点完成度守卫", () => {
  it("步数耗尽且无结论时自动收尾，用工具记录补出交付物", async () => {
    // 第一次：只输出开场白后步数耗尽（事故现场）；第二次：禁用工具的收尾调用给出报告。
    state.stream
      .mockImplementationOnce(() => streamOf([
        { type: "text-delta", textDelta: "I'll start by exploring the project structure." },
        { type: "finish", finishReason: "tool-calls" }
      ]))
      .mockImplementationOnce(() => streamOf([
        { type: "text-delta", textDelta: "## 记忆自动化方案\n1. 会话结束后异步抽取事实。\n2. 冲突按更新时间合并。" },
        { type: "finish", finishReason: "stop" }
      ]));

    const { orchestrator, broadcast } = makeOrchestrator();
    await expect(
      orchestrator.executeTask("task-finalize", "调研记忆方案", "/tmp", "coder", modelSelection, undefined, 1)
    ).resolves.toBeUndefined();

    const streams = state.stream.mock.calls.map((call) => call[0] as { maxSteps?: number; tools?: unknown; messages?: unknown[] });
    expect(streams).toHaveLength(2);
    // 收尾调用必须禁用工具，避免再次陷入工具循环。
    expect(streams[1].tools).toBeUndefined();
    expect(streams[1].maxSteps).toBe(1);
    const finalizeMessages = streams[1].messages as Array<{ role: string; content: string }>;
    expect(finalizeMessages.some((m) => m.content.includes("已完成工具调用记录"))).toBe(true);

    const text = broadcast.mock.calls
      .map((call) => call[0] as { type: string; outputChunk?: string; chunkKind?: string })
      .filter((event) => event.type === "dag.node_update" && event.chunkKind === "text")
      .map((event) => event.outputChunk ?? "")
      .join("");
    expect(text).toContain("记忆自动化方案");
  });

  it("收尾仍无内容时把节点判失败，不伪装成完成", async () => {
    state.stream
      .mockImplementationOnce(() => streamOf([
        { type: "text-delta", textDelta: "我先看一下现有实现。" },
        { type: "finish", finishReason: "tool-calls" }
      ]))
      .mockImplementationOnce(() => streamOf([{ type: "finish", finishReason: "stop" }]));

    const { orchestrator, broadcast } = makeOrchestrator();
    await expect(
      orchestrator.executeTask("task-fail", "调研记忆方案", "/tmp", "coder", modelSelection, undefined, 1)
    ).rejects.toThrow(/全部节点执行失败/);

    const output = broadcast.mock.calls
      .map((call) => call[0] as { type: string; outputChunk?: string })
      .filter((event) => event.type === "dag.node_update")
      .map((event) => event.outputChunk ?? "")
      .join("");
    expect(output).toContain("节点未完成");
    expect(output).toContain("工具调用步数上限");
  });
});
