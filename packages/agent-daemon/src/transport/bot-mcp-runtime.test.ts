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
        expect(connect.description).not.toMatch(/remote|example.org|off|server.mjs/);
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
      desktopOnly: true, requireHuman: true, payload: expect.objectContaining({ command: expect.stringContaining(fixture) })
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
    expect(session()?.forNode({}, [], () => true)).toBeUndefined();
    entry.localWorkspace = false;
    expect(session()).toBeUndefined();
    entry.localWorkspace = true;
    entry.delegationOwner = "other";
    expect(session()).toBeUndefined();
    expect(approve).not.toHaveBeenCalled();
    expect(config.formatBotMcpPrompt(bot)).not.toContain(fixture);
    expect(config.formatBotMcpPrompt(bot)).toContain("暂不支持 HTTP");
  });

  it("rechecks configuration after approval and stops exposing tools after a restrictive steer", async () => {
    const { session, approve } = attempt("revocation");
    let permitted = true;
    const tools = session()!.forNode({}, undefined, () => permitted)!;
    const connect = tools().bot_mcp_connect;
    approve.mockResolvedValueOnce({ approved: false });
    await expect(connect.execute!({ serverId }, call("denied"))).rejects.toThrow(/未获准/);
    expect(Object.keys(tools())).toEqual(["bot_mcp_connect"]);
    approve.mockImplementationOnce(async () => {
      config.deleteBotMcpServer(bot, serverId);
      return { approved: true };
    });
    await expect(connect.execute!({ serverId }, call("removed"))).rejects.toThrow(/已变化/);
    permitted = false;
    expect(tools()).toEqual({});
    await expect(connect.execute!({ serverId }, call("old"))).rejects.toThrow(/停用/);
  });
});
