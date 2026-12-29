import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import os from "node:os";
import { createInterface } from "node:readline";
import { expect, test, vi } from "vitest";
import { startIsolatedDaemon } from "../testing/isolated-daemon.js";

interface Wire {
  stream: boolean;
  tool_choice?: unknown;
  tools?: { function: { name: string } }[];
  messages: { role: string; content: string }[];
}

// Only script the model. Use real desktop RPC, model tool schema, HTTP redirects,
// role loading, agent loops, group worktrees and the private desktop event channel.
test("desktop chat, group members and workspace agents can open and read a real page", async () => {
  const gitEnv = { GIT_AUTHOR_NAME: "Test", GIT_COMMITTER_NAME: "Test", GIT_AUTHOR_EMAIL: "test@invalid",
    GIT_COMMITTER_EMAIL: "test@invalid", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull };
  const app = await startIsolatedDaemon({ transport: "stdio", executable: process.env.OCIRA_TEST_SIDECAR,
    env: { ...gitEnv, BOT_WEBHOOK_ENABLED: "0", SANDBOX_MODE: "workspace-write" } });
  const { rpc, workspace: project } = app;
  const calls: Wire[] = [];
  const events: Record<string, unknown>[] = [];
  const lines = createInterface({ input: app.child.stdout! });
  lines.on("line", line => {
    const message = JSON.parse(line);
    if (message.params) events.push(message.params);
  });
  const model = "web-fixture";
  let target = "";
  let name = "browser_fetch";
  let hits = 0;
  let workflow = false;
  const server = createServer(async (req, res) => {
    if (req.url === "/page") {
      hits++;
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return void res.end("<title>本地演示</title><h1>真实正文 741</h1><a href='/next'>下一页</a><script>secret</script>");
    }
    if (req.url !== "/v1/chat/completions") return void res.end('{"data":[]}');
    let body = "";
    for await (const chunk of req) body += chunk;
    const wire: Wire = JSON.parse(body);
    if (!wire.stream) {
      res.setHeader("Content-Type", "application/json");
      if (workflow) {
        const planner = wire.tools?.[0]?.function.name;
        const plan = JSON.stringify({ goalSummary: "核对网页", nodes: [
          { id: "observe", title: "核对站点", instruction: "读取 " + target, dependsOn: [], expertId: "general-assistant", isVerificationStep: false },
          { id: "report", title: "报告", instruction: "仅根据上一步输出给出结论", dependsOn: ["observe"], expertId: "general-assistant",
            isVerificationStep: false, writePaths: [] }
        ] });
        const message = planner ? { role: "assistant", content: null, tool_calls: [{ id: "plan", type: "function",
          function: { name: planner, arguments: plan } }] } : { role: "assistant", content: plan };
        return void res.end(JSON.stringify({ id: "plan", object: "chat.completion", created: 1, model,
          choices: [{ index: 0, message, finish_reason: planner ? "tool_calls" : "stop" }] }));
      }
      return void res.end(JSON.stringify({ id: "summary", object: "chat.completion", created: 1, model,
        choices: [{ index: 0, message: { role: "assistant", content: "{}" }, finish_reason: "stop" }] }));
    }
    calls.push(wire);
    const last = wire.messages.at(-1);
    const invoke = last?.role !== "tool" && wire.tools?.some(t => t.function.name === name);
    const delta = invoke ? { tool_calls: [{ index: 0, id: "t" + calls.length, type: "function",
      function: { name, arguments: JSON.stringify(name === "browser_search" ? { query: "React 最新版本" } : { url: target }) } }] } : { content: "已完成本轮核对。" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const [part, reason] of [[{ role: "assistant" }, null], [delta, null], [{}, invoke ? "tool_calls" : "stop"]]) {
      res.write("data: " + JSON.stringify({ id: "s", model, created: 1, object: "chat.completion.chunk",
        choices: [{ index: 0, delta: part, finish_reason: reason }] }) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
  });
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: project, env: { ...process.env, ...gitEnv } });
    git("init", "-q", "-b", "main");
    git("commit", "--allow-empty", "-qm", "init");
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = "http://127.0.0.1:" + (server.address() as { port: number }).port;
    target = origin + "/page";
    await rpc("models.createLogicalModel", { id: model, displayName: model, capabilities: ["coding", "tool_use", "fast"], contextWindow: 65536 });
    const pool = await rpc<{ taskModels: { logicalModelId: string; id: string }[] }>("models.addEndpoint", {
      logicalModelId: model, providerType: "openai-compatible", baseUrl: origin + "/v1", actualModelName: model, apiKey: "fixture"
    });
    const modelId = pool.taskModels.find(t => t.logicalModelId === model)!.id;
    const bot = async (name: string, expertId: string) => (await rpc<{ id: string }>("bot.create",
      { name, expertId, preferredModelId: model, projectPath: project, approvalMode: "policy" })).id;
    const botId = await bot("前端", "expert-frontend-engineer");
    const second = await bot("设计", "expert-ux-designer");
    const restricted = await bot("只读", "expert-code-reviewer");
    const { id: groupId } = await rpc<{ id: string }>("group.create",
      { name: "测试组", memberIds: [botId, second], projectPath: project });
    const { sessionId } = await rpc<{ sessionId: string }>("group.botChat.open", { groupId, botId });
    const content = "看看 " + target + " 这个页面，概括里面的内容";
    const chat = (content: string) => ({ messages: [{ role: "user", content }], preferredModelId: model });
    const task = (prompt: string) => ({ prompt, workspace: project, isolation: "local", modelChoice: { mode: "manual", modelId } });
    const opened = () => events.filter(e => e.type === "browser.open_url");
    const tools = () => calls[0]?.tools?.map(t => t.function.name).filter(n => n.startsWith("browser_")) ?? [];
    const toolReplies = () => calls.flatMap(c => c.messages.filter(m => m.role === "tool").map(m => m.content));
    async function round(method: string, params: Record<string, unknown>, done: string, count = 1) {
      calls.length = events.length = hits = 0;
      const result = await rpc<{ mode?: string; dispatches?: unknown[] }>(method, params);
      if (method === "group.send" && done === "group.chat_stream") expect(result.mode).toBe("chat");
      if (method === "group.share") count = result.dispatches?.length || 1;
      await vi.waitUntil(() => {
        const finished = events.filter(e => e.type === done && (done !== "group.chat_stream" || e.phase === "done"));
        const failed = events.find(e => e.type === "chat.error" || e.type === "group.chat_stream" && e.phase === "error");
        if (failed) throw new Error(method + JSON.stringify(failed));
        return finished.length >= count;
      }, { timeout: 12_000, interval: 25 });
    }
    for (const [method, params, done] of [
      ["chat.send", { ...chat(content), projectPath: project }, "chat.done"],
      ["chat.send", { ...chat(content), botId }, "chat.done"],
      ["chat.send", { ...chat(content), botId, sessionId }, "chat.done"],
      ["chat.send", { ...chat(content), summonedBotId: botId, projectPath: project }, "chat.done"],
      ["group.send", { groupId, mode: "chat", content, targetBotIds: [botId] }, "group.chat_stream"],
      ["task.start", task(content), "task.finished"],
      ["bot.task.create", { botId, projectPath: project, prompt: content }, "task.finished"],
      ["group.send", { groupId, mode: "task", content, targetBotIds: [botId] }, "task.finished"]
    ] as const) {
      await round(method, params, done);
      expect(tools(), method + JSON.stringify(events.slice(-1))).toEqual(expect.arrayContaining(["browser_open", "browser_fetch"]));
      expect(toolReplies().join(""), method).toContain("真实正文 741");
      expect(toolReplies().join("")).toContain(origin + "/next");
      expect(toolReplies().join("")).not.toContain("secret");
      expect(hits).toBe(1);
      expect(opened(), method).toHaveLength(1);
      expect(opened()[0]?.url).toBe(target);
      expect(Boolean(opened()[0]?.taskId)).toBe(done === "task.finished");
      expect(opened()[0]).not.toHaveProperty("seq");
    }
    await round("group.send", { groupId, mode: "chat", content, targetBotIds: [botId, second] }, "group.chat_stream", 2);
    expect(hits).toBe(2);
    expect(opened()).toHaveLength(1);
    workflow = true;
    await round("task.start", { ...task("逐步核对 " + target + " 的网页内容，再根据核对结果整理结论"), autoWorkflow: true }, "task.finished");
    expect(events.some(e => e.type === "dag.workflow_ready")).toBe(true);
    expect(toolReplies().join("")).toContain("真实正文 741");
    expect(hits).toBe(1);
    expect(opened()).toHaveLength(1);
    workflow = false;
    await round("chat.send", chat("只读取正文 " + target), "chat.done");
    expect(hits).toBe(1);
    expect(opened()).toHaveLength(0);
    name = "skip";
    // Even a dated question followed by formatting constraints should allow
    // native search. A model that chooses to answer directly must cause no GET.
    const dated = "下周二去苏州需要带外套吗？请简短回答。";
    for (const [method, params, done] of [
      ["chat.send", { ...chat(dated), botId }, "chat.done"],
      ["group.send", { groupId, mode: "chat", content: dated, targetBotIds: [botId] }, "group.chat_stream"],
      ["task.start", task(dated), "task.finished"]
    ] as const) {
      await round(method, params, done);
      expect(tools()[0], method).toBe("browser_search");
      expect(calls[0].tool_choice).toBe("auto");
      expect(hits).toBe(0);
      expect(opened()).toHaveLength(0);
    }
    await round("chat.send", chat("对这个问题有哪些思路？"), "chat.done");
    expect(tools()).toContain("browser_search");
    expect(hits).toBe(0);
    expect(opened()).toHaveLength(0);
    name = "browser_open";
    await round("chat.send", chat("打开浏览器预览 " + target), "chat.done");
    expect(opened()).toHaveLength(1);
    expect(hits).toBe(0);
    expect(calls[0].tools?.some(t => t.function.name.startsWith("computer_"))).toBe(false);
    await round("group.send", { groupId, mode: "chat", targetBotIds: [botId], content: "帮我打开小红书" }, "group.chat_stream");
    expect(tools()).toContain("browser_open");
    expect(opened().map(event => event.url)).toEqual([target]); // Use the model's fixture URL, never infer an address.
    await rpc("settings.update", { patch: { execution: { groupChatAutoDispatch: true } } });
    const withLead = await rpc<{ id: string }>("group.create",
      { name: "总控组", memberIds: [botId, second], coordinatorBotId: second, projectPath: project });
    for (const params of [{ groupId, targetBotIds: [botId] }, { groupId: withLead.id }]) {
      await round("group.send", { ...params, mode: "chat", content: "打开浏览器预览 " + target }, "group.chat_stream");
      expect(opened()).toHaveLength(1);
      expect(events.some(event => event.type === "task.finished")).toBe(false);
    }
    await round("group.share", { groupId, projectPath: project, memberIds: [botId, second],
      content: "打开浏览器预览 " + target, requestId: "share-fixture" }, "group.chat_stream");
    expect(tools()).toEqual([]);
    expect(opened()).toHaveLength(0);
    for (const params of [chat("你好"), chat("不要联网，解释 " + target), chat("不要点开这个链接 " + target),
      { ...chat(content), botId: restricted }]) {
      await round("chat.send", params, "chat.done");
      expect(tools()).toEqual([]);
      expect(opened()).toHaveLength(0);
    }
    name = "browser_search";
    await rpc("settings.update", { patch: { browser: { searchEngine: "baidu", blockedDomains: ["baidu.com"] } } });
    for (const [method, params, done] of [
      ["chat.send", chat("帮我查一下 React 最新版本"), "chat.done"],
      ["task.start", task("帮我查一下 React 最新版本"), "task.finished"]
    ] as const) {
      await round(method, params, done);
      expect(tools()).toContain("browser_search");
      expect(toolReplies().join("")).toContain("www.baidu.com");
      expect(opened()).toHaveLength(0);
    }
    name = "browser_open";
    await rpc("settings.update", { patch: { browser: { blockedDomains: ["127.0.0.1"] } } });
    await round("chat.send", chat(content), "chat.done");
    expect(toolReplies().join("")).toContain("黑名单");
    expect(opened()).toHaveLength(0);
    await rpc("settings.update", { patch: { browser: { enabled: false } } });
    for (const [method, params, done] of [
      ["chat.send", { ...chat(content), botId }, "chat.done"],
      ["group.send", { groupId, mode: "chat", content, targetBotIds: [botId] }, "group.chat_stream"],
      ["task.start", task(content), "task.finished"]
    ] as const) {
      await round(method, params, done);
      expect(tools()).toEqual([]);
      expect(opened()).toHaveLength(0);
    }
  } finally {
    lines.close();
    await app.stop();
    server.closeAllConnections();
    server.close();
  }
}, 60_000);
