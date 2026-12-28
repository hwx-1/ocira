import { spawn } from "node:child_process";
import { windowsTestHome, nodeCliFixture } from "../testing/windows-environment.js";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { BOT_CREATED_KICKOFF } from "@myagent/protocol-sdk";
import { expect, test } from "vitest";

// 与桌面端一样走 stdio。使用临时 CLI 和拒绝所有推理请求的本地云网关，不读取真实凭证。
test("Bot 首聊、重试、续聊与群聊只走绑定的本机通道", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ocira-bot-chat-"));
  const db = path.join(home, "test.db");
  const binPath = path.join(home, "codex");
  const failure = path.join(home, "fail");
  fs.writeFileSync(binPath, `#!/usr/bin/env node
const fs = require("node:fs");
const prompt = fs.readFileSync(0, "utf8");
if (prompt.includes("检查公开交接")) fs.writeFileSync("group-prompt.txt", prompt);
const emit = data => console.log(JSON.stringify(data));
if (!prompt || fs.existsSync("fail")) {
  emit({ type: "turn.failed", error: { message: "Local model unavailable" } });
  process.exitCode = 1;
} else {
  const args = process.argv.slice(2);
  const model = args.includes("-m") ? args[args.indexOf("-m") + 1] : "default";
  const resumeIdx = args.indexOf("resume");
  const resumedId = resumeIdx >= 0 ? args[args.length - 2] : null;
  if (!args.includes("--ephemeral")) {
    emit({ type: "thread.started", thread_id: resumedId || "codex_thread_" + model });
  }
  const outline = prompt.includes("检查公开交接") ? "【思路摘要】核对公开的接口约定\\n" : "";
  emit({ type: "item.completed", item: { type: "agent_message", text: "<think>private-fixture</think>" + outline + (resumedId ? "续接 " + resumedId + " " : "收到 ") + model } });
  emit({ type: "turn.completed", usage: { input_tokens: 11, output_tokens: 3 } });
}
`, { mode: 0o700 });

  let cloudCalls = 0;
  const relay = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.method === "GET" && req.url === "/v1/auth/me" && req.headers.authorization === "Bearer test") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        id: "test", email: "fixture@example.test", emailVerified: true, displayName: "Fixture", createdAt: 1
      }));
      return;
    }
    if (req.url?.startsWith("/v1/ai/models")) {
      res.end(JSON.stringify({ data: [{
        id: "test", display_name: "Cloud", capabilities: ["fast"], pricing: { input_per_1k: 1, output_per_1k: 1 }
      }] }));
    } else if (req.method === "GET" && req.url === "/v1/bots") {
      // Older relays lack the backup API. This must not affect local inference.
      res.writeHead(404).end("{}");
    } else if (req.url?.startsWith("/v1/history/") || req.url?.startsWith("/v1/attachments/")) {
      // 云端历史同步与附件上传不属于“模型推理回落”；这里只统计推理请求。
      res.writeHead(200).end(JSON.stringify({ accepted: true }));
    } else {
      cloudCalls++;
      res.writeHead(402).end(JSON.stringify({ error: { message: "算力点余额不足", type: "insufficient_balance" } }));
    }
  });
  relay.listen(0, "127.0.0.1");
  await once(relay, "listening");
  const address = relay.address();
  if (!address || typeof address === "string") throw new Error("test relay unavailable");

  const engine = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: fileURLToPath(new URL("../../", import.meta.url)),
    env: {
      ...windowsTestHome(home),
      ...nodeCliFixture(binPath),
      PATH: [path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
      HOME: home, MYAGENT_HOME: home, DAEMON_DB_PATH: db, MYAGENT_TRANSPORT: "stdio",
      EXPERTS_DIR: path.join(home, "experts"), TASK_QUEUE_AUTO: "0", BOT_WEBHOOK_ENABLED: "0"
    },
    stdio: ["pipe", "pipe", "pipe"]
  });
  let log = "";
  engine.stderr.on("data", chunk => { log = (log + chunk).slice(-2000); });
  const lines = createInterface({ input: engine.stdout })[Symbol.asyncIterator]();
  async function read() {
    const line = await lines.next();
    if (line.done) throw new Error(log);
    return JSON.parse(line.value);
  }
  let id = 0;
  async function rpc(method: string, params: object = {}) {
    engine.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    while (true) {
      const msg = await read();
      if (msg.id !== id) continue;
      if (msg.error) throw new Error(msg.error.message);
      return msg.result;
    }
  }
  async function chat(
    botId: string,
    content: string,
    sessionId?: string,
    options?: { preferredModelId?: string; retry?: boolean; committedTurnV1?: boolean }
  ) {
    const { chatId } = await rpc("chat.send", {
      botId,
      sessionId,
      preferredModelId: options?.preferredModelId,
      retry: options?.retry,
      committedTurnV1: options?.committedTurnV1,
      messages: [{ role: "user", content }]
    });
    let answer = "";
    while (true) {
      const event = (await read()).params;
      if (event?.chatId !== chatId) continue;
      expect(JSON.stringify(event)).not.toContain("private-fixture");
      if (event.type === "chat.thinking") expect(event.active).toBe(true);
      if (event.type === "chat.delta") answer += event.delta;
      if (event.type === "chat.done" || event.type === "chat.error") return { ...event, answer };
    }
  }
  try {
    const now = Date.now();
    await rpc("cloud.session", {
      cloudUrl: "http://127.0.0.1:" + address.port,
      session: {
        accessToken: "test", refreshToken: "test", accessExpiresAt: now + 600_000, refreshExpiresAt: now + 900_000,
        user: { id: "test", email: "bot@example.test", emailVerified: true, displayName: "Test", createdAt: now }
      }
    });
    const expertId = (await rpc("experts.list"))[0].id;
    const create = (name: string, preferredModelId?: string) => rpc("bot.create", { name, expertId, preferredModelId });
    const model = "gpt-6.3-astra";
    const logicalModelId = "local-codex-" + model;
    await rpc("local.importAgent", { kind: "codex", binPath, model });
    const bot = await create("Named", logicalModelId);
    fs.writeFileSync(failure, "");
    const failed = await chat(bot.id, BOT_CREATED_KICKOFF, undefined, { committedTurnV1: true });
    expect(failed).toMatchObject({ type: "chat.error", message: expect.stringContaining("Local model unavailable") });
    expect(failed.committedTurn).toMatchObject({ user: { role: "user", content: BOT_CREATED_KICKOFF }, assistant: null });
    expect((await rpc("bot.syncStatus")).phase).toBe("offline");
    expect(cloudCalls).toBe(0);
    fs.unlinkSync(failure);
    const retry = await chat(bot.id, BOT_CREATED_KICKOFF, failed.sessionId, { committedTurnV1: true });
    expect(retry).toMatchObject({ type: "chat.done", answer: "收到 " + model + "\n", logicalModelId, fellBack: false });
    const history = await rpc("chat.history", { sessionId: failed.sessionId });
    expect(history.messages.map((m: { content: string }) => m.content)).toEqual([BOT_CREATED_KICKOFF, retry.answer]);
    expect(retry.messageId).toBe(history.messages.at(-1).id);
    const comparable = ({ id, role, sessionId, content, createdAt }: Record<string, unknown>) =>
      ({ id, role, sessionId, content, createdAt });
    expect(retry.committedTurn).toMatchObject({
      user: comparable(history.messages[0]), assistant: comparable(history.messages[1])
    });
    expect(retry.timing).toMatchObject({ calls: 1, attempts: 1, firstTextMs: expect.any(Number) });
    expect(Object.values(retry.timing).every(Number.isSafeInteger)).toBe(true);
    expect(await chat(bot.id, "续聊", failed.sessionId)).toMatchObject({
      type: "chat.done", logicalModelId, answer: `续接 codex_thread_${model} ${model}\n`
    });

    const legacy = await create("Legacy", "local-codex");
    const auto = await create("Auto");
    const missing = await create("Offline", "local-claude-code");
    const group = await rpc("group.create", {
      name: "Group", projectPath: home, memberIds: [missing.id, bot.id, legacy.id, auto.id]
    });
    const beforePrivate = await rpc("group.messages", { groupId: group.id });
    const openPrivate = (groupId: string, botId: string) => rpc("group.botChat.open", { groupId, botId });
    const privateChat = await openPrivate(group.id, bot.id);
    expect(await openPrivate(group.id, bot.id)).toEqual(privateChat);
    expect((await openPrivate(group.id, auto.id)).sessionId).not.toBe(privateChat.sessionId);
    const otherGroup = await rpc("group.create", { name: "Other", projectPath: home, memberIds: [bot.id] });
    expect((await openPrivate(otherGroup.id, bot.id)).sessionId).not.toBe(privateChat.sessionId);
    await expect(openPrivate(otherGroup.id, auto.id)).rejects.toThrow("不在这个群聊中");
    await expect(chat(legacy.id, "wrong bot", privateChat.sessionId)).rejects.toThrow("其他对话");
    expect(await chat(bot.id, "这一条只在单聊里", privateChat.sessionId)).toMatchObject({ type: "chat.done", logicalModelId });
    const privateHistory = await rpc("chat.history", privateChat);
    expect(privateHistory.messages[0]).toMatchObject({ content: "这一条只在单聊里" });
    expect(await rpc("group.messages", { groupId: group.id })).toEqual(beforePrivate);
    expect(await rpc("chat.sessions", { botId: bot.id })).not.toContainEqual(expect.objectContaining({ id: privateChat.sessionId }));
    await rpc("group.removeMember", { groupId: group.id, botId: bot.id });
    await expect(rpc("chat.history", privateChat)).rejects.toThrow("不在这个群聊中");
    await rpc("group.addMember", { groupId: group.id, botId: bot.id });
    expect(await openPrivate(group.id, bot.id)).toEqual(privateChat);
    const send = async (content: string) => {
      const { dispatches, messageId } = await rpc("group.send", { content, groupId: group.id, mode: "chat" });
      const pending = new Set(dispatches.map((d: { botId: string }) => d.botId));
      while (pending.size) {
        const e = (await read()).params;
        if (e?.type === "group.chat_stream") expect(JSON.stringify(e)).not.toContain("private-fixture");
        if (e?.type === "group.member_status" && ["failed", "completed"].includes(e.status)) pending.delete(e.botId);
      }
      const { messages } = await rpc("group.messages", { groupId: group.id });
      return messages.filter((m: { id: number }) => m.id > messageId);
    };
    const replies = await send("@all 收到请回答");
    expect(replies).toHaveLength(4);
    expect(JSON.stringify(replies)).not.toContain("private-fixture");
    expect(replies).toContainEqual(expect.objectContaining({ sender: "system", botId: missing.id }));
    for (const botId of [bot.id, legacy.id, auto.id]) {
      expect(replies).toContainEqual(expect.objectContaining({
        sender: "bot", botId, content: "收到 " + model, meta: expect.objectContaining({ modelId: logicalModelId })
      }));
    }
    fs.writeFileSync(failure, "");
    expect(await send("@Auto 收到请回答")).toMatchObject([{ sender: "system", botId: auto.id, content: expect.stringContaining("Local model unavailable") }]);
    expect(cloudCalls).toBe(0);
    const logs = new Database(db, { readonly: true });
    try {
      expect(logs.prepare("SELECT is_success FROM usage_logs ORDER BY id").pluck().all()).toEqual([0, 1, 1, 1, 1, 1, 1, 0]);
    } finally {
      logs.close();
    }
    fs.unlinkSync(failure);
    // Exercise the same local RPC as the desktop, then inspect what reaches a real CLI boundary.
    const source = (await rpc("group.messages", { groupId: group.id })).messages.find((m: any) => m.sender === "user");
    const edit = { action: "save", groupId: group.id, revision: 0, confirmed: true,
      entry: { kind: "contract", text: "接口采用 v42", sourceMessageId: source.id } };
    const saved = await rpc("group.handoff.edit", edit);
    expect(saved).toMatchObject({ revision: 1, sources: [{ text: "@all 收到请回答" }] });
    expect(await rpc("group.handoff.read", { groupId: group.id })).toEqual(saved);
    await expect(rpc("group.handoff.edit", edit)).rejects.toThrow("已更新");
    await expect(rpc("group.handoff.edit", { ...edit, groupId: otherGroup.id })).rejects.toThrow("本群公开消息");
    expect(await send("@Auto 检查公开交接")).toMatchObject([{
      sender: "bot", botId: auto.id, content: "收到 " + model,
      meta: { replyProgress: { summary: "核对公开的接口约定", firstTextAt: expect.any(Number), finishedAt: expect.any(Number) } }
    }]);
    const prompt = fs.readFileSync(path.join(home, "group-prompt.txt"), "utf8");
    expect(prompt.match(/接口采用 v42/g)).toHaveLength(1);
    expect(prompt.match(/检查公开交接/g)).toHaveLength(1);
    expect(prompt).not.toContain("这一条只在单聊里");

    // A transport timeout/retry must not fan out or recreate a model turn.
    const payload = { groupId: group.id, mode: "chat", content: "@Auto 仅发一次", requestId: "group-retry-1" };
    const firstSend = await rpc("group.send", payload);
    expect(firstSend.dispatches.map((d: { botId: string }) => d.botId)).toEqual([auto.id]);
    const replay = await rpc("group.send", payload);
    expect(replay).toEqual({ ...firstSend, duplicated: true });
    await expect(rpc("group.send", { ...payload, content: "不同消息" })).rejects.toThrow("不同的群消息");
    const { messages: retried } = await rpc("group.messages", { groupId: group.id });
    expect(retried.filter((message: { sender: string; content: string }) =>
      message.sender === "user" && message.content === payload.content
    )).toHaveLength(1);
    // No @ now routes to one responder; explicit @all was exercised above.
    const defaultSend = await rpc("group.send", { groupId: group.id, mode: "chat", content: "仅默认成员回复" });
    expect(defaultSend.dispatches).toHaveLength(1);
    await rpc("local.importAgent", { kind: "codex", binPath, model: "default" });
    expect(await chat(legacy.id, "沿用 CLI 默认")).toMatchObject({
      type: "chat.done", logicalModelId: "local-codex", answer: "收到 default\n"
    });
    await rpc("models.toggleEndpoint", { endpointId: "ep-" + logicalModelId, enabled: false });
    const disabledTurn = await chat(bot.id, "已禁用");
    expect(disabledTurn).toMatchObject({ type: "chat.error", message: expect.stringContaining("本机模型") });
    // 重新导入（重新启用）后直接重试同一条普通消息，不重复落库。
    await rpc("local.importAgent", { kind: "codex", binPath, model });
    const reenabledRetry = await chat(bot.id, "已禁用", disabledTurn.sessionId, { retry: true });
    expect(reenabledRetry).toMatchObject({ type: "chat.done", logicalModelId, answer: "收到 " + model + "\n" });
    const disabledHistory = await rpc("chat.history", { sessionId: disabledTurn.sessionId });
    expect(disabledHistory.messages.map((m: { content: string }) => m.content)).toEqual(["已禁用", reenabledRetry.answer]);

    // 对照组：用户明确选中云模型时正常报错；随后切换到本机模型或聊天默认并重试，直接生效且不重复落库。
    const official = await create("Official", "cloud-test");
    const cloudFail = await chat(official.id, "hi");
    expect(cloudFail).toMatchObject({ type: "chat.error", message: expect.stringContaining("算力点余额不足") });
    expect(cloudCalls).toBe(1);
    await rpc("bot.update", { botId: official.id, preferredModelId: "local-codex" });
    const switchedRetry = await chat(official.id, "hi", cloudFail.sessionId, { preferredModelId: "local-codex", retry: true });
    expect(switchedRetry).toMatchObject({ type: "chat.done", logicalModelId: "local-codex", answer: "收到 default\n" });
    const switchedHistory = await rpc("chat.history", { sessionId: cloudFail.sessionId });
    expect(switchedHistory.messages.map((m: { content: string }) => m.content)).toEqual(["hi", switchedRetry.answer]);
    await rpc("bot.update", { botId: official.id, preferredModelId: null });
    expect(await chat(official.id, "切回聊天默认", cloudFail.sessionId)).toMatchObject({
      type: "chat.done", logicalModelId, answer: `续接 codex_thread_default ${model}\n`
    });
    expect(cloudCalls).toBe(1);

    fs.unlinkSync(binPath);
    expect(await chat(legacy.id, "程序路径已失效")).toMatchObject({ type: "chat.error", message: expect.stringContaining("ENOENT") });
    expect(cloudCalls).toBe(1);
  } finally {
    if (engine.exitCode === null && engine.signalCode === null) {
      const exit = once(engine, "exit");
      engine.stdin.end();
      await exit;
    }
    relay.closeAllConnections();
    relay.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
}, 60_000);
