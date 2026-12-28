import { mcpDynamicTool } from "../mcp/dynamic-tool.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { PluginRecordView } from "@myagent/protocol-sdk/plugin-kernel";

const state = vi.hoisted(() => ({
  records: [] as unknown[],
  generate: vi.fn(),
  usage: vi.fn(),
  audit: vi.fn(),
  allowedTools: ["mcp:0123456789ab:echo"] as string[],
  upsertDagNode: vi.fn(),
  stream: vi.fn()
}));

vi.mock("../db/sqlite.js", () => ({
  daemonDb: {
    pluginRegistry: {
      list: () => state.records,
      get: (id: string) => state.records.find((record) => (record as PluginRecordView).id === id),
      audit: state.audit
    },
    recordUsage: state.usage,
    recordToolCall: vi.fn(),
    // 节点执行会读取任务与 Bot 用于展示执行角色；本测试不涉及 Bot，返回空即可。
    getTask: () => undefined,
    getBot: () => undefined,
    upsertDagNode: state.upsertDagNode
  }
}));

vi.mock("../experts/loader.js", () => {
  const expert = {
    id: "coder",
    name: "Coder",
    systemPrompt: "expert-system",
    get allowedTools() { return state.allowedTools; },
    verification: [],
    modelPreference: { temperature: 0 }
  };
  return {
    expertRegistry: {
      getExpert: (id: string) => id === "coder" ? expert : undefined,
      listExperts: () => [expert],
      filterToolsForExpert: () => ({})
    },
    rankExperts: () => [{ expert, score: 1 }],
    resolveExpertCandidate: () => expert,
    hasCapability: () => false
  };
});

vi.mock("../model-pool/gateway.js", () => ({
  modelPool: { streamWithFallback: state.stream }
}));
vi.mock("../system/settings.js", () => ({
  engineSettings: { get: () => ({ execution: { maxNodesPerTask: 1 } }) }
}));
vi.mock("../system/directives.js", () => ({ buildDirectives: () => "" }));
vi.mock("../model-provider-runtime/global.js", () => ({
  providerRegistry: { generate: state.generate }
}));

import { MultiExpertDagOrchestrator } from "./dag-engine.js";
import { pluginRuntime } from "../plugin-runtime/manager.js";
import { runProviderTask } from "../model-provider-runtime/task-runner.js";
import type { ProviderMessage } from "../model-provider-runtime/protocol.js";

/** DAG 只消费 fullStream；这里用真实 Provider Agent 循环驱动同一组工具与消息断言。 */
function providerStream(params: {
  system: string;
  contextSources?: import("../context/sources.js").ContextSource[];
  prompt: string;
  tools: Record<string, never>;
  abortSignal?: AbortSignal;
}) {
  const queue: Array<{ type: "text-delta"; textDelta: string } | { type: "error"; error: unknown } | { type: "finish" }> = [];
  let wake: (() => void) | undefined;
  let done = false;
  const notify = () => { const resolve = wake; wake = undefined; resolve?.(); };
  void runProviderTask({
    logicalModelId: "provider:dGVzdA==.bW9jaw==",
    system: params.system,
    contextSources: params.contextSources,
    prompt: params.prompt,
    tools: params.tools,
    taskId: "dag-test",
    abortSignal: params.abortSignal,
    onText: (delta) => { queue.push({ type: "text-delta", textDelta: delta }); notify(); }
  }).then(() => { queue.push({ type: "finish" }); }).catch((error) => {
    queue.push({ type: "error", error });
  }).finally(() => {
    done = true;
    notify();
  });
  async function* fullStream() {
    while (true) {
      while (queue.length > 0) yield queue.shift()!;
      if (done) return;
      await new Promise<void>((resolve) => { wake = resolve; });
    }
  }
  return { fullStream: fullStream() };
}

const plan = {
  goalSummary: "skill loop",
  nodes: [{
    id: "step_1",
    title: "读取技能",
    expertId: "coder",
    instruction: "read the enabled skill",
    dependsOn: [],
    isVerificationStep: false
  }]
};

const mcpServer = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../mcp/fixtures/server.mjs");

let tmp: string;
let record: PluginRecordView;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-dag-skill-"));
  fs.writeFileSync(path.join(tmp, "SKILL.md"), `---\nname: dag-demo\ndescription: DAG 演示技能\n---\n\nUNIQUE_SKILL_INSTRUCTION_937\n`);
  record = {
    id: "skill-plugin-1",
    manifestId: "dag-demo",
    name: "dag-demo",
    version: "1.0.0",
    description: "",
    kinds: ["skill"],
    provides: ["skills"],
    runtime: "declarative",
    source: { kind: "user-agents", sourceKey: tmp, root: tmp },
    status: "enabled",
    enabled: true,
    trusted: true,
    priority: 0,
    pinnedSkills: [],
    fingerprint: "fp",
    manifest: {
      schemaVersion: 1,
      id: "dag-demo",
      name: "dag-demo",
      version: "1.0.0",
      description: "",
      kinds: ["skill"],
      provides: ["skills"],
      runtime: "declarative",
      entry: "SKILL.md",
      inject: [],
      depends: [],
      apiVersion: "1.0.0",
      permissions: [],
      platforms: [],
      inferred: true,
      metadata: { skillName: "dag-demo" }
    },
    compatibility: { status: "supported", supportedServices: [], missingServices: [], unsupportedApis: [] },
    permissions: [],
    diagnostics: [],
    updatedAt: 1
  };
  state.records = [record, ...["mcp-allowed", "mcp-denied"].map(id => ({
    ...record, id, manifestId: id, name: id, kinds: ["mcp-server"],
    manifest: { ...record.manifest, id, kinds: ["mcp-server"], metadata: {} }
  }))];
  state.generate.mockReset();
  state.usage.mockReset();
  state.upsertDagNode.mockReset();
  state.stream.mockReset();
  state.stream.mockImplementation(providerStream);
  state.allowedTools = ["mcp:0123456789ab:echo"];

  pluginRuntime.dynamicTools.register({
    id: "mcp:0123456789ab:echo",
    name: "echo",
    description: "allowed mcp",
    inputSchema: z.object({ text: z.string() }),
    source: "mcp",
    pluginId: "mcp-allowed",
    execute: async (args, context) => pluginRuntime.mcp.callTool("mcp:0123456789ab:echo", args, {
      taskId: context.taskId,
      riskLevel: "medium"
    })
  });
  pluginRuntime.dynamicTools.register({
    id: "mcp:deadbeefdead:secret",
    name: "secret",
    description: "not allowed for expert",
    inputSchema: z.object({}),
    source: "mcp",
    pluginId: "mcp-denied",
    execute: async () => ({ content: [] })
  });
});

afterEach(() => {
  pluginRuntime.dynamicTools.unregisterByPlugin("mcp-allowed");
  pluginRuntime.dynamicTools.unregisterByPlugin("mcp-denied");
  pluginRuntime.dynamicTools.unregisterByPlugin("skill-plugin-1");
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("DAG 中的 Skill 与动态工具", () => {
  it("索引不泄露全文；模型经 skill.read 取得指令并完成节点，MCP 按专家白名单过滤", async () => {
    const requests: Array<{ system?: string; messages: ProviderMessage[]; tools?: Array<{ name: string }> }> = [];
    state.generate.mockImplementation(async (_id: string, params: {
      system: string;
      messages: ProviderMessage[];
      tools: Array<{ name: string }>;
    }, onEvent: (event: unknown) => void) => {
      requests.push(params);
      if (requests.length === 1) {
        const readTool = params.tools.find((tool) => tool.name === "skill_host_read");
        expect(readTool).toBeDefined();
        onEvent({
          type: "tool-call",
          id: "call-read-1",
          name: "skill_host_read",
          arguments: JSON.stringify({ pluginId: record.id, name: "dag-demo" })
        });
      } else {
        const toolMessage = params.messages.find((message) => message.role === "tool");
        onEvent({ type: "text-delta", text: `finished:${toolMessage?.content.includes("UNIQUE_SKILL_INSTRUCTION_937")}` });
      }
      onEvent({ type: "finish", finishReason: requests.length === 1 ? "tool-calls" : "stop" });
      return { providerId: "p1", usage: { inputTokens: 1, outputTokens: 1 } };
    });

    const broadcast = vi.fn();
    const orchestrator = new MultiExpertDagOrchestrator({ broadcast, getAllSystemTools: () => ({}) as never });
    vi.spyOn(orchestrator, "planDag").mockResolvedValue(plan as never);

    await orchestrator.executeTask(
      "task-skill-loop",
      "read skill",
      tmp,
      "coder",
      { endpointId: "provider:cDE=.eA==", source: "byok", strict: true },
      undefined,
      1
    );

    expect(requests).toHaveLength(2);
    expect(requests[1].messages).toContainEqual(expect.objectContaining({ role: "tool" }));
    const toolResult = requests[1].messages.find((m) => m.role === "tool")?.content ?? "";
    expect(toolResult).not.toContain("缺少");
    expect(requests[0].system).toContain("dag-demo");
    expect(requests[0].system).toContain("可用 Skills");
    expect(requests[0].system).not.toContain("UNIQUE_SKILL_INSTRUCTION_937");
    const toolNames = requests[0].tools?.map((tool) => tool.name) ?? [];
    expect(toolNames).toContain("skill_host_read");
    // 白名单是来源限定 ID；模型侧仍使用兼容的下划线函数名。
    expect(toolNames).toContain("mcp_0123456789ab_echo");
    expect(toolNames).not.toContain("mcp_deadbeefdead_secret");
    expect(requests[1].messages.some((m) => m.role === "tool" && m.content.includes("UNIQUE_SKILL_INSTRUCTION_937"))).toBe(true);

    const outputEvents = broadcast.mock.calls
      .map((call) => call[0] as { type: string; outputChunk?: string })
      .filter((event) => event.type === "dag.node_update")
      .map((event) => event.outputChunk ?? "")
      .join("");
    expect(outputEvents).toContain("finished:true");
  });

  it("任务内 MCP 调用携带 taskId，审批拒绝时不执行并把错误回传模型", async () => {
    const [echoTool] = await pluginRuntime.mcp.startServer({
      pluginId: "mcp-allowed",
      name: "fixture",
      command: process.execPath,
      args: [mcpServer]
    });
    pluginRuntime.dynamicTools.unregisterByPlugin("mcp-allowed");
    pluginRuntime.dynamicTools.register(mcpDynamicTool(pluginRuntime.mcp, echoTool));
    state.allowedTools = [echoTool.qualifiedId, "mcp:deadbeefdead:secret"];
    const approval = vi.fn(async () => false);
    pluginRuntime.mcpApprovalHandler = approval;
    const requests: Array<{ messages: ProviderMessage[] }> = [];
    state.generate.mockImplementation(async (_id: string, params: { messages: ProviderMessage[] }, onEvent: (event: unknown) => void) => {
      requests.push(params);
      if (requests.length === 1) {
        onEvent({
          type: "tool-call",
          id: "call-mcp-1",
          name: echoTool.modelFunctionName,
          arguments: JSON.stringify({ text: "hi" })
        });
      } else {
        onEvent({ type: "text-delta", text: "handled" });
      }
      onEvent({ type: "finish", finishReason: requests.length === 1 ? "tool-calls" : "stop" });
      return { providerId: "p1" };
    });
    const controller = new AbortController();
    const orchestrator = new MultiExpertDagOrchestrator({
      broadcast: vi.fn(), getAllSystemTools: () => ({}) as never, getDelegationAttempt: () => "attempt-1"
    });
    vi.spyOn(orchestrator, "planDag").mockResolvedValue(plan as never);

    await orchestrator.executeTask(
      "task-mcp-approval",
      "call mcp",
      tmp,
      "coder",
      { endpointId: "provider:cDE=.eA==", source: "byok", strict: true },
      controller.signal,
      1
    );

    expect(requests).toHaveLength(2);
    expect(approval).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: "mcp-allowed",
      toolName: "echo",
      taskId: "task-mcp-approval",
      round: 1, nodeId: "step_1", attemptId: "attempt-1", toolCallId: "call-mcp-1",
      abortSignal: controller.signal, readOnly: true
    }));
    expect(requests[1].messages.some((m) => m.role === "tool" && m.content.includes("用户拒绝"))).toBe(true);
    pluginRuntime.mcp.stopServer("mcp-allowed");
    pluginRuntime.mcpApprovalHandler = undefined;
  });

  it("目录和两种分页工具绑定同一项目，读取前重新验证启用和信任状态", async () => {
    const local = { ...record, projectPath: tmp };
    state.records = [local];
    fs.appendFileSync(path.join(tmp, "SKILL.md"), "技".repeat(6000));
    fs.writeFileSync(path.join(tmp, "notes.md"), "资".repeat(1350));
    const other = path.join(tmp, "unrelated");
    expect(pluginRuntime.skillSources(other)).toHaveLength(0);
    expect(pluginRuntime.skillSources(tmp)).toHaveLength(1);
    const tools = pluginRuntime.skillTools("task-pager", tmp);
    const args = { pluginId: record.id, name: "dag-demo" };
    const ctx = { toolCallId: "read", messages: [] };
    const first = await tools.skill_host_read.execute!(args, ctx);
    expect(first).toMatchObject({ offset: 0, nextOffset: 1200 });
    expect(await tools.skill_host_read.execute!({ ...args, offset: 1200 }, ctx))
      .toMatchObject({ content: "技".repeat(1200), offset: 1200, nextOffset: 2400 });
    expect(await tools.skill_host_readResource.execute!({ ...args, resource: "notes.md", offset: 1200 }, ctx))
      .toMatchObject({ content: "资".repeat(150), nextOffset: null });
    await expect(pluginRuntime.skillTools("task-other", other).skill_host_read.execute!(args, ctx)).rejects.toThrow(/无权/);
    for (const changes of [{ enabled: false }, { trusted: false }]) {
      state.records = [{ ...local, ...changes }];
      await expect(tools.skill_host_read.execute!(args, ctx)).rejects.toThrow(/无权/);
      await expect(tools.skill_host_readResource.execute!({ ...args, resource: "notes.md" }, ctx)).rejects.toThrow(/无权/);
    }
    expect(state.audit).toHaveBeenCalledWith(expect.objectContaining({ pluginId: record.id, decision: "denied" }));
  });

  it("停用后 skillPrompt 与读取都拒绝，且不再注入索引并记录拒绝审计", () => {
    record = { ...record, enabled: false };
    state.records = [record];
    expect(pluginRuntime.skillPrompt()).toBe("");
    expect(() => pluginRuntime.readSkill(record.id, "dag-demo")).toThrow(/未启用|撤销信任/);
    expect(state.audit).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: record.id,
      action: "tool_called",
      decision: "denied"
    }));
  });
});
