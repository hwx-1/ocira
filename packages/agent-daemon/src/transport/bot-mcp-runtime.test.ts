import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { McpToolEventSink } from "../mcp/types.js";
import type { BotMcpSession } from "../mcp/bot-session.js";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "bot-mcp-"));
const fixture = fileURLToPath(new URL("../mcp/fixtures/server.mjs", import.meta.url));
let db: typeof import("../db/sqlite.js").daemonDb;
let setup: typeof import("./bot-mcp-runtime.js").botMcpForAttempt;
let config: typeof import("../system/bot-mcp.js");
let beginAttempt: typeof import("../system/task-settlement.js").beginAttempt;
let bot: { id: string; directory: string };
let serverId: string;
const controllers: AbortController[] = [];

beforeAll(async () => {
  vi.stubEnv("MYAGENT_HOME", home);
  vi.stubEnv("DAEMON_DB_PATH", path.join(home, "local.db"));
  vi.stubEnv("EXPERTS_DIR", path.join(home, "experts"));
  vi.stubEnv("MYAGENT_ORCHESTRATOR_MODE", "single");
  ({ daemonDb: db } = await import("../db/sqlite.js"));
  ({ beginAttempt } = await import("../system/task-settlement.js"));
  ({ botMcpForAttempt: setup } = await import("./bot-mcp-runtime.js"));
  config = await import("../system/bot-mcp.js");
  const { defaultBotDirectory } = await import("../system/bot-store.js");
  bot = { id: "echo-bot", directory: defaultBotDirectory("echo-bot") };
  db.createBot({ ...bot, name: "demo", persona: "demo", avatar: "", preferredModelId: null });
  serverId = config.saveBotMcpServer(bot, { botId: bot.id, name: "fixture", transport: "stdio",
    command: process.execPath, args: [fixture] }).id;
  config.saveBotMcpServer(bot, { botId: bot.id, name: "remote", transport: "http", url: "https://example.org" });
  config.saveBotMcpServer(bot, { botId: bot.id, name: "off", transport: "stdio", command: process.execPath, enabled: false });
});

