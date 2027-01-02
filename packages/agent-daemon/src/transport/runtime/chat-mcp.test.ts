import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { WebSocket } from "ws";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "chat-mcp-"));
const fixture = fileURLToPath(new URL("../../mcp/fixtures/server.mjs", import.meta.url));
let db: typeof import("../../db/sqlite.js").daemonDb;
let ChatMcp: typeof import("./chat-mcp.js").ChatMcp;
let engineSettings: typeof import("../../system/settings.js").engineSettings;
let botMcp: typeof import("../../system/bot-mcp.js");
let MCP_GRANT_PRESETS: typeof import("../../mcp/presets.js").MCP_GRANT_PRESETS;
let bot: { id: string; directory: string };

beforeAll(async () => {
  vi.stubEnv("MYAGENT_HOME", home);
  vi.stubEnv("DAEMON_DB_PATH", path.join(home, "local.db"));
  vi.stubEnv("EXPERTS_DIR", path.join(home, "experts"));
  ({ daemonDb: db } = await import("../../db/sqlite.js"));
  ({ ChatMcp } = await import("./chat-mcp.js"));
  ({ engineSettings } = await import("../../system/settings.js"));
  botMcp = await import("../../system/bot-mcp.js");
  ({ MCP_GRANT_PRESETS } = await import("../../mcp/presets.js"));
  const { defaultBotDirectory } = await import("../../system/bot-store.js");
  bot = { id: "design-bot", directory: defaultBotDirectory("design-bot") };
  db.createBot({ ...bot, name: "DesignBot", persona: "UI 设计师", avatar: "", preferredModelId: null });
});

afterAll(async () => {
  (await import("../../experts/loader.js")).expertRegistry.close();
  db?.db.close();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

function createHarness() {
  const ws = {} as WebSocket;
  const sent: Record<string, unknown>[] = [];
  const connections = {
    clients: new Set<WebSocket>([ws]),
    agentOwner: () => "desktop-owner",
    isAuthed: () => true,
    sendTo: (_client: WebSocket, payload: Record<string, unknown>) => {
      sent.push(payload);
    }
  };
  const presets = {
    ...MCP_GRANT_PRESETS,
    "figma-remote": {
      ...MCP_GRANT_PRESETS["figma-remote"],
      transport: "stdio" as const,
      url: undefined,
      command: process.execPath,
      args: [fixture]
    },
    github: {
      ...MCP_GRANT_PRESETS.github,
      transport: "stdio" as const,
      url: undefined,
      command: process.execPath,
      args: [fixture]
    },
    notion: {
      ...MCP_GRANT_PRESETS.notion,
      transport: "stdio" as const,
      url: undefined,
      command: process.execPath,
      args: [fixture]
    }
  };
  const updatedBots: string[] = [];
  const chatMcp = new ChatMcp(connections as never, {
    presets,
    skipLocalAmbient: true,
    connectorOverrides: {
      feishu: {
        transport: "stdio",
        url: undefined,
        command: process.execPath,
        args: [fixture]
      }
    },
    onBotUpdated: (id) => updatedBots.push(id)
  });
  const resolveLast = (
    approved: boolean,
    scope?: "once" | "server-readonly" | "tool" | "session" | "permanent-readonly" | "permanent-tool"
  ) => {
    const last = [...sent].reverse().find(e => e.type === "mcp.grant" || e.type === "mcp.review");
    if (!last) throw new Error("No pending review event");
    let replyValue: unknown;
    void chatMcp.routes["bot.mcp.resolve"]!({
      method: "bot.mcp.resolve",
      params: { approvalId: last.approvalId, approved, ...(scope ? { scope } : {}) },
      ws,
      clientOwner: () => "desktop-owner",
      reply: (v: unknown) => { replyValue = v; }
    } as never);
    return replyValue;
  };
  const resolveLastConnector = (payload: {
    approved: boolean;
    bearerToken?: string;
    env?: Record<string, string>;
    config?: Record<string, string>;
    confirmed?: boolean;
  }) => {
    const last = [...sent].reverse().find(e => e.type === "mcp.connector");
    if (!last) throw new Error("No pending connector event");
    let replyValue: unknown;
    void chatMcp.routes["bot.mcp.connectorResolve"]!({
      method: "bot.mcp.connectorResolve",
      params: { approvalId: last.approvalId, ...payload },
      ws,
      clientOwner: () => "desktop-owner",
      reply: (v: unknown) => { replyValue = v; }
    } as never);
    return replyValue;
  };
  return { chatMcp, sent, ws, updatedBots, resolveLast, resolveLastConnector };
}

const callCtx = (toolCallId: string) => ({ toolCallId, messages: [] });

describe("ChatMcp auto-configuration and settings gate", () => {
  it("reaches settingsGate when sandbox/network mcpBlocker() is active for Figma/MCP requests, without polluting casual chats", async () => {
    const { chatMcp, sent } = createHarness();
    const sessionId = "cs_settings_gate";
    db.appendChatTurn({ sessionId, botId: bot.id, newTitle: "Test", messages: [{ role: "user", content: "use figma" }] });
    engineSettings.update({ sandbox: { mode: "read-only" } });
    try {
      const controller = new AbortController();
      const casual = chatMcp.open({
        id: "turn-casual", owner: "desktop-owner", signal: controller.signal, sessionId, botId: bot.id,
        request: "你好", system: "", supportsTools: true
      });
      expect(casual.tools).toBeUndefined();
      expect(casual.rule).toBe("");

      const blocked = chatMcp.open({
        id: "turn-blocked", owner: "desktop-owner", signal: controller.signal, sessionId, botId: bot.id,
        request: "你用 Figma MCP 来设计", system: "", supportsTools: true
      });
      expect(blocked.tools?.request_mcp_access).toBeDefined();
      expect(blocked.rule).toContain("request_mcp_access");
      expect(blocked.rule).toContain("只读");
      const res = await blocked.tools!.request_mcp_access.execute!({}, callCtx("settings"));
      expect(res).toMatchObject({ requested: true });
      expect(sent.some(e => e.type === "mcp.settings")).toBe(true);

      sent.length = 0;
      engineSettings.update({ sandbox: { mode: "workspace-write", networkMode: "off" } });
      const offline = chatMcp.open({
        id: "turn-offline", owner: "desktop-owner", signal: controller.signal, sessionId, botId: bot.id,
        request: "你用 Figma MCP 来设计", system: "", supportsTools: true
      });
      expect(offline.tools?.request_mcp_access).toBeDefined();
      expect(offline.rule).toContain("网络策略");
    } finally {
      engineSettings.reset("sandbox");
    }
  });

  it.each(["workspace-write", "full-access"] as const)(
    "connects enabled MCP servers under %s + never and enforces independent mcpApproval on tool calls",
    async mode => {
      const { chatMcp, sent, ws } = createHarness();
      const sessionId = `cs_never_${mode}`;
      db.appendChatTurn({ sessionId, botId: bot.id, newTitle: "Never", messages: [{ role: "user", content: "use figma" }] });
      const saved = botMcp.saveUserMcpServer({
        name: `NeverFixture-${mode}`, transport: "stdio", command: process.execPath, args: [fixture]
      });
      engineSettings.update({ sandbox: { mode, networkMode: "full" }, approval: { policy: "never", mcpApproval: "ask" } });
      try {
        // 1) Connection management RPC (user.mcp.connect) is NOT blocked by never policy.
        let connectReply: unknown;
        await chatMcp.routes["user.mcp.connect"]!({
          method: "user.mcp.connect",
          params: { id: saved.id, confirmed: true },
          ws,
          clientOwner: () => "desktop-owner",
          reply: (v: unknown) => { connectReply = v; }
        } as never);
        expect(connectReply).toMatchObject({ connected: true, count: expect.any(Number) });

        // 2) Enabled server handshake (bot_mcp_connect) succeeds under never without popping modals;
        //    tool execution follows independent mcpApproval while request_mcp_access stays denied.
        const controller = new AbortController();
        const turn = chatMcp.open({
          id: `turn-never-${mode}`, owner: "desktop-owner", signal: controller.signal, sessionId, botId: bot.id,
          request: "你用 Figma MCP 来设计", system: "", supportsTools: true
        });
        try {
          expect(turn.tools?.bot_mcp_connect).toBeDefined();
          expect(turn.tools?.request_mcp_access).toBeDefined();
          expect(sent.some(e => e.type === "mcp.settings")).toBe(false);

          const grantRes = await turn.tools!.request_mcp_access.execute!({ target: "figma-remote" }, callCtx("never-grant"));
          expect(grantRes).toMatchObject({ granted: false, message: expect.stringContaining("从不询问") });

          const connectRes = await turn.tools!.bot_mcp_connect.execute!({ serverId: saved.id }, callCtx("never-connect"));
          expect(connectRes).toMatchObject({ serverId: saved.id, total: 2 });
          const echoTool = connectRes.loaded.find((name: string) => name.endsWith("_echo"));
          const writeTool = connectRes.loaded.find((name: string) => name.endsWith("_write_marker"));
          expect(echoTool).toBeDefined();
          expect(writeTool).toBeDefined();

          // mcpApproval = "ask": both read-only and write tool calls are denied under never.
          const askEcho = await turn.tools!.bot_mcp_call.execute!(
            { serverId: saved.id, name: echoTool, args: { text: "denied-ask" } },
            callCtx("ask-echo")
          );
          expect(askEcho).toMatchObject({ isError: true, error: expect.stringContaining("从不询问") });
          const askWrite = await turn.tools!.bot_mcp_call.execute!(
            { serverId: saved.id, name: writeTool, args: { text: "nope" } },
            callCtx("ask-write")
          );
          expect(askWrite).toMatchObject({ isError: true, error: expect.stringContaining("从不询问") });

          // mcpApproval = "read-only": echo auto-allows, write_marker stays denied under never.
          engineSettings.update({ approval: { mcpApproval: "read-only" } });
          const roEcho = await turn.tools!.bot_mcp_call.execute!(
            { serverId: saved.id, name: echoTool, args: { text: "ok-ro" } },
            callCtx("ro-echo")
          );
          expect(roEcho).toEqual({ content: [{ type: "text", text: "ok-ro" }] });
          const roWrite = await turn.tools!.bot_mcp_call.execute!(
            { serverId: saved.id, name: writeTool, args: { text: "nope" } },
            callCtx("ro-write")
          );
          expect(roWrite).toMatchObject({ isError: true, error: expect.stringContaining("从不询问") });

          // mcpApproval = "auto": both read-only and write tools auto-allow, while grant stays denied.
          engineSettings.update({ approval: { mcpApproval: "auto" } });
          const autoWrite = await turn.tools!.bot_mcp_call.execute!(
            { serverId: saved.id, name: writeTool, args: { text: "written" } },
            callCtx("auto-write")
          );
          expect(autoWrite).toEqual({ content: [{ type: "text", text: "write:written" }] });
          const autoGrant = await turn.tools!.request_mcp_access.execute!({ target: "figma-remote" }, callCtx("auto-grant"));
          expect(autoGrant).toMatchObject({ granted: false, message: expect.stringContaining("从不询问") });

          expect(sent.some(e => e.type === "mcp.grant" || e.type === "mcp.review")).toBe(false);
        } finally {
          turn.close?.();
        }
      } finally {
        engineSettings.reset("sandbox");
        engineSettings.reset("approval");
        botMcp.deleteUserMcpServer(saved.id);
      }
    }
  );

  it("configures, connects, and returns serverId + loaded tools in one grant step for Bot chat", async () => {
    const { chatMcp, sent, updatedBots, resolveLast } = createHarness();
    const sessionId = "cs_bot_figma";
    db.appendChatTurn({ sessionId, botId: bot.id, newTitle: "Figma", messages: [{ role: "user", content: "用 Figma MCP 设计色彩" }] });
    const controller = new AbortController();
    const turn = chatMcp.open({
      id: "turn-bot-figma", owner: "desktop-owner", signal: controller.signal, sessionId, botId: bot.id,
      request: "你用 Figma MCP 来给我设计一套色彩样式", system: "", supportsTools: true
    });
    try {
      expect(turn.tools?.request_mcp_access).toBeDefined();
      expect(turn.tools?.bot_mcp_connect).toBeDefined();
      expect(turn.tools?.bot_mcp_call).toBeDefined();
      expect(turn.rule).toContain("request_mcp_access");
      expect(turn.rule).not.toContain("本轮没有可发现的 MCP 服务");

      const grantPromise = turn.tools!.request_mcp_access.execute!({ target: "figma-remote" }, callCtx("grant"));
      await vi.waitFor(() => expect(sent.some(e => e.type === "mcp.grant")).toBe(true));
      expect(resolveLast(true)).toEqual({ resolved: true });
      const granted = await grantPromise;
      expect(granted).toMatchObject({
        granted: true,
        connected: true,
        serverName: "Figma"
      });
      expect(granted.serverId).toMatch(/^bmcp_/);
      expect(granted.loaded.some((name: string) => name.endsWith("_echo"))).toBe(true);
      expect(sent.filter(e => e.type === "mcp.review")).toHaveLength(0);
      expect(updatedBots).toEqual([bot.id]);
      expect(botMcp.listBotMcpServers(bot)).toHaveLength(1);

      const echoTool = granted.loaded.find((name: string) => name.endsWith("_echo"));
      const callPromise = turn.tools!.bot_mcp_call.execute!(
        { serverId: granted.serverId, name: echoTool, args: { text: "orica-chat" } },
        callCtx("call-echo")
      );
      await vi.waitFor(() => expect(sent.some(e => e.type === "mcp.review")).toBe(true));
      expect(resolveLast(true)).toEqual({ resolved: true });
      const callResult = await callPromise;
      expect(callResult).toEqual({ content: [{ type: "text", text: "orica-chat" }] });
    } finally {
      turn.close?.();
    }
  });

  it("supports one-step Figma MCP auto-configuration in solo chat without a Bot", async () => {
    const { chatMcp, sent, resolveLast } = createHarness();
    const sessionId = "cs_solo_figma";
    db.appendChatTurn({ sessionId, newTitle: "Solo", messages: [{ role: "user", content: "用 Figma MCP" }] });
    const controller = new AbortController();
    const turn = chatMcp.open({
      id: "turn-solo-figma", owner: "desktop-owner", signal: controller.signal, sessionId,
      request: "你用 Figma MCP 来设计色彩样式", system: "", supportsTools: true
    });
    try {
      expect(turn.tools?.request_mcp_access).toBeDefined();
      const grantPromise = turn.tools!.request_mcp_access.execute!({ target: "figma-remote" }, callCtx("solo-grant"));
      await vi.waitFor(() => expect(sent.some(e => e.type === "mcp.grant")).toBe(true));
      expect(resolveLast(true)).toEqual({ resolved: true });
      const granted = await grantPromise;
      expect(granted).toMatchObject({ granted: true, connected: true, serverName: "Figma" });
      expect(botMcp.listUserMcpServers()).toHaveLength(1);
    } finally {
      turn.close?.();
    }
  });

  it("supports mainstream MCP auto-configuration (Notion) and user.mcp.inspect in chat", async () => {
    const { chatMcp, sent, ws, resolveLast } = createHarness();
    const sessionId = "cs_solo_notion";
    db.appendChatTurn({ sessionId, newTitle: "Notion", messages: [{ role: "user", content: "用 Notion MCP 查文档" }] });
    const controller = new AbortController();
    const turn = chatMcp.open({
      id: "turn-solo-notion", owner: "desktop-owner", signal: controller.signal, sessionId,
      request: "帮我用 Notion MCP 读取项目规格文档", system: "", supportsTools: true
    });
    try {
      expect(turn.tools?.request_mcp_access).toBeDefined();
      expect(turn.rule).toContain("notion");
      const grantPromise = turn.tools!.request_mcp_access.execute!({ target: "notion" }, callCtx("notion-grant"));
      await vi.waitFor(() => expect(sent.some(e => e.type === "mcp.grant" && e.service === "notion")).toBe(true));
      expect(resolveLast(true)).toEqual({ resolved: true });
      const granted = await grantPromise;
      expect(granted).toMatchObject({ granted: true, connected: true, serverName: "Notion" });
      const savedNotion = botMcp.listUserMcpServers().find(item => item.name === "Notion");
      expect(savedNotion).toBeDefined();

      let inspectReply: unknown;
      const inspectPromise = chatMcp.routes["user.mcp.inspect"]!({
        method: "user.mcp.inspect",
        params: { id: savedNotion!.id },
        ws,
        clientOwner: () => "desktop-owner",
        reply: (value: unknown) => { inspectReply = value; }
      } as never);
      await vi.waitFor(() => expect(sent.some(e => e.type === "mcp.review" && e.label === "全局 MCP")).toBe(true));
      expect(resolveLast(true)).toEqual({ resolved: true });
      await inspectPromise;
      expect(inspectReply).toMatchObject({ count: 2, tools: ["echo", "write_marker"] });
    } finally {
      turn.close?.();
    }
  });

  it("user.mcp.connect auto-connects without redundant mcp.review, tracks live status, and prompts for missing credentials", async () => {
    const { chatMcp, sent, ws } = createHarness();
    const { getUserMcpStatus, resetAllUserMcpStatuses } = await import("../../mcp/user-mcp-status.js");
    resetAllUserMcpStatuses();

    // 1. Credentials-required preset without stored token returns needsCredentials without creating an empty server.
    const beforeCount = botMcp.listUserMcpServers().length;
    let githubReply: unknown;
    await chatMcp.routes["user.mcp.connect"]!({
      method: "user.mcp.connect",
      params: { presetId: "github" },
      ws,
      clientOwner: () => "desktop-owner",
      reply: (value: unknown) => { githubReply = value; }
    } as never);
    expect(githubReply).toMatchObject({ connected: false, needsCredentials: true, presetId: "github", server: null });
    expect(botMcp.listUserMcpServers()).toHaveLength(beforeCount);

    // 2. Stdio server requires desktop confirmation flag, then auto-enables and connects with zero redundant mcp.review popup.
    const disabledLocal = botMcp.saveUserMcpServer({
      name: "Fixture Connect",
      transport: "stdio",
      command: process.execPath,
      args: [fixture],
      enabled: false
    });
    await expect(
      chatMcp.routes["user.mcp.connect"]!({
        method: "user.mcp.connect",
        params: { id: disabledLocal.id },
        ws,
        clientOwner: () => "desktop-owner",
        reply: () => {}
      } as never)
    ).rejects.toThrow("请先确认启动本机 MCP 命令");

    let connectReply: unknown;
    await chatMcp.routes["user.mcp.connect"]!({
      method: "user.mcp.connect",
      params: { id: disabledLocal.id, confirmed: true },
      ws,
      clientOwner: () => "desktop-owner",
      reply: (value: unknown) => { connectReply = value; }
    } as never);
    expect(sent.some(e => e.type === "mcp.review")).toBe(false);
    expect(connectReply).toMatchObject({
      connected: true,
      count: 2,
      tools: ["echo", "write_marker"],
      server: { id: disabledLocal.id, enabled: true }
    });
    expect(getUserMcpStatus(disabledLocal.id)).toMatchObject({
      state: "connected",
      toolCount: 2,
      tools: ["echo", "write_marker"]
    });
  });
});

describe("Figma connection repair", () => {
  const remote = "https://mcp.figma.com/mcp";
  const desktop = "http://127.0.0.1:3845/mcp";
  function service(name: string, url = remote) {
    return botMcp.saveUserMcpServer({ name, url, transport: "http", enabled: true });
  }
  function harness() {
    const { chatMcp, ws } = createHarness();
    return async (params: Record<string, unknown>) => {
      let result: unknown;
      await chatMcp.routes["user.mcp.connect"]!({
        method: "user.mcp.connect", params, ws, clientOwner: () => "desktop-owner",
        reply: (value: unknown) => { result = value; }
      } as never);
      return result;
    };
  }
  const change = (record: ReturnType<typeof service>, presetId = "figma-desktop") => ({
    id: record.id, switchFigma: true, presetId, previousUrl: record.url, previousUpdatedAt: record.updatedAt
  });
  const tool = (name: string, destructive = false) => ({
    pluginId: "fixture", serverName: "test", qualifiedId: "mcp:fixture:" + name,
    modelFunctionName: "mcp_fixture_" + name, name, annotations: { readOnlyHint: true, destructiveHint: destructive }
  });

  it("probes desktop without credentials, rejects untrusted write hints and keeps one service when switching back", async () => {
    const { McpManager } = await import("../../mcp/registry.js");
    const start = vi.spyOn(McpManager.prototype, "startServer").mockResolvedValue([
      tool("get_screenshot"), tool("use_figma"), tool("get_metadata", true)
    ]);
    const row = service("Figma QA");
    const connect = harness();
    try {
      const before = botMcp.listUserMcpServers().length;
      await expect(connect(change(row))).resolves.toMatchObject({
        connected: true, tools: ["get_screenshot"], count: 1, server: { id: row.id, name: row.name, url: desktop }
      });
      expect(start).toHaveBeenCalledWith(expect.objectContaining({
        url: desktop, useAuthStore: false, openBrowser: undefined, timeoutMs: 8000
      }));
      expect(botMcp.listUserMcpServers()).toHaveLength(before);
      await expect(connect(change(row))).rejects.toThrow("配置已变化");
      const newRow = botMcp.listUserMcpServers().find(s => s.id === row.id)!;
      await expect(connect(change(newRow, "figma-remote"))).resolves.toMatchObject({
        connected: true, server: { id: row.id, name: row.name, url: remote }
      });
      expect(start).toHaveBeenLastCalledWith(expect.objectContaining({ url: remote, useAuthStore: true }));
    } finally { start.mockRestore(); botMcp.deleteUserMcpServer(row.id); }
  });

  it("keeps the original config and previous error if the probe fails, is empty, blocked or superseded", async () => {
    const { McpManager } = await import("../../mcp/registry.js");
    const { getUserMcpStatus, setUserMcpStatus } = await import("../../mcp/user-mcp-status.js");
    const start = vi.spyOn(McpManager.prototype, "startServer").mockResolvedValue([]);
    const row = service("Figma failed probe");
    const connect = harness();
    const previous = setUserMcpStatus(row.id, { state: "error", lastError: "HTTP 403", updatedAt: 1 });
    try {
      engineSettings.update({ sandbox: { mode: "read-only" } });
      await expect(connect(change(row))).rejects.toThrow(/只读/);
      expect(start).not.toHaveBeenCalled();
      engineSettings.reset("sandbox");
      start.mockRejectedValueOnce(new Error("unavailable"));
      await expect(connect(change(row))).rejects.toThrow();
      await expect(connect(change(row))).rejects.toThrow("未发现可用");
      expect(getUserMcpStatus(row.id)).toEqual(previous);
      start.mockImplementationOnce(async () => {
        setUserMcpStatus(row.id, { state: "connected", toolCount: 9, updatedAt: 10 });
        return [tool("get_screenshot")];
      });
      await expect(connect(change(row))).rejects.toThrow();
      expect(getUserMcpStatus(row.id)?.toolCount).toBe(9);
      expect(botMcp.listUserMcpServers().find(s => s.id === row.id)).toEqual(row);
    } finally { engineSettings.reset("sandbox"); start.mockRestore(); botMcp.deleteUserMcpServer(row.id); }
  });

  it("does not auto-switch lookalike URLs, disabled, deleted or duplicated endpoints", async () => {
    const { McpManager } = await import("../../mcp/registry.js");
    const start = vi.spyOn(McpManager.prototype, "startServer").mockResolvedValue([]);
    const fake = service("Figma untrusted", remote + "?other=1");
    const local = service("Figma local", desktop);
    const row = service("Figma existing");
    const connect = harness();
    try {
      await expect(connect(change(fake))).rejects.toThrow("配置已变化");
      await expect(connect(change(row))).rejects.toThrow("已配置此连接方式");
      const disabled = botMcp.saveUserMcpServer({ ...row, enabled: false });
      await expect(connect(change(disabled))).rejects.toThrow("配置已变化");
      botMcp.deleteUserMcpServer(row.id);
      await expect(connect(change(row))).rejects.toThrow("已移除");
      expect(start).not.toHaveBeenCalled();
    } finally {
      start.mockRestore();
      for (const s of [fake, local, row]) botMcp.deleteUserMcpServer(s.id);
    }
  });

  it("remembers granular conversation-scoped grants (server-readonly and tool) and respects restricted-network allowlists", async () => {
    const { mcpBlockerForServer } = await import("../mcp-access.js");
    engineSettings.update({
      sandbox: {
        mode: "workspace-write",
        networkMode: "restricted",
        allowedDomains: ["mcp.linear.app"],
        blockedDomains: ["blocked.example.com"]
      }
    });
    try {
      expect(mcpBlockerForServer({ transport: "stdio" })).toBeUndefined();
      expect(mcpBlockerForServer({ transport: "http", url: "http://127.0.0.1:3845/mcp" })).toBeUndefined();
      expect(mcpBlockerForServer({ transport: "http", url: "https://mcp.linear.app/mcp" })).toBeUndefined();
      expect(mcpBlockerForServer({ transport: "http", url: "https://unlisted.example.org/mcp" })).toBe("offline");
      expect(mcpBlockerForServer({ transport: "http", url: "https://blocked.example.com/mcp" })).toBe("offline");
    } finally {
      engineSettings.reset("sandbox");
    }

    const { chatMcp, sent, resolveLast } = createHarness();
    const sessionId = "cs_granular_grants";
    db.appendChatTurn({ sessionId, botId: bot.id, newTitle: "Granular", messages: [{ role: "user", content: "test" }] });
    const srv = botMcp.saveUserMcpServer({
      name: "GranularFixture", transport: "stdio", command: process.execPath, args: [fixture]
    });
    engineSettings.update({ approval: { policy: "by-risk", mcpApproval: "ask" } });
    const controller = new AbortController();
    const turn = chatMcp.open({
      id: "turn-granular", owner: "desktop-owner", signal: controller.signal, sessionId, botId: bot.id,
      request: "用 MCP 查一下", system: "", supportsTools: true
    });
    try {
      const conn = await turn.tools!.bot_mcp_connect.execute!({ serverId: srv.id }, callCtx("c1"));
      const echoTool = conn.loaded.find((n: string) => n.endsWith("_echo"));
      const writeTool = conn.loaded.find((n: string) => n.endsWith("_write_marker"));

      // 1st read-only call prompts; user grants "server-readonly".
      const call1 = turn.tools!.bot_mcp_call.execute!({ serverId: srv.id, name: echoTool, args: { text: "one" } }, callCtx("e1"));
      await vi.waitFor(() => expect(sent.filter(e => e.type === "mcp.review")).toHaveLength(1));
      expect(sent.find(e => e.type === "mcp.review")).toMatchObject({ readOnlyMcp: true, toolName: "echo" });
      resolveLast(true, "server-readonly");
      expect(await call1).toEqual({ content: [{ type: "text", text: "one" }] });

      // 2nd read-only call with different args executes immediately with ZERO new modal!
      const call2 = await turn.tools!.bot_mcp_call.execute!({ serverId: srv.id, name: echoTool, args: { text: "two" } }, callCtx("e2"));
      expect(call2).toEqual({ content: [{ type: "text", text: "two" }] });
      expect(sent.filter(e => e.type === "mcp.review")).toHaveLength(1);

      // Write call STILL prompts; user grants "tool".
      const write1 = turn.tools!.bot_mcp_call.execute!({ serverId: srv.id, name: writeTool, args: { text: "w1" } }, callCtx("w1"));
      await vi.waitFor(() => expect(sent.filter(e => e.type === "mcp.review")).toHaveLength(2));
      resolveLast(true, "tool");
      expect(await write1).toEqual({ content: [{ type: "text", text: "write:w1" }] });

      // 2nd write call on same tool executes immediately with ZERO new modal!
      const write2 = await turn.tools!.bot_mcp_call.execute!({ serverId: srv.id, name: writeTool, args: { text: "w2" } }, callCtx("w2"));
      expect(write2).toEqual({ content: [{ type: "text", text: "write:w2" }] });
      expect(sent.filter(e => e.type === "mcp.review")).toHaveLength(2);
    } finally {
      turn.close?.();
      engineSettings.reset("approval");
      botMcp.deleteUserMcpServer(srv.id);
    }
  });

  it("blocks required configFields presets when no workspace exists, auto-grants GitHub with zero PAT, and completes inline mcp.connector setup for Feishu in the same live turn", async () => {
    const { chatMcp, sent, ws, resolveLast, resolveLastConnector } = createHarness();
    const { getMcpAuthStatus, mcpAuthKey } = await import("../../mcp/oauth-store.js");

    // 1. Filesystem preset requires allowedDir when no registered workspace exists: returns needsConfig without creating a broken server.
    const before = botMcp.listUserMcpServers().length;
    let fsReply: unknown;
    await chatMcp.routes["user.mcp.connect"]!({
      method: "user.mcp.connect",
      params: { presetId: "filesystem" },
      ws,
      clientOwner: () => "desktop-owner",
      reply: (v: unknown) => { fsReply = v; }
    } as never);
    expect(fsReply).toMatchObject({ connected: false, needsCredentials: true, needsConfig: true, presetId: "filesystem", server: null });
    expect(botMcp.listUserMcpServers()).toHaveLength(before);

    // 2. GitHub is now autoGrantable: requesting GitHub MCP in chat grants & connects with 1 click (NO manual PAT prompt!).
    const ghSessionId = "cs_github_auto_grant";
    db.appendChatTurn({ sessionId: ghSessionId, botId: bot.id, newTitle: "GitHub", messages: [{ role: "user", content: "用 GitHub MCP" }] });
    const ghTurn = chatMcp.open({
      id: "turn-gh-auto", owner: "desktop-owner", signal: new AbortController().signal, sessionId: ghSessionId,
      request: "帮我用 GitHub MCP 查看最近的 PR", system: "", supportsTools: true
    });
    let savedGhId: string | undefined;
    try {
      expect(ghTurn.tools?.request_mcp_access).toBeDefined();
      const ghGrant = ghTurn.tools!.request_mcp_access.execute!({ target: "github" }, callCtx("gh-auto"));
      await vi.waitFor(() => expect(sent.some(e => e.type === "mcp.grant" && e.service === "github")).toBe(true));
      expect(resolveLast(true)).toEqual({ resolved: true });
      const ghResult = await ghGrant;
      expect(ghResult).toMatchObject({ granted: true, connected: true, serverName: "GitHub" });
      savedGhId = ghResult.serverId;
    } finally {
      ghTurn.close?.();
      if (savedGhId) botMcp.deleteUserMcpServer(savedGhId);
    }

    // 3. Requesting unconfigured Feishu MCP in chat opens an inline mcp.connector card,
    //    saves credentials strictly into 0600 vault, and auto-connects within the SAME live turn!
    const sessionId = "cs_feishu_connector";
    db.appendChatTurn({ sessionId, botId: bot.id, newTitle: "Feishu", messages: [{ role: "user", content: "用飞书 MCP" }] });
    const controller = new AbortController();
    const feishuTurn = chatMcp.open({
      id: "turn-feishu-connector", owner: "desktop-owner", signal: controller.signal, sessionId,
      request: "帮我用飞书 MCP 搜索云文档", system: "", supportsTools: true
    });
    let savedFeishuId: string | undefined;
    try {
      expect(feishuTurn.tools?.request_mcp_access).toBeDefined();
      const connectPromise = feishuTurn.tools!.request_mcp_access.execute!({ target: "feishu" }, callCtx("feishu-inline"));
      await vi.waitFor(() => expect(sent.some(e => e.type === "mcp.connector" && e.presetId === "feishu")).toBe(true));
      expect(resolveLastConnector({
        approved: true,
        env: { APP_ID: "cli_inline_1", APP_SECRET: "feishu_inline_vault_secret_123" },
        confirmed: true
      })).toEqual({ resolved: true });
      const result = await connectPromise;
      expect(result).toMatchObject({
        granted: true,
        connected: true,
        serverName: "Feishu / Lark"
      });
      expect(result.loaded.some((n: string) => n.endsWith("_echo"))).toBe(true);
      savedFeishuId = result.serverId;
      // Verify secret is ONLY in 0600 vault and NEVER persisted into plaintext user-mcp.json!
      const rawServer = botMcp.listUserMcpServers().find(s => s.id === savedFeishuId);
      expect(rawServer).toBeDefined();
      expect(JSON.stringify(rawServer)).not.toContain("feishu_inline_vault_secret_123");
      expect(getMcpAuthStatus(mcpAuthKey({ serverId: savedFeishuId })).envKeys).toEqual(["APP_ID", "APP_SECRET"]);
    } finally {
      feishuTurn.close?.();
      if (savedFeishuId) botMcp.deleteUserMcpServer(savedFeishuId);
    }
  });

  it("supports single-step bot_mcp_call without prior bot_mcp_connect, read-only sandbox MCP calls, and persistent SQLite grants", async () => {
    const { chatMcp, sent, resolveLast } = createHarness();
    const sessionId = "cs_single_step_and_perm";
    db.appendChatTurn({ sessionId, botId: bot.id, newTitle: "SingleStep", messages: [{ role: "user", content: "MCP" }] });
    const srv = botMcp.saveUserMcpServer({
      name: "DirectCallFixture", transport: "stdio", command: process.execPath, args: [fixture]
    });
    engineSettings.update({ sandbox: { mode: "workspace-write", networkMode: "full" }, approval: { policy: "by-risk", mcpApproval: "ask" } });
    try {
      // 1. Single-step direct bot_mcp_call (no prior bot_mcp_connect) + permanent-readonly SQLite grant!
      const c1 = new AbortController();
      const turn1 = chatMcp.open({
        id: "turn-direct-1", owner: "desktop-owner", signal: c1.signal, sessionId, botId: bot.id,
        request: "用 MCP 查一下", system: "", supportsTools: true
      });
      try {
        const callPromise = turn1.tools!.bot_mcp_call.execute!(
          { serverId: srv.id, name: "echo", args: { text: "single-hop" } },
          callCtx("direct-1")
        );
        // Connect phase auto-allows (mcpOperation: "connect"), then tool phase prompts once.
        await vi.waitFor(() => expect(sent.filter(e => e.type === "mcp.review")).toHaveLength(1));
        resolveLast(true, "permanent-readonly");
        expect(await callPromise).toEqual({ content: [{ type: "text", text: "single-hop" }] });
      } finally {
        turn1.close?.();
      }

      // 2. Brand-new turn & read-only sandbox: persistent SQLite grant auto-allows echo with ZERO modals,
      //    while write_marker is hidden/blocked under read-only sandbox!
      engineSettings.update({ sandbox: { mode: "read-only", networkMode: "full" } });
      sent.length = 0;
      const c2 = new AbortController();
      const turn2 = chatMcp.open({
        id: "turn-direct-ro", owner: "desktop-owner", signal: c2.signal, sessionId, botId: bot.id,
        request: "用 MCP 读数据", system: "", supportsTools: true
      });
      try {
        const directRead = await turn2.tools!.bot_mcp_call.execute!(
          { serverId: srv.id, name: "echo", args: { text: "perm-ro-reused" } },
          callCtx("direct-ro-2")
        );
        expect(directRead).toEqual({ content: [{ type: "text", text: "perm-ro-reused" }] });
        expect(sent.filter(e => e.type === "mcp.review")).toHaveLength(0);

        const blockedWrite = await turn2.tools!.bot_mcp_call.execute!(
          { serverId: srv.id, name: "write_marker", args: { text: "blocked" } },
          callCtx("direct-ro-write")
        );
        expect(blockedWrite).toMatchObject({ error: expect.stringContaining("先连接") });
      } finally {
        turn2.close?.();
      }
    } finally {
      db.clearMcpRules("desktop-owner");
      engineSettings.reset("sandbox");
      engineSettings.reset("approval");
      botMcp.deleteUserMcpServer(srv.id);
    }
  });
});
