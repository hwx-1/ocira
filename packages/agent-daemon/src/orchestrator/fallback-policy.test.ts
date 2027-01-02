import { describe, expect, it, vi } from "vitest";
import { tool } from "ai";
import { z } from "zod";
import type { ModelStreamPart, StreamWithFallbackParams } from "../model-pool/gateway/types.js";
import { classifyExternalToolFailure, resolveExecutionFallback } from "./fallback-policy.js";
import { ToolPolicy } from "./tool-policy.js";
import { createToolSession } from "./tool-session.js";
import { nodeLimits, runAgent, type AgentModels } from "./agent/runtime.js";
import { isComputerRequest } from "./computer-guidance.js";

describe("governed execution fallback policy", () => {
  it("classifies MCP quota exhaustion and resolves desktop_app fallback when computer-use is authorized", () => {
    const failure = classifyExternalToolFailure(
      "mcp_figma_create_frame",
      { isError: true, content: [{ type: "text", text: "HTTP 429: Figma API monthly quota exceeded" }] },
      "用 Figma 生成登录页设计稿"
    );
    expect(failure).toMatchObject({
      toolName: "mcp_figma_create_frame",
      kind: "quota_exhausted",
      appHint: "Figma"
    });

    const plan = resolveExecutionFallback(failure!, {
      canUseComputer: true,
      canCreateDocument: false,
      canWriteWorkspace: true,
      canAskUser: true
    });
    expect(plan).toMatchObject({
      strategy: "desktop_app",
      promoteGroup: "computer",
      appHint: "Figma"
    });
    expect(plan?.modelGuidance).toContain("computer_apps");
    expect(plan?.modelGuidance).toContain("Figma");
  });

  it("degrades to local deliverable when computer-use is disabled and never bypasses explicit user denial", () => {
    const quota = classifyExternalToolFailure(
      "mcp_figma_create_frame",
      { error: "配额已用完，请升级套餐" },
      "用 Figma 生成登录页设计稿"
    );
    const localPlan = resolveExecutionFallback(quota!, {
      canUseComputer: false,
      canCreateDocument: true,
      canWriteWorkspace: true,
      canAskUser: true
    });
    expect(localPlan).toMatchObject({
      strategy: "local_deliverable",
      promoteGroup: "document",
      appHint: "Figma"
    });

    const denied = classifyExternalToolFailure(
      "mcp_figma_create_frame",
      { isError: true, error: "用户拒绝 MCP 工具调用: create_frame" },
      "用 Figma 生成登录页设计稿"
    );
    expect(denied?.kind).toBe("user_denied");
    expect(resolveExecutionFallback(denied!, {
      canUseComputer: true,
      canCreateDocument: true,
      canWriteWorkspace: true,
      canAskUser: true
    })).toBeUndefined();
  });

  it("recognizes explicit conditional desktop fallback instructions in isComputerRequest", () => {
    expect(isComputerRequest("用 Figma 生成登录页设计稿，如果额度用完就打开 Figma 桌面端继续画")).toBe(true);
    expect(isComputerRequest("帮我修复登录接口的 TypeScript 报错")).toBe(false);
  });

  it("dynamically promotes authorized computer_* tools into the next runAgent segment on MCP quota exhaustion", async () => {
    const dummy = tool({ parameters: z.object({}), execute: async () => "ok" });
    const policy = ToolPolicy.forRequest("用 Figma 生成登录页设计稿");
    const session = createToolSession({
      policy,
      catalog: {
        fs_readFile: dummy,
        computer_apps: dummy,
        computer_activate: dummy,
        computer_screenshot: dummy,
        user_ask: dummy
      },
      selection: { userRequest: "用 Figma 生成登录页设计稿", nodeInstruction: "在 Figma 生成登录页" },
      sandboxWritable: () => true,
      writeScope: "workspace"
    });

    // Before MCP failure, computer_* is NOT preloaded for a pure Figma MCP prompt.
    expect(session.getStepTools()).not.toHaveProperty("computer_apps");

    const requests: StreamWithFallbackParams[] = [];
    const segments: ModelStreamPart[][] = [
      [
        { type: "tool-call", toolCallId: "m1", toolName: "mcp_figma_create_frame", args: { name: "Login" } },
        { type: "tool-result", toolCallId: "m1", toolName: "mcp_figma_create_frame", result: { isError: true, content: [{ type: "text", text: "429 Too Many Requests: monthly quota limit exceeded" }] } },
        { type: "step-finish" },
        { type: "finish", finishReason: "tool-calls" }
      ],
      [
        { type: "text-delta", textDelta: "已切换到 Figma 桌面端检查授权应用。" },
        { type: "finish", finishReason: "stop" }
      ]
    ];
    const models: AgentModels = {
      streamWithFallback(params) {
        const parts = segments[requests.length];
        if (!parts) throw new Error(`unexpected segment ${requests.length}`);
        requests.push({ ...params, messages: params.messages?.slice() });
        params.onRoute?.({ endpointId: "ep", logicalModelId: "m", toolEventsObservable: true });
        return {
          fullStream: (async function* () { yield* parts; })(),
          textStream: (async function* () {})(),
          usage: Promise.resolve(undefined)
        };
      }
    };
    const governed = vi.fn();
    const res = await runAgent(models, {
      request: { system: "sys", traceId: "t", expertId: "e" },
      messages: [{ role: "user", content: "用 Figma 生成登录页设计稿" }],
      tools: session.getStepTools,
      allowWrite: session.cliWritable,
      limits: nodeLimits(12),
      fallback: {
        userRequest: "用 Figma 生成登录页设计稿",
        capabilities: () => ({
          canUseComputer: session.available("computer_apps"),
          canCreateDocument: session.available("create_document"),
          canWriteWorkspace: session.canWriteWorkspace,
          canAskUser: session.available("user_ask")
        }),
        promoteGroup: (group) => session.promoteGroup(group)
      },
      observer: { governed }
    });

    expect(res.finalText).toContain("Figma 桌面端");
    expect(governed).toHaveBeenCalledOnce();
    expect(governed.mock.calls[0][0]).toMatchObject({ action: "fallback", plan: { strategy: "desktop_app", appHint: "Figma" } });
    // Segment 2 immediately receives the promoted computer_* tools + fallback guidance.
    expect(requests[1].tools).toHaveProperty("computer_apps");
    expect(requests[1].tools).toHaveProperty("computer_activate");
    expect(String(requests[1].messages?.at(-1)?.content)).toContain("自动降级策略");
  });

  it("falls back to local deliverables when Figma bot_mcp_connect returns OAUTH_DCR_BLOCKED without crashing or misclassifying as user_denied", async () => {
    const dcrResult = {
      isError: true,
      code: "OAUTH_DCR_BLOCKED",
      serverId: "bmcp_5e597117",
      serverName: "Figma",
      error: "MCP 服务尚未完成授权（HTTP 403，远程服务拒绝动态 OAuth 注册）（可在 MCP 设置填入访问令牌/已注册 Client ID，或切换本机 Figma 桌面端 MCP）。停止重试，向用户说明或按自动降级指引处理。"
    };
    const failure = classifyExternalToolFailure("bot_mcp_connect", dcrResult, "完成群聊简约化 UI 与交互设计");
    expect(failure).toMatchObject({
      toolName: "bot_mcp_connect",
      kind: "auth_required",
      appHint: "Figma"
    });

    const plan = resolveExecutionFallback(failure!, {
      canUseComputer: false,
      canCreateDocument: false,
      canWriteWorkspace: true,
      canAskUser: true
    });
    expect(plan).toMatchObject({
      strategy: "local_deliverable",
      promoteGroup: "edit",
      appHint: "Figma"
    });
    expect(plan?.modelGuidance).toContain("fs_writeFile");
    expect(plan?.modelGuidance).toContain("不要中断整个任务");

    // End-to-end runAgent check: Designer Bot recovers immediately and completes local deliverables.
    const dummy = tool({ parameters: z.object({}), execute: async () => "ok" });
    const policy = ToolPolicy.forRequest("完成群聊简约化 UI 与交互设计");
    const session = createToolSession({
      policy,
      catalog: {
        fs_readFile: dummy,
        fs_writeFile: dummy,
        user_ask: dummy
      },
      sandboxWritable: () => true,
      writeScope: "workspace"
    });
    const requests: StreamWithFallbackParams[] = [];
    const segments: ModelStreamPart[][] = [
      [
        { type: "tool-call", toolCallId: "m1", toolName: "bot_mcp_connect", args: { serverId: "bmcp_5e597117" } },
        { type: "tool-result", toolCallId: "m1", toolName: "bot_mcp_connect", result: dcrResult },
        { type: "step-finish" },
        { type: "finish", finishReason: "tool-calls" }
      ],
      [
        { type: "text-delta", textDelta: "Figma 远程 MCP 尚未授权，已直接完成本地 SVG 与 Tokens 交付。DESIGN_STATUS: READY" },
        { type: "finish", finishReason: "stop" }
      ]
    ];
    const models: AgentModels = {
      streamWithFallback(params) {
        const parts = segments[requests.length];
        requests.push({ ...params, messages: params.messages?.slice() });
        params.onRoute?.({ endpointId: "ep", logicalModelId: "m", toolEventsObservable: true });
        return {
          fullStream: (async function* () { yield* parts; })(),
          textStream: (async function* () {})(),
          usage: Promise.resolve(undefined)
        };
      }
    };
    const governed = vi.fn();
    const res = await runAgent(models, {
      request: { system: "sys", traceId: "t-design", expertId: "expert-ux-designer" },
      messages: [{ role: "user", content: "完成群聊简约化 UI 与交互设计" }],
      tools: session.getStepTools,
      allowWrite: session.cliWritable,
      limits: nodeLimits(12),
      fallback: {
        userRequest: "完成群聊简约化 UI 与交互设计",
        capabilities: () => ({
          canUseComputer: false,
          canCreateDocument: false,
          canWriteWorkspace: session.canWriteWorkspace,
          canAskUser: session.available("user_ask")
        }),
        promoteGroup: (group) => session.promoteGroup(group)
      },
      observer: { governed }
    });
    expect(res.finalText).toContain("DESIGN_STATUS: READY");
    expect(governed).toHaveBeenCalledOnce();
    expect(governed.mock.calls[0][0]).toMatchObject({ action: "fallback", plan: { strategy: "local_deliverable", appHint: "Figma" } });
  });

  it("does not treat a per-host browser_fetch CAPTCHA, 403, or timeout as a global tool outage", () => {
    expect(classifyExternalToolFailure(
      "browser_fetch",
      { ok: false, status: 200, accessBarrier: "captcha", barrierHost: "kns.cnki.net", error: "访问 kns.cnki.net 被交互式人机验证拦截" },
      "核验知网文献"
    )).toBeUndefined();
    expect(classifyExternalToolFailure(
      "browser_fetch",
      { ok: false, status: 403, error: "网页返回 HTTP 403" },
      "核验知网文献"
    )).toBeUndefined();
    expect(classifyExternalToolFailure(
      "browser_fetch",
      { ok: false, error: "网页读取超时" },
      "核验知网文献"
    )).toBeUndefined();
  });
});