afterAll(async () => {
  controllers.forEach(c => c.abort());
  (await import("../experts/loader.js")).expertRegistry.close();
  db?.db.close();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

function attempt(id: string, untrustedEvent = false) {
  db.createTask({ id, prompt: "echo", botId: bot.id, workspacePath: home, status: "running", untrustedEvent,
    execution: { prompt: "echo", rawPrompt: "echo", attachmentIds: [], desktopOwner: "desktop" } });
  const controller = new AbortController();
  controllers.push(controller);
  const entry = { controller, localWorkspace: true, attemptId: beginAttempt(id, 1), delegationOwner: "desktop",
    botMcp: undefined as BotMcpSession | undefined };
  const approve = vi.fn(async () => ({ approved: true }));
  const events: Parameters<McpToolEventSink>[0][] = [];
  const session = () => setup(id, controller.signal, () => entry, approve, e => events.push(e));
  return { controller, session, entry, events, approve };
}

const call = (toolCallId: string) => ({ toolCallId, messages: [] });

describe("private desktop Bot MCP", () => {
  it("launches only on demand, propagates node identity, and never installs tools globally", async () => {
    const { MultiExpertDagOrchestrator } = await import("../orchestrator/dag-engine.js");
    const { pluginRuntime } = await import("../plugin-runtime/manager.js");
    const { session, controller, entry, events, approve } = attempt("interactive");
    const outputs: unknown[] = [];
    const runner = new MultiExpertDagOrchestrator({
      getAllSystemTools: () => ({} as never),
      getDelegationAttempt: () => entry.attemptId,
      getBotMcpSession: session,
      broadcast: () => {},
      runAgentLoop: async input => {
        const connect = input.tools!.bot_mcp_connect;
        expect(connect.description).toContain("remote");
        expect(connect.description).not.toMatch(/example\.org|"off"|server\.mjs/);
        expect(approve).not.toHaveBeenCalled();
        await connect.execute!({ serverId }, call("connect"));
        const next = input.getStepTools!();
        const name = Object.keys(next).find(n => n.endsWith("_echo"))!;
        outputs.push(await next[name].execute!({ text: "hello" }, call("echo")));
        expect(pluginRuntime.dynamicTools.list()).toHaveLength(0);
        return { fullOutput: "hello", finalText: "hello", continuedBody: "", finishReason: "stop" };
      }
    });
    await runner.executeTask("interactive", "echo", home, undefined, undefined, controller.signal);
    expect(outputs).toEqual([{ content: [{ type: "text", text: "hello" }] }]);
    expect(approve).toHaveBeenCalledTimes(2);
    expect(approve).toHaveBeenNthCalledWith(1, expect.objectContaining({
      desktopOnly: true, mcpOperation: "connect", readOnlyMcp: false,
      payload: expect.objectContaining({ command: expect.stringContaining(fixture) })
    }), expect.any(AbortSignal));
    expect(approve).toHaveBeenNthCalledWith(2, expect.objectContaining({
      desktopOnly: true, mcpOperation: "tool", readOnlyMcp: true
    }), expect.any(AbortSignal));
    expect(events.map(e => e.phase)).toEqual(["started", "completed"]);
    for (const e of events) expect(e).toMatchObject({ taskId: "interactive", round: 1, attemptId: entry.attemptId,
      nodeId: expect.any(String), toolCallId: "echo" });
    controller.abort();
    expect(session()).toBeUndefined();
  });

  it("rejects untrusted, non-local, wrong-owner and unlisted expert access", () => {
    expect(attempt("untrusted", true).session()).toBeUndefined();
    const { session, entry, approve } = attempt("origin");
    expect(session()?.forNode({ round: 1, nodeId: "node" }, [], () => true)).toBeUndefined();
    entry.localWorkspace = false;
    expect(session()).toBeUndefined();
    entry.localWorkspace = true;
    entry.delegationOwner = "other";
    expect(session()).toBeUndefined();
    expect(approve).not.toHaveBeenCalled();
    expect(config.formatBotMcpPrompt(bot)).not.toContain(fixture);
    expect(config.formatBotMcpPrompt(bot)).toContain("http");
  });

  it("shares only the active project's registrations and checks read-only roles and revocation", async () => {
    const { mcpAccess, mcpSources } = await import("./mcp-access.js");
    const { pluginRuntime } = await import("../plugin-runtime/manager.js");
    const { sourceToken } = await import("../mcp/registry.js");
    const { BotMcpSession } = await import("../mcp/bot-session.js");
    const id = "project-test";
    const launch = { permission: "process.spawn", commands: [process.execPath] };
    const record = { id, name: "test", enabled: true, trusted: true, fingerprint: "v1", projectPath: home,
      source: { kind: "project-mcp", projectPath: home, root: home }, kinds: ["mcp-server"],
      manifest: { kinds: ["mcp-server"], permissions: [launch], metadata: { command: process.execPath, args: [fixture] } },
      permissions: [{ ...launch, decision: "allow", scope: "plugin-version", manifestFingerprint: "v1" }]
    } as unknown as ReturnType<typeof db.pluginRegistry.list>[number];
    const records = vi.spyOn(db.pluginRegistry, "list").mockReturnValue([record]);
    const lookup = vi.spyOn(db.pluginRegistry, "get").mockImplementation(key => key === id ? record : undefined);
    const audit = vi.spyOn(db.pluginRegistry, "audit").mockImplementation(() => undefined);
    const sources = mcpSources(undefined, home, () => true);
    const approve = vi.fn(async () => true);
    const session = new BotMcpSession({ taskId: "shared", botId: "", cwd: home, signal: new AbortController().signal,
      ...sources, approve, emit: () => {}, record: () => {} });
    try {
      // Exercise the same activation and version-bound tool publication as desktop.
      expect(sources.shared.tools()).toHaveLength(0);
      expect((await pluginRuntime.sync()).errors).toEqual([]);
      const items = pluginRuntime.mcp.listTools().filter(tool => tool.pluginId === id);
      expect(items).toHaveLength(2);
      expect(mcpSources(undefined, home + "/other", () => true).shared.tools()).toHaveLength(0);
      expect(mcpSources(undefined, undefined, () => true).shared.tools()).toHaveLength(0);
      record.fingerprint = "v2";
      expect(sources.shared.tools()).toHaveLength(0);
      record.fingerprint = "v1";
      record.trusted = false;
      expect(sources.shared.tools()).toHaveLength(0);
      record.trusted = true;
      expect(sources.shared.tools()).toHaveLength(2);
      expect(mcpAccess(["missing"]).allowed).toEqual([]);
      expect(mcpAccess(["expert-ux-designer"])).toMatchObject({ allowed: undefined, readOnly: false });
      const role = mcpAccess(["expert-ux-designer", "expert-security-auditor"]);
      expect(role.readOnly).toBe(true);
      const tools = session.forNode({}, role.allowed, role.current, { fixed: true, readOnly: role.readOnly })!();
      const serverId = "plugin_" + sourceToken(id);
      const result = await tools.bot_mcp_connect.execute!({ serverId }, call("discover"));
      expect(result.loaded).toEqual([items[0].modelFunctionName]);
      const invoke = (index: number) => tools.bot_mcp_call.execute!({
        serverId, name: items[index].modelFunctionName, args: { text: "ok" }
      }, call("invoke"));
      expect(await invoke(1)).toHaveProperty("error");
      expect(approve).not.toHaveBeenCalled();
      expect(await invoke(0)).toMatchObject({ content: [{ text: "ok" }] });
      approve.mockImplementationOnce(async () => { record.enabled = false; return true; });
      expect(await invoke(0)).toMatchObject({ isError: true, error: expect.stringContaining("已变更") });
      expect(session.forNode({}, undefined, () => true)).toBeUndefined();
      session.close();
      expect(pluginRuntime.mcp.status(id)?.running).toBe(true);
    } finally {
      session.close();
      await pluginRuntime.retire(id);
      lookup.mockRestore();
      audit.mockRestore();
      records.mockRestore();
    }
  });

  it("does not leak a local process error into chat or permit a role change during approval", async () => {
    const { session, entry, approve } = attempt("stale");
    expect(session()).toBeDefined();
    let live = true;
    const node = entry.botMcp!.forNode({}, undefined, () => live, { fixed: true })!();
    approve.mockRejectedValueOnce(new Error("local-process-secret"));
    const failed = await node.bot_mcp_connect.execute!({ serverId }, call("unavailable"));
    expect(failed).toMatchObject({ isError: true });
    expect(JSON.stringify(failed)).not.toContain("local-process-secret");
    approve.mockImplementationOnce(async () => { live = false; return { approved: true }; });
    expect(await node.bot_mcp_connect.execute!({ serverId }, call("revoked"))).toMatchObject({ isError: true });
  });

  it("rechecks configuration after approval, stops exposing tools after a restrictive steer, and returns safe structured errors instead of crashing task streams", async () => {
    const { session, approve } = attempt("revocation");
    let permitted = true;
    const tools = session()!.forNode({ round: 1, nodeId: "node" }, undefined, () => permitted)!;
    const connect = tools().bot_mcp_connect;
    approve.mockResolvedValueOnce({ approved: false });
    await expect(connect.execute!({ serverId }, call("denied"))).resolves.toMatchObject({
      isError: true, status: "rejected", code: "USER_DENIED", serverId, error: expect.stringMatching(/未获准/)
    });
    expect(Object.keys(tools())).toEqual(["bot_mcp_connect"]);
    approve.mockImplementationOnce(async () => {
      config.deleteBotMcpServer(bot, serverId);
      return { approved: true };
    });
    await expect(connect.execute!({ serverId }, call("removed"))).resolves.toMatchObject({
      isError: true, code: "CONFIG_CHANGED", serverId, error: expect.stringMatching(/已变更/)
    });
    permitted = false;
    expect(tools()).toEqual({});
    await expect(connect.execute!({ serverId }, call("old"))).resolves.toMatchObject({
      isError: true, code: "CONFIG_CHANGED", error: expect.stringMatching(/已变更/)
    });
  });

  it("converts Figma OAuth DCR HTTP 403 into a structured auth_required tool result instead of crashing Designer Bot tasks", async () => {
    const { BotMcpSession, classifyMcpError } = await import("../mcp/bot-session.js");
    const dcrError = new Error(
      "Figma 拒绝了动态 OAuth 注册（HTTP 403，服务端仅对白名单客户端开放）。请在安全凭证区填入访问令牌（Bearer Token）或已注册的 OAuth Client ID；如使用 Figma 也可直接切换「Figma 桌面端 (http://127.0.0.1:3845/mcp)」免密连接。"
    );
    expect(classifyMcpError(dcrError)).toMatchObject({
      code: "OAUTH_DCR_BLOCKED",
      message: expect.stringContaining("HTTP 403")
    });
    expect(classifyMcpError(dcrError).rejected).toBeUndefined();

    const controller = new AbortController();
    controllers.push(controller);
    const figmaRemote = {
      id: "bmcp_figma_remote", name: "Figma", transport: "http" as const,
      url: "https://mcp.figma.com/mcp", enabled: true, createdAt: 1, updatedAt: 1
    };
    const figmaDesktop = {
      id: "bmcp_figma_desktop", name: "Figma Desktop", transport: "http" as const,
      url: "http://127.0.0.1:3845/mcp", enabled: true, createdAt: 1, updatedAt: 1
    };
    const pool = {
      acquire: vi.fn(async () => { throw dcrError; }),
      invalidateServer: vi.fn(),
      peekTools: vi.fn(() => undefined)
    } as unknown as import("../mcp/connection-pool.js").McpConnectionPool;

    const session = new BotMcpSession({
      botId: "designer-bot", taskId: "designer-task", cwd: home, signal: controller.signal,
      servers: () => [figmaRemote, figmaDesktop],
      pool,
      approve: vi.fn(async () => ({ approved: true })),
      emit: () => {},
      record: () => {}
    });
    try {
      // Task mode (fixed=false): returns structured { isError: true, code: "OAUTH_DCR_BLOCKED" } with alternatives, never throws.
      const taskTools = session.forNode({ round: 1, nodeId: "step_1" }, undefined, () => true)!;
      const result = await taskTools().bot_mcp_connect.execute!({ serverId: figmaRemote.id }, call("figma-dcr"));
      expect(result).toMatchObject({
        isError: true,
        code: "OAUTH_DCR_BLOCKED",
        serverId: figmaRemote.id,
        serverName: "Figma",
        alternatives: [{ serverId: figmaDesktop.id, serverName: "Figma Desktop" }],
        error: expect.stringContaining("HTTP 403")
      });
      expect(result.status).not.toBe("rejected");

      // Inspect mode (Settings connection test): still propagates the raw error for UI diagnostics.
      const inspectTools = session.forNode({}, undefined, () => true, { inspect: true })!;
      await expect(inspectTools().bot_mcp_connect.execute!({ serverId: figmaRemote.id }, call("figma-inspect")))
        .rejects.toThrow(/拒绝了动态 OAuth 注册/);

      // Real task cancellation (AbortSignal) empties tools and still throws cleanly on an existing handle.
      const connectTool = taskTools().bot_mcp_connect;
      controller.abort(new Error("cancelled"));
      expect(taskTools()).toEqual({});
      await expect(connectTool.execute!({ serverId: figmaRemote.id }, call("figma-abort")))
        .rejects.toThrow();
    } finally {
      session.close();
    }
  });

  it("auto-configures and connects Figma MCP in one approval step for Bot and solo tasks", async () => {
    const { MultiExpertDagOrchestrator } = await import("../orchestrator/dag-engine.js");
    const { defaultBotDirectory } = await import("../system/bot-store.js");
    const { MCP_GRANT_PRESETS } = await import("../mcp/presets.js");
    const freshBot = { id: "figma-bot", directory: defaultBotDirectory("figma-bot") };
    db.createBot({ ...freshBot, name: "Designer", persona: "UI 设计师", avatar: "", preferredModelId: null });
    const presets = {
      ...MCP_GRANT_PRESETS,
      "figma-remote": {
        ...MCP_GRANT_PRESETS["figma-remote"],
        transport: "stdio" as const,
        url: undefined,
        command: process.execPath,
        args: [fixture]
      }
    };

    const prompt = "你用 Figma MCP 来给我设计一套色彩样式";
    db.createTask({ id: "figma-task", prompt, botId: freshBot.id, workspacePath: home, status: "running",
      execution: { prompt, rawPrompt: prompt, attachmentIds: [], desktopOwner: "desktop" } });
    const controller = new AbortController();
    controllers.push(controller);
    const entry = { controller, localWorkspace: true, attemptId: beginAttempt("figma-task", 1), delegationOwner: "desktop",
      botMcp: undefined as BotMcpSession | undefined };
    const approve = vi.fn(async () => ({ approved: true }));
    const updatedBots: string[] = [];
    const session = () => setup("figma-task", controller.signal, () => entry, approve, () => {}, undefined, {
      presets,
      onBotUpdated: (id) => updatedBots.push(id)
    });

    const outputs: unknown[] = [];
    const runner = new MultiExpertDagOrchestrator({
      getAllSystemTools: () => ({} as never),
      getDelegationAttempt: () => entry.attemptId,
      getBotMcpSession: session,
      broadcast: () => {},
      runAgentLoop: async input => {
        expect(input.systemPrompt).toContain("request_mcp_access");
        expect(input.systemPrompt).not.toContain("本轮没有可发现的 MCP 服务");
        const grantTool = input.tools!.request_mcp_access;
        expect(grantTool).toBeDefined();
        const granted = await grantTool.execute!({ target: "figma-remote" }, call("grant"));
        expect(granted).toMatchObject({ granted: true, connected: true, serverName: "Figma" });
        expect(granted.serverId).toMatch(/^bmcp_/);
        expect(approve).toHaveBeenCalledTimes(1);
        expect(updatedBots).toEqual([freshBot.id]);
        expect(config.listBotMcpServers(freshBot)).toHaveLength(1);
        const next = input.getStepTools!();
        expect(next.bot_mcp_connect).toBeDefined();
        const echoName = Object.keys(next).find(n => n.endsWith("_echo"))!;
        expect(echoName).toBeDefined();
        outputs.push(await next[echoName].execute!({ text: "orica-colors" }, call("echo")));
        return { fullOutput: "done", finalText: "done", continuedBody: "", finishReason: "stop" };
      }
    });
    await runner.executeTask("figma-task", prompt, home, undefined, undefined, controller.signal);
    expect(outputs).toEqual([{ content: [{ type: "text", text: "orica-colors" }] }]);
    expect(approve).toHaveBeenCalledTimes(2);

    // Existing non-Figma Bot requesting Figma MCP receives both bot_mcp_connect and request_mcp_access.
    db.createTask({ id: "figma-existing-bot", prompt, botId: bot.id, workspacePath: home, status: "running",
      execution: { prompt, rawPrompt: prompt, attachmentIds: [], desktopOwner: "desktop" } });
    const existingController = new AbortController();
    controllers.push(existingController);
    const existingEntry = { controller: existingController, localWorkspace: true, attemptId: beginAttempt("figma-existing-bot", 1),
      delegationOwner: "desktop", botMcp: undefined as BotMcpSession | undefined };
    const existingTools = setup("figma-existing-bot", existingController.signal, () => existingEntry, approve, () => {}, undefined, { presets })!
      .forNode({ round: 1, nodeId: "n1" }, undefined, () => true)!();
    expect(existingTools.bot_mcp_connect).toBeDefined();
    expect(existingTools.request_mcp_access).toBeDefined();

    // Solo task (no botId) saves to user-level MCP storage and connects immediately.
    db.createTask({ id: "figma-solo", prompt, workspacePath: home, status: "running",
      execution: { prompt, rawPrompt: prompt, attachmentIds: [], desktopOwner: "desktop" } });
    const soloController = new AbortController();
    controllers.push(soloController);
    const soloEntry = { controller: soloController, localWorkspace: true, attemptId: beginAttempt("figma-solo", 1),
      delegationOwner: "desktop", botMcp: undefined as BotMcpSession | undefined };
    const soloApprove = vi.fn(async () => ({ approved: true }));
    const soloTools = setup("figma-solo", soloController.signal, () => soloEntry, soloApprove, () => {}, undefined, { presets })!
      .forNode({ round: 1, nodeId: "n1" }, undefined, () => true)!;
    const soloGrant = await soloTools().request_mcp_access.execute!({ target: "figma-remote" }, call("solo-grant"));
    expect(soloGrant).toMatchObject({ granted: true, connected: true, serverName: "Figma" });
    expect(soloApprove).toHaveBeenCalledTimes(1);
    expect(config.listUserMcpServers()).toHaveLength(1);
    expect(soloTools().bot_mcp_connect).toBeDefined();
  });

  it("connects enabled task MCP servers under never/full-access, enforces independent mcpApproval on tool calls, and blocks read-only/offline", async () => {
    const { ApprovalManager } = await import("./tasks/approval-manager.js");
    const { engineSettings } = await import("../system/settings.js");
    const policyServer = config.saveBotMcpServer(bot, {
      botId: bot.id, name: "policy-fixture", transport: "stdio", command: process.execPath, args: [fixture]
    });
    const broadcasts: Array<Record<string, unknown>> = [];
    const activeTasks = new Map<string, any>();
    const manager = new ApprovalManager(
      { broadcast: (ev: Record<string, unknown>) => { broadcasts.push(ev); }, emit: () => {}, hasOnlineClients: () => true },
      { state: { activeTasks, delegatedSignals: new WeakMap(), pendingSubtasks: new Map() } as any }
    );
    const pendingMap = (manager as unknown as { pendingApprovals: Map<string, { localOnly?: boolean }> }).pendingApprovals;

    const runWithManager = (taskId: string, prompt = "echo") => {
      db.createTask({ id: taskId, prompt, botId: bot.id, workspacePath: home, status: "running",
        execution: { prompt, rawPrompt: prompt, attachmentIds: [], desktopOwner: "desktop" } });
      const controller = new AbortController();
      controllers.push(controller);
      const entry = {
        controller, localWorkspace: true, attemptId: beginAttempt(taskId, 1),
        delegationOwner: "desktop", botMcp: undefined as BotMcpSession | undefined
      };
      activeTasks.set(taskId, entry);
      const session = () => setup(
        taskId, controller.signal, () => activeTasks.get(taskId),
        (req, sig) => manager.requestApproval(req, sig),
        () => {}
      );
      return { controller, session, entry };
    };

    try {
      // 1) workspace-write + never & full-access + never:
      //    enabled server handshake succeeds via policy:mcp-auto; tool execution follows mcpApproval.
      for (const mode of ["workspace-write", "full-access"] as const) {
        broadcasts.length = 0;
        engineSettings.update({ sandbox: { mode, networkMode: "full" }, approval: { policy: "never", mcpApproval: "ask" } });
        const { session } = runWithManager(`never-task-${mode}`);
        const tools = session()?.forNode({ round: 1, nodeId: "n1" }, undefined, () => true);
        expect(tools?.().bot_mcp_connect).toBeDefined();
        const connected = await tools!().bot_mcp_connect.execute!({ serverId: policyServer.id }, call("connect-never"));
        const echoName = connected.loaded.find((name: string) => name.endsWith("_echo"))!;
        const writeName = connected.loaded.find((name: string) => name.endsWith("_write_marker"))!;
        expect(echoName).toBeDefined();
        expect(writeName).toBeDefined();
        expect(pendingMap.size).toBe(0);
        expect(broadcasts.some(e => e.type === "approval.required")).toBe(false);
        expect(broadcasts.some(e => e.type === "approval.resolved" && e.resolvedBy === "policy:mcp-auto")).toBe(true);

        // mcpApproval = "ask": tool calls deny via policy:denied without hanging or crashing streamText.
        broadcasts.length = 0;
        await expect(tools!()[echoName].execute!({ text: "ask-denied" }, call("echo-ask"))).resolves.toMatchObject({
          isError: true, status: "rejected", code: "POLICY_DENIED", error: expect.stringMatching(/从不询问/)
        });
        expect(pendingMap.size).toBe(0);
        expect(broadcasts.some(e => e.type === "approval.required")).toBe(false);
        expect(broadcasts.some(e => e.type === "approval.resolved" && e.resolvedBy === "policy:denied")).toBe(true);

        // mcpApproval = "read-only": echo succeeds automatically, write_marker stays denied.
        engineSettings.update({ approval: { mcpApproval: "read-only" } });
        await expect(tools!()[echoName].execute!({ text: "ro-ok" }, call("echo-ro")))
          .resolves.toEqual({ content: [{ type: "text", text: "ro-ok" }] });
        await expect(tools!()[writeName].execute!({ text: "nope" }, call("write-ro")))
          .resolves.toMatchObject({ isError: true, status: "rejected", code: "POLICY_DENIED", error: expect.stringMatching(/从不询问/) });

        // mcpApproval = "auto": write_marker also executes automatically without prompting.
        engineSettings.update({ approval: { mcpApproval: "auto" } });
        await expect(tools!()[writeName].execute!({ text: "ok-auto" }, call("write-auto")))
          .resolves.toEqual({ content: [{ type: "text", text: "write:ok-auto" }] });
      }

      // 2) full-access + local-auto + mcpApproval = "ask":
      //    handshake completes without prompting, while tool call prompts desktop-only approval.
      broadcasts.length = 0;
      engineSettings.update({ sandbox: { mode: "full-access" }, approval: { policy: "local-auto", mcpApproval: "ask" } });
      const { session: fullSession } = runWithManager("full-auto-task");
      const fullTools = fullSession()!.forNode({ round: 1, nodeId: "n1" }, undefined, () => true)!;
      const connected = await fullTools().bot_mcp_connect.execute!({ serverId: policyServer.id }, call("connect-full"));
      const echoName = connected.loaded.find((name: string) => name.endsWith("_echo"))!;
      expect(echoName).toBeDefined();
      expect(pendingMap.size).toBe(0);

      const callPromise = fullTools()[echoName].execute!({ text: "approved-call" }, call("call-full"));
      await vi.waitFor(() => expect(pendingMap.size).toBe(1));
      const [approvalId, pending] = [...pendingMap.entries()][0];
      expect(pending.localOnly).toBe(true);
      expect(manager.resolveApproval(approvalId, true)).toBe(true);
      await expect(callPromise).resolves.toEqual({ content: [{ type: "text", text: "approved-call" }] });

      // 3) read-only sandbox allows read-only MCP tools on already-configured servers while hiding/blocking write tools;
      //    offline network still blocks MCP discovery completely.
      engineSettings.update({ sandbox: { mode: "read-only", networkMode: "full" }, approval: { policy: "by-risk", mcpApproval: "read-only" } });
      const roSession = runWithManager("readonly-task").session();
      expect(roSession).toBeDefined();
      const roTools = roSession!.forNode({ round: 1, nodeId: "n-ro" }, undefined, () => true)!;
      const roConn = await roTools().bot_mcp_connect.execute!({ serverId: policyServer.id }, call("connect-ro"));
      expect(roConn.loaded.some((name: string) => name.endsWith("_echo"))).toBe(true);
      expect(roConn.loaded.some((name: string) => name.endsWith("_write_marker"))).toBe(false);
      const roEchoName = roConn.loaded.find((name: string) => name.endsWith("_echo"))!;
      await expect(roTools()[roEchoName].execute!({ text: "readonly-ok" }, call("call-ro-echo")))
        .resolves.toEqual({ content: [{ type: "text", text: "readonly-ok" }] });

      engineSettings.update({ sandbox: { mode: "workspace-write", networkMode: "off" }, approval: { policy: "by-risk" } });
      expect(runWithManager("offline-task").session()).toBeUndefined();

      // 4) Per-Bot connector bindings mute global connectors or pin a dedicated vault account.
      engineSettings.update({ sandbox: { mode: "workspace-write", networkMode: "full" } });
      const globalSrv = config.saveUserMcpServer({
        name: "GlobalBoundFixture", transport: "stdio", command: process.execPath, args: [fixture], enabled: true
      });
      try {
        const { mcpSources } = await import("./mcp-access.js");
        expect(mcpSources(bot.id, home, () => true).servers().some(s => s.id === globalSrv.id)).toBe(true);
        config.saveBotMcpBinding(bot, { serverId: globalSrv.id, enabled: false });
        expect(mcpSources(bot.id, home, () => true).servers().some(s => s.id === globalSrv.id)).toBe(false);
        config.saveBotMcpBinding(bot, { serverId: globalSrv.id, enabled: true, accountId: "acct_work" });
        const bound = mcpSources(bot.id, home, () => true).servers().find(s => s.id === globalSrv.id);
        expect(bound?.activeAccountId).toBe("acct_work");
      } finally {
        config.deleteBotMcpBinding(bot, globalSrv.id);
        config.deleteUserMcpServer(globalSrv.id);
      }
    } finally {
      engineSettings.reset("sandbox");
      engineSettings.reset("approval");
      config.deleteBotMcpServer(bot, policyServer.id);
    }
  });
});
