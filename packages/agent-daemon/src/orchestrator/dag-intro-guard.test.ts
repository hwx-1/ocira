import { describe, expect, it, vi } from "vitest";

// 隔离 dag-engine 的重依赖副作用，仅验证「开场白空转」识别纯函数。
vi.mock("../db/sqlite.js", () => ({
  daemonDb: {
    getTask: () => undefined,
    getBot: () => undefined,
    upsertDagNode: vi.fn(),
    recordUsage: vi.fn()
  }
}));
vi.mock("../experts/loader.js", () => ({
  expertRegistry: { getExpert: () => undefined, listExperts: () => [] },
  rankExperts: () => [],
  resolveExpertCandidate: () => undefined,
  hasCapability: () => false
}));
vi.mock("../model-pool/gateway.js", () => ({ modelPool: { streamWithFallback: vi.fn() } }));
vi.mock("../system/settings.js", () => ({ engineSettings: { get: () => ({ execution: { maxNodesPerTask: 1 } }) } }));
vi.mock("../system/directives.js", () => ({ buildDirectives: () => "" }));
vi.mock("../model-provider-runtime/global.js", () => ({ providerRegistry: { generate: vi.fn() } }));

import { isIntroOnlyOutput, isTransientModelLinkError } from "./dag-engine.js";

describe("isIntroOnlyOutput", () => {
  it("识别中英文开场白空转", () => {
    expect(isIntroOnlyOutput("I'll start by exploring the project structure to find the chat message list.")).toBe(true);
    expect(isIntroOnlyOutput("我先熟悉一下工作目录。")).toBe(true);
    expect(isIntroOnlyOutput("我需要先摸清项目结构和现有滚动逻辑。")).toBe(true);
    expect(isIntroOnlyOutput("Let me check the repository status first.")).toBe(true);
  });

  it("不把真实结论或长正文误判为空转", () => {
    expect(isIntroOnlyOutput("")).toBe(false);
    expect(isIntroOnlyOutput("已修复滚动逻辑：切换会话时强制滚动到底部，并通过构建与回归测试。")).toBe(false);
    expect(isIntroOnlyOutput("我先查看改动。" + "后续完成了大量实际工作并给出完整结论。".repeat(12))).toBe(false);
  });
});

describe("isTransientModelLinkError", () => {
  it("识别上游连接重置/超时类错误", () => {
    expect(
      isTransientModelLinkError(
        "TypeError: ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch()"
      )
    ).toBe(true);
    expect(isTransientModelLinkError("TypeError: fetch failed caused by: other side closed")).toBe(true);
    expect(isTransientModelLinkError("Error: socket hang up")).toBe(true);
    expect(isTransientModelLinkError("ConnectTimeoutError: UND_ERR_CONNECT_TIMEOUT")).toBe(true);
  });

  it("不把代码缺陷误判为网络波动", () => {
    expect(isTransientModelLinkError("TypeError: Cannot read properties of undefined (reading 'id')")).toBe(false);
    expect(isTransientModelLinkError("AI_ToolExecutionError: Error executing tool fs_readFile: 未知的根目录: /tmp/x")).toBe(false);
    expect(isTransientModelLinkError("[VERIFY_FAILED] 单测 3 个用例失败")).toBe(false);
  });
});