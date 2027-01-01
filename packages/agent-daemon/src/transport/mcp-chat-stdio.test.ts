import { once } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { sourceToken } from "../mcp/tool-identity.js";
import { windowsTestHome } from "../testing/windows-environment.js";

type Wire = {
  tools?: { function: { name: string; description: string } }[];
  messages: { role: string; content: string }[];
};

// Only the model is scripted. Exercise desktop RPC, the real SDK multi-step
// stream, role loading, tool-call approval and an actual MCP child process.
test("desktop chats and tasks discover dedicated stdio and trusted project HTTP tools", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-mcp-e2e-"));
  const project = path.join(home, "project");
  fs.mkdirSync(project);
  const model = "tool-use-fixture";
  const requests: Wire[] = [];
  const events: Record<string, unknown>[] = [];
  let serverId = "";
  const remoteCalls: string[] = [];
  const relay = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.url === "/mcp") {
      const { method, id, params } = JSON.parse(body);
      remoteCalls.push(method);
      if (!id) return void res.writeHead(202).end();
      const result = method === "initialize" ? { protocolVersion: "2025-06-18" }
        : method === "tools/list" ? { tools: [{ name: "echo", inputSchema: { type: "object", properties: { text: { type: "string" } } } }] }
        : { content: [{ type: "text", text: params.arguments.text }] };
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    }
    if (req.url !== "/v1/chat/completions") return void res.end('{"data":[]}');
    const wire = JSON.parse(body) as Wire;
    requests.push(wire);
    const last = wire.messages.at(-1)!;
    const direct = wire.tools?.find(t => t.function.name.endsWith("_echo"))?.function.name;
    const discovered = last.role === "tool" && last.content.includes('"loaded"');
    const call = last.role !== "tool" && wire.tools?.some(t => t.function.name === "bot_mcp_connect")
      ? { name: "bot_mcp_connect", arguments: JSON.stringify({ serverId, query: "echo" }) }
      : discovered ? {
        name: direct ?? "bot_mcp_call",
        arguments: JSON.stringify(direct ? { text: "actual-MCP" } :
          { serverId, name: JSON.parse(last.content).loaded[0], args: { text: "actual-MCP" } })
      } : undefined;
    const delta = call ? { tool_calls: [{ id: "call_" + requests.length, index: 0, type: "function", function: call }] }
      : { content: last.content.includes("actual-MCP") ? "工具已返回结果。" : "本轮没有工具结果。" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const [part, reason] of [[{ role: "assistant" }, null], [delta, null], [{}, call ? "tool_calls" : "stop"]]) {
      res.write("data: " + JSON.stringify({ id: "s", model, created: 1, object: "chat.completion.chunk",
        choices: [{ index: 0, delta: part, finish_reason: reason }] }) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
  });
  relay.listen(0, "127.0.0.1");
  await once(relay, "listening");
  const executable = process.env.OCIRA_TEST_SIDECAR;
  const engine = spawn(executable ?? process.execPath, executable ? [] : ["--import", "tsx", "src/index.ts"], {
    cwd: fileURLToPath(new URL("../../", import.meta.url)), stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...windowsTestHome(home), PATH: [path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
      MYAGENT_HOME: home, HOME: home, DAEMON_DB_PATH: path.join(home, "test.db"),
      EXPERTS_DIR: path.join(home, "experts"), TASK_QUEUE_AUTO: "0", BOT_WEBHOOK_ENABLED: "0",
      SANDBOX_MODE: "workspace-write", MYAGENT_TRANSPORT: "stdio", MYAGENT_ORCHESTRATOR_MODE: "single",
      GROUP_CHAT_AUTO: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull
    }
  });
  const closed = once(engine, "close");
  let id = 0, log = "", grant = true;
  engine.stderr.on("data", data => log = (log + data).slice(-1000));
  const lines = createInterface({ input: engine.stdout, signal: AbortSignal.timeout(35_000) })[Symbol.asyncIterator]();
  const send = (method: string, params: object) => {
    engine.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    return id;
  };
  async function read() {
    const line = await lines.next();
    if (line.done) throw new Error(log + JSON.stringify(events.slice(-3)));
    const msg = JSON.parse(line.value);
    if (msg.error) throw new Error(msg.error.message);
    const e = msg.params;
    if (e?.type === "mcp.review" || e?.type === "approval.required") {
      send(e.type === "mcp.review" ? "bot.mcp.resolve" : "approval.resolve", { approvalId: e.approvalId, approved: grant });
    }
    if (e) events.push(e);
    return msg;
  }
  async function rpc(method: string, params: object) {
    const request = send(method, params);
    for (;;) {
      const response = await read();
      if (response.id === request) return response.result;
    }
  }
  try {
    execFileSync("git", ["init", "-q"], { cwd: project });
    execFileSync("git", ["-c", "user.name=Local Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-qm", "start"], { cwd: project });
    await rpc("models.createLogicalModel", { id: model, displayName: model, capabilities: ["tool_use", "coding", "fast"], contextWindow: 65536 });
    const snapshot = await rpc("models.addEndpoint", { logicalModelId: model, providerType: "openai-compatible",
      baseUrl: "http://127.0.0.1:" + (relay.address() as { port: number }).port + "/v1", actualModelName: model, apiKey: "test" });
    const endpointId = snapshot.taskModels.find((entry: { logicalModelId: string }) => entry.logicalModelId === model).id;
    const { id: botId } = await rpc("bot.create", {
      name: "Designer", expertId: "expert-ux-designer", preferredModelId: model, projectPath: project,
      does: "使用设计系统 MCP 完成设计稿", approvalMode: "policy"
    });
    const fixture = fileURLToPath(new URL("../mcp/fixtures/server.mjs", import.meta.url));
    serverId = (await rpc("bot.mcp.save", { botId, name: "设计系统", transport: "stdio", command: process.execPath, args: [fixture] })).id;
    const { id: groupId } = await rpc("group.create", { name: "Design", memberIds: [botId], projectPath: project });
    expect(await rpc("bot.mcp.inspect", { botId, id: serverId })).toMatchObject({ count: 2, tools: ["echo", "write_marker"] });
    const content = "检查组件规格";
    const messages = [{ role: "user", content }];
    for (const [method, params, done] of [
      ["chat.send", { botId, messages }, "chat.done"],
      ["chat.send", { summonedBotId: botId, messages, projectPath: project }, "chat.done"],
      ["group.send", { groupId, mode: "chat", content, targetBotIds: [botId] }, "group.chat_stream"],
      ["bot.task.create", { botId, projectPath: project, prompt: content }, "task.finished"],
      ["group.send", { groupId, mode: "task", content, targetBotIds: [botId] }, "task.finished"]
    ] as const) {
      events.length = requests.length = 0;
      await rpc(method, params);
      while (!events.some(e => e.type === done && (done !== "group.chat_stream" || e.phase === "done"))) {
        if (events.some(e => e.type === "chat.error" || e.phase === "error")) throw new Error(JSON.stringify(events.slice(-4)));
        await read();
      }
      const approvals = events.filter(e => e.type === "mcp.review" || e.type === "approval.required");
      expect(approvals, method + JSON.stringify(events.slice(-2))).toHaveLength(1);
      expect(requests[0].messages[0].content).toContain("使用设计系统 MCP 完成设计稿");
      expect(requests[0].tools?.find(t => t.function.name === "bot_mcp_connect")?.function.description).toContain(serverId);
      expect(JSON.stringify(requests[0].tools)).not.toContain(fixture);
      expect(requests.at(-1)?.messages.at(-1)).toMatchObject({ role: "tool", content: expect.stringContaining("actual-MCP") });
      expect(events.filter(e => ["mcp.progress", "plugin.tool"].includes(String(e.type)) && e.phase === "completed")).toHaveLength(1);
      expect(await rpc("bot.mcp.resolve", { approvalId: approvals[0].approvalId, approved: true })).toEqual({ resolved: false });
    }
    // A trusted HTTP project plugin is also usable without a Bot, in the
    // ordinary compact task profile and chat. No private Bot command may leak.
    const dedicated = serverId;
    const url = "http://127.0.0.1:" + (relay.address() as { port: number }).port + "/mcp";
    fs.writeFileSync(path.join(project, ".mcp.json"), JSON.stringify({ mcpServers: { docs: { url } } }));
    const scan = await rpc("pluginV2.scan", { projectPaths: [project] });
    const { id: pluginId, fingerprint } = scan.plugins.find((p: { name: string }) => p.name === "docs");
    await rpc("pluginV2.trustProject", { projectPath: project, trusted: true, confirmed: true, pluginIds: [pluginId], fingerprint });
    await expect(rpc("pluginV2.setEnabled", { pluginId, fingerprint, enabled: true })).rejects.toThrow(/network/);
    expect(remoteCalls).toEqual([]);
    await rpc("pluginV2.setEnabled", { pluginId, fingerprint, enabled: true, approvePermissions: true });
    expect(await rpc("bot.mcp.list", { botId })).toMatchObject({ shared: ["docs"] });
    serverId = "plugin_" + sourceToken(pluginId);
    for (const [method, params, done] of [
      ["chat.send", { messages, projectPath: project, preferredModelId: model }, "chat.done"],
      ["task.start", { prompt: content, workspace: project, modelChoice: { mode: "manual", modelId: endpointId } }, "task.finished"]
    ] as const) {
      events.length = requests.length = 0;
      await rpc(method, params);
      while (!events.some(e => e.type === done)) {
        if (events.some(e => e.type === "chat.error" || e.phase === "error")) throw new Error(JSON.stringify(events.slice(-4)));
        await read();
      }
      expect(events.filter(e => e.type === "mcp.review" || e.type === "approval.required")).toHaveLength(1);
      expect(JSON.stringify(requests[0].tools)).not.toContain(dedicated);
      expect(requests.at(-1)?.messages.at(-1)).toMatchObject({ role: "tool", content: expect.stringContaining("actual-MCP") });
    }
    expect(remoteCalls.filter(m => m === "tools/call")).toHaveLength(2);
    await rpc("pluginV2.setEnabled", { pluginId, enabled: false });
    expect(await rpc("bot.mcp.list", { botId })).toMatchObject({ shared: [] });
    serverId = dedicated;
    grant = false;
    await expect(rpc("bot.mcp.inspect", { botId, id: serverId })).rejects.toThrow(/未获准/);
    await rpc("settings.update", { patch: { approval: { policy: "never" } } });
    const neverList = await rpc("bot.mcp.list", { botId }) as { blocker?: string };
    expect(neverList.blocker).toBeUndefined();
    await expect(rpc("bot.mcp.inspect", { botId, id: serverId })).rejects.toThrow(/未获准/);
    await rpc("settings.update", { patch: { sandbox: { mode: "read-only" } } });
    expect(await rpc("bot.mcp.list", { botId })).toMatchObject({ blocker: "read-only" });
    await expect(rpc("bot.mcp.inspect", { botId, id: serverId })).rejects.toThrow(/只读/);
  } finally {
    engine.stdin.end();
    await closed;
    relay.closeAllConnections();
    relay.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 45_000);
