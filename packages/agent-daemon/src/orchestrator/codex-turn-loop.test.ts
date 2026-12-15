import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

const state = vi.hoisted(() => ({
  stream: vi.fn(),
  planStructured: vi.fn(),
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
vi.mock("../experts/loader.js", () => ({
  expertRegistry: {
    getExpert: () => undefined,
    listExperts: () => [],
    listAutoRoutableExperts: () => [],
    filterToolsForExpert: (_expert: unknown, all: Record<string, unknown>) => all
  },
  rankExperts: () => [],
  resolveExpertCandidate: (_a: unknown, _b: unknown, _c: unknown, fallback: unknown) => fallback,
  hasCapability: () => true
}));
vi.mock("../model-pool/gateway.js", () => ({
  modelPool: {
    streamWithFallback: state.stream,
    generateStructuredWithFallback: state.planStructured
  }
}));
vi.mock("../system/settings.js", () => ({
  engineSettings: { get: () => ({ execution: { maxNodesPerTask: 2 } }) }
}));
vi.mock("../system/directives.js", () => ({ buildDirectives: () => "" }));
vi.mock("../system/bot-store.js", () => ({ loadBotPrompt: () => "" }));
vi.mock("../model-provider-runtime/global.js", () => ({ providerRegistry: { generate: vi.fn() } }));
vi.mock("../plugin-runtime/manager.js", () => ({ pluginRuntime: { skillPrompt: () => "", readSkill: () => "", skillTools: () => ({}), dynamicCoreTools: () => ({}) } }));

import { MultiExpertDagOrchestrator } from "./dag-engine.js";

function streamOf(parts: Array<Record<string, unknown>>) {
  return {
    fullStream: (async function* () {
      for (const part of parts) yield part;
    })()
  };
}

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
  vi.unstubAllEnvs();
});
beforeEach(() => {
  // 本文件验证单主循环路径：显式关闭多节点 DAG 规划，避免每轮先调用规划模型。
  vi.stubEnv("MYAGENT_ORCHESTRATOR_MODE", "single");
  state.stream.mockReset();
  state.planStructured.mockReset();
  state.upsertDagNode.mockReset();
});

describe("Codex 对标单主循环执行引擎", () => {
  it("显式 single 模式直接进入单主循环，不调用盲拆 generateStructuredWithFallback", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-loop-"));
    tempDirs.push(dir);
    await fs.writeFile(path.join(dir, "app.ts"), "export const v = 1;\n");

    const completedRecords: Array<{ status: string; assistantOutput: string; toolSummary?: string }> = [];
    state.stream.mockImplementationOnce(async (params) => {
      params.onRoute?.({ endpointId: "ep1", logicalModelId: "m1", toolEventsObservable: true });
      await fs.writeFile(path.join(dir, "app.ts"), "export const v = 2;\n");
      return streamOf([
        { type: "tool-call", toolCallId: "t1", toolName: "fs_editFile", args: { filePath: "app.ts" } },
        { type: "tool-result", toolCallId: "t1", toolName: "fs_editFile", result: { status: "applied" } },
        { type: "step-finish" },
        { type: "finish", finishReason: "tool-calls" }
      ]);
    }).mockImplementationOnce(() =>
      streamOf([
        { type: "text-delta", textDelta: "已将 app.ts 中的 v 更新为 2。" },
        { type: "finish", finishReason: "stop" }
      ])
    );

    const broadcast = vi.fn();
    const orchestrator = new MultiExpertDagOrchestrator({
      broadcast,
      getAllSystemTools: () => ({ "fs.readFile": {}, "fs.editFile": {} }) as never,
      onTurnCompleted: (rec) => completedRecords.push(rec)
    });

    // streamWithFallback 是同步返回对象，包一层同步返回
    state.stream.mockReset();
    state.stream
      .mockImplementationOnce((params) => {
        params.onRoute?.({ endpointId: "ep1", logicalModelId: "m1", toolEventsObservable: true });
        return {
          fullStream: (async function* () {
            await fs.writeFile(path.join(dir, "app.ts"), "export const v = 2;\n");
            yield { type: "tool-call", toolCallId: "t1", toolName: "fs_editFile", args: { filePath: "app.ts" } };
            yield { type: "tool-result", toolCallId: "t1", toolName: "fs_editFile", result: { status: "applied" } };
            yield { type: "step-finish" };
            yield { type: "finish", finishReason: "tool-calls" };
          })()
        };
      })
      .mockImplementationOnce(() =>
        streamOf([
          { type: "text-delta", textDelta: "已将 app.ts 中的 v 更新为 2。" },
          { type: "finish", finishReason: "stop" }
        ])
      );

    const res = await orchestrator.executeTask("task_1", "修改项目代码把 v 改成 2", dir);
    expect(res).toBeUndefined();
    expect(state.planStructured).not.toHaveBeenCalled();
    expect(completedRecords).toHaveLength(1);
    expect(completedRecords[0].status).toBe("completed");
    expect(completedRecords[0].toolSummary).toContain("fs.editFile(app.ts)");
  });

  it("模型主动调用 user.ask 时安全暂停为 waiting_input，不触发无文件改动报错", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-ask-"));
    tempDirs.push(dir);
    await fs.writeFile(path.join(dir, "app.ts"), "export const v = 1;\n");

    state.stream
      .mockImplementationOnce((params) => {
        params.onRoute?.({ endpointId: "ep1", logicalModelId: "m1", toolEventsObservable: true });
        return {
          fullStream: (async function* () {
            const askTool = params.tools.user_ask;
            const result = await askTool.execute({
              summary: "已检查 app.ts",
              questions: [{ id: "Q1", question: "是否需要保留旧字段？", recommendation: "推荐保留以兼容老数据" }]
            });
            yield { type: "tool-call", toolCallId: "ask1", toolName: "user_ask", args: {} };
            yield { type: "tool-result", toolCallId: "ask1", toolName: "user_ask", result };
            yield { type: "step-finish" };
            yield { type: "finish", finishReason: "tool-calls" };
          })()
        };
      })
      .mockImplementationOnce(() =>
        streamOf([
          { type: "text-delta", textDelta: "Q1: 是否需要保留旧字段？推荐保留以兼容老数据。" },
          { type: "finish", finishReason: "stop" }
        ])
      );

    const orchestrator = new MultiExpertDagOrchestrator({
      broadcast: vi.fn(),
      getAllSystemTools: () => ({ "fs.readFile": {} }) as never
    });

    const outcome = await orchestrator.executeTask("task_ask", "修改项目代码", dir);
    expect(outcome).toBe("waiting_input");
  });

  it("工具步之间拉取实时引导（steer）消息，无损注入同一推理上下文", async () => {
    const steering = ["另外把默认值也改成 true"];
    state.stream
      .mockImplementationOnce((params) => {
        params.onRoute?.({ endpointId: "ep1", logicalModelId: "m1", toolEventsObservable: true });
        return streamOf([
          { type: "tool-call", toolCallId: "r1", toolName: "fs.readFile", args: { filePath: "a.ts" } },
          { type: "tool-result", toolCallId: "r1", toolName: "fs.readFile", result: { content: "x" } },
          { type: "step-finish" },
          { type: "finish", finishReason: "tool-calls" }
        ]);
      })
      .mockImplementationOnce(() =>
        streamOf([
          { type: "text-delta", textDelta: "已按实时引导把默认值一并调整。" },
          { type: "finish", finishReason: "stop" }
        ])
      );

    const orchestrator = new MultiExpertDagOrchestrator({
      broadcast: vi.fn(),
      getAllSystemTools: () => ({ "fs.readFile": {} }) as never,
      consumeSteeringMessages: () => steering.splice(0, steering.length)
    });

    await orchestrator.executeTask("task_steer", "检查配置", "/tmp");
    expect(state.stream).toHaveBeenCalledTimes(2);
    const secondMessages = state.stream.mock.calls[1][0].messages as Array<{ role: string; content: unknown }>;
    expect(secondMessages.at(-1)?.role).toBe("user");
    expect(String(secondMessages.at(-1)?.content)).toContain("另外把默认值也改成 true");
  });

  it("未显式设置 single 时默认走结构化多节点 DAG 规划", async () => {
    vi.stubEnv("MYAGENT_ORCHESTRATOR_MODE", "");
    state.planStructured.mockResolvedValue({
      object: {
        goalSummary: "拆成两个独立子任务",
        nodes: [
          {
            id: "step_1",
            title: "任务一",
            expertId: "general-assistant",
            instruction: "处理第一件事",
            dependsOn: [],
            isVerificationStep: false
          },
          {
            id: "step_2",
            title: "任务二",
            expertId: "general-assistant",
            instruction: "处理第二件事",
            dependsOn: [],
            isVerificationStep: false
          }
        ]
      }
    });
    const orchestrator = new MultiExpertDagOrchestrator({
      broadcast: vi.fn(),
      getAllSystemTools: () => ({}) as never
    });

    const plan = await orchestrator.planDag("task_dag", "请处理两件事", "/tmp");

    expect(state.planStructured).toHaveBeenCalledTimes(1);
    expect(plan.nodes).toHaveLength(2);
  });
});
