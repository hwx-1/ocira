// pnpm --filter @myagent/protocol-sdk build && node scripts/agent-model-smoke.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { createServer as createTcpServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const daemonDir = fileURLToPath(new URL("../packages/agent-daemon/", import.meta.url));
const require = createRequire(path.join(daemonDir, "package.json"));
const WebSocket = require("ws");
const home = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-task-model-"));
const fixture = "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAAAAACPAi4CAAAAKUlEQVR4nO3MQREAAAwCIPuX1hD77SAA6VEEAoFAIBAIBAKBQCAQfA8Gpwvw4pr3blgAAAAASUVORK5CYII=";
const cloudAccessToken = "smoke-cloud-access-token";
const ownKey = "smoke-own-key";
const capabilities = ["coding", "tool_use", "structured_output"];
const catalog = JSON.parse(fs.readFileSync(new URL("../apps/cloud-relay/official-models.fluxlane.json", import.meta.url), "utf8"));
const plan = {
  goalSummary: "读取测试文件",
  nodes: [{ id: "read", title: "读取测试文件", instruction: "读取项目内的 fixture.txt",
    expertId: "expert-fullstack-coder", dependsOn: [], isVerificationStep: false }]
};
fs.writeFileSync(path.join(home, "fixture.txt"), "private smoke fixture");

const calls = [];
const fixtureArguments = { filePath: "fixture.txt" };
const reasoningItem = { type: "reasoning", id: "rs_mock", encrypted_content: "opaque-reasoning", summary: [] };

const upstream = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/v1/ai/models") {
    if (req.headers.authorization !== "Bearer " + cloudAccessToken) return res.writeHead(401).end();
    const protocols = url.searchParams.get("protocols")?.split(",") ?? [];
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({
      data: [
        { id: "agent-fast", display_name: "日常 Agent", capabilities, price_tier: "low", pricing: { input_per_1k: 1, output_per_1k: 3 } },
        { id: "agent-vision", display_name: "视觉 Agent", upstream_model_ids: ["deepseek-v4.1-flash"],
          capabilities: [...capabilities, "vision"], price_tier: "standard", pricing: { input_per_1k: 2, output_per_1k: 6 } },
        { id: "agent-premium", display_name: "旗舰 Agent", capabilities, price_tier: "premium", pricing: { input_per_1k: 0, output_per_1k: 0 } },
        ...catalog.models.map((model) => ({
          id: model.id, display_name: model.displayName, upstream_model_ids: [model.upstreamModel],
          protocol: model.protocol, available: protocols.includes(model.protocol),
          capabilities: model.capabilities, price_tier: model.priceTier,
          pricing: { input_per_1k: model.usdPerMillion.input * 600, output_per_1k: model.usdPerMillion.output * 600 }
        }))
      ]
    }));
  }
  if (req.method === "GET" && req.url === "/v1/models") {
    if (req.headers.authorization !== "Bearer " + ownKey) return res.writeHead(401).end();
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ data: [{ id: "MiniMax-M3" }, { id: "deepseek-v4.1-flash" }, { id: "MiniMax-M3" }, {}] }));
  }

  const isResponses = url.pathname === "/v1/ai/responses";
  const gemini = url.pathname.match(/^\/v1\/ai\/gemini\/models\/([^:]+):(streamGenerateContent|generateContent)$/);
  const official = isResponses || Boolean(gemini) || req.url === "/v1/ai/chat/completions";
  if (req.method !== "POST" || (!official && req.url !== "/v1/chat/completions")) return res.writeHead(404).end();
  if (req.headers.authorization !== "Bearer " + (official ? cloudAccessToken : ownKey)) return res.writeHead(401).end();
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  const toolResult = raw.includes("private smoke fixture");
  const json = (value) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(value));
  const writeEvent = (value) => res.write(`data: ${JSON.stringify(value)}\n\n`);
  const reject = (message) => res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { message } }));
  if (isResponses) {
    if (body.temperature !== undefined || body.store !== false || !body.include?.includes("reasoning.encrypted_content")) {
      return reject("GPT 6.2 请求参数不兼容");
    }
    const replayed = body.input.some((item) => item.encrypted_content === reasoningItem.encrypted_content);
    if (toolResult && !replayed) return reject("Responses 缺少原始推理条目");
    if (body.stream && body.tools?.some((tool) => tool.type === "function" && tool.strict !== false)) {
      return reject("Agent 工具定义含可选字段");
    }
    calls.push({ official, model: body.model, protocol: "responses", stream: Boolean(body.stream), toolResult, replayed });
    const response = { id: "resp_mock", created_at: 1, model: body.model,
      incomplete_details: null, usage: { input_tokens: 20, output_tokens: 10 } };
    const message = (text) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] });
    if (!body.stream) return json({ ...response, output: [reasoningItem, message(JSON.stringify(plan))] });
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    writeEvent({ type: "response.created", response });
    if (!toolResult) {
      const item = { type: "function_call", id: "tool_mock", call_id: "call_mock", name: "fs_readFile",
        arguments: JSON.stringify(fixtureArguments), status: "completed" };
      writeEvent({ type: "response.output_item.added", output_index: 1, item: { ...item, arguments: "" } });
      writeEvent({ type: "response.output_item.done", output_index: 1, item });
      writeEvent({ type: "response.completed", response: { ...response, output: [reasoningItem, item] } });
    } else {
      writeEvent({ type: "response.output_text.delta", delta: "测试任务完成" });
      writeEvent({ type: "response.completed", response });
    }
    return res.end();
  }
  if (gemini) {
    if (req.headers["x-goog-api-key"]) return reject("Google SDK 的占位密钥不能送到 Relay");
    const stream = gemini[2] === "streamGenerateContent";
    const image = body.contents.some((content) => content.parts.some((part) => part.inlineData?.mimeType === "image/png"));
    const originalTurn = body.contents.find((content) => content.parts.some((part) => part.thoughtSignature === "gemini_signature"));
    const responseId = body.contents.at(-1)?.parts[0]?.functionResponse?.id;
    const replayed = Boolean(originalTurn) && responseId === "gemini_function_id";
    if (toolResult && !replayed) return reject("Gemini 缺少原始 thoughtSignature 或 functionCall ID");
    calls.push({ official, model: gemini[1], protocol: "gemini", stream, image, toolResult, replayed });
    const usageMetadata = { promptTokenCount: 20, candidatesTokenCount: 10, totalTokenCount: 30 };
    const result = (parts) => ({ candidates: [{ content: { parts }, finishReason: "STOP" }], usageMetadata });
    if (!stream) return json(result([{ text: image ? "测试图片" : JSON.stringify(plan) }]));
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    // 流式读图没有声明工具，只有随后的 Agent 执行阶段才会提供 fs_readFile。
    const parts = image || toolResult
      ? [{ text: image ? "测试图片" : "测试任务完成" }]
      : [{ functionCall: { id: "gemini_function_id", name: "fs_readFile", args: fixtureArguments }, thoughtSignature: "gemini_signature" }];
    writeEvent(result(parts));
    return res.end();
  }
  const image = body.messages.some((message) => Array.isArray(message.content) && message.content.some((part) => part.type === "image_url"));
  const names = (body.tools ?? []).map((tool) => tool.function.name);
  const replayed = body.messages.some((message) => message.reasoning_content === "工具推理内容");
  if (body.model === "kimi-k3" && (body.temperature !== undefined || (toolResult && !replayed))) {
    return reject("Kimi K3 需要默认温度和原始工具推理内容");
  }
  calls.push({ official, model: body.model, protocol: "chat-completions", image, stream: Boolean(body.stream), toolResult, replayed });
  if (names.some((name) => !/^[a-zA-Z0-9_-]+$/.test(name))) {
    res.writeHead(400, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: { message: "invalid function name" } }));
  }

  const usage = { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 };
  if (!body.stream) {
    res.writeHead(200, { "Content-Type": "application/json" });
    const content = raw.includes("ready set to true") ? JSON.stringify({ ready: true }) : JSON.stringify(plan);
    const name = names[0];
    const message = name
      ? { role: "assistant", content: null, tool_calls: [{ id: "call_json", type: "function", function: { name, arguments: content } }] }
      : { role: "assistant", content };
    return res.end(JSON.stringify({
      id: "completion", model: body.model, choices: [{ index: 0,
        message, finish_reason: name ? "tool_calls" : "stop" }], usage
    }));
  }
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  const chunk = (delta, finish = null) => res.write("data: " + JSON.stringify({
    id: "chunk", model: body.model, choices: [{ index: 0, delta, finish_reason: finish }]
  }) + "\n\n");
  if (raw.includes("等待槽位")) {
    chunk({ content: "保持运行" });
    return;
  }
  const tool = names.includes("verify_connection") ? "verify_connection"
    : !toolResult && names.includes("fs_readFile") ? "fs_readFile" : null;
  if (tool) {
    const args = tool === "verify_connection" ? { ready: true } : { filePath: "fixture.txt" };
    if (body.model === "kimi-k3") chunk({ reasoning_content: "工具推理内容" });
    chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function",
      function: { name: tool, arguments: JSON.stringify(args) } }] });
    chunk({}, "tool_calls");
  } else {
    chunk({ content: image ? "一张测试图片" : "测试任务完成" }, "stop");
  }
  res.end("data: " + JSON.stringify({ id: "chunk", model: body.model, choices: [], usage }) + "\n\ndata: [DONE]\n\n");
});

await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
const baseUrl = "http://127.0.0.1:" + upstream.address().port;
const portProbe = createTcpServer();
await new Promise((resolve) => portProbe.listen(0, "127.0.0.1", resolve));
const daemonPort = portProbe.address().port;
await new Promise((resolve) => portProbe.close(resolve));

let child;
let socket;
let daemonLog = "";
let id = 0;
const pending = new Map();

async function until(fn, label, timeoutMs = 10_000) {
  const stopAt = Date.now() + timeoutMs;
  while (Date.now() < stopAt) {
    const result = await fn();
    if (result) return result;
    await sleep(50);
  }
  throw new Error(label + "\n" + daemonLog);
}

async function startDaemon() {
  child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: daemonDir,
    env: { ...process.env, MYAGENT_HOME: home, DAEMON_DB_PATH: path.join(home, "agent.db"),
      DAEMON_PORT: String(daemonPort), DAEMON_HOST: "127.0.0.1", EXPERTS_DIR: path.join(daemonDir, "experts"),
      TASK_QUEUE_AUTO: "1", MAX_CONCURRENT_TASKS: "1",
      OFFICIAL_MODELS_CONFIG: path.join(home, "absent.json"),
      OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "", DEEPSEEK_API_KEY: "", OLLAMA_BASE_URL: "" },
    stdio: ["ignore", "pipe", "pipe"]
  });
  child.stdout.on("data", (data) => { daemonLog += data; });
  child.stderr.on("data", (data) => { daemonLog += data; });
  await until(async () => {
    const ws = new WebSocket("ws://127.0.0.1:" + daemonPort);
    try {
      await once(ws, "open");
      socket = ws;
      return true;
    } catch {
      if (child.exitCode !== null) throw new Error(daemonLog);
      return false;
    }
  }, "Daemon 启动超时");
  socket.on("message", (data) => {
    const result = JSON.parse(data.toString());
    const request = pending.get(result.id);
    if (!request) return;
    pending.delete(result.id);
    clearTimeout(request.timer);
    if (result.error) request.reject(new Error(result.error.message));
    else request.resolve(result.result);
  });
}

async function stopDaemon() {
  socket?.terminate();
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
}

function rpc(method, params = {}) {
  return new Promise((resolve, reject) => {
    const requestId = ++id;
    const timer = setTimeout(() => {
      pending.delete(requestId);
      reject(new Error(method + " 未响应"));
    }, 10_000);
    pending.set(requestId, { resolve, reject, timer });
    socket.send(JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }));
  });
}

const modelChoice = (modelId) => ({ mode: "manual", modelId });
const start = (prompt, choice, attachmentIds) =>
  rpc("task.start", { prompt, workspace: home, modelChoice: choice, attachmentIds });
const completed = (taskId) => until(async () => {
  const task = (await rpc("task.list")).find((entry) => entry.id === taskId);
  if (task?.status === "failed") {
    const detail = await rpc("task.events", { taskId });
    throw new Error(JSON.stringify(detail.events.map((item) => item.event)) + "\n" + daemonLog);
  }
  return task?.status === "completed" && task;
}, "任务完成超时");

try {
  await startDaemon();
  const now = Date.now();
  const cloud = await rpc("cloud.session", {
    cloudUrl: baseUrl,
    session: {
      accessToken: cloudAccessToken, refreshToken: "smoke-cloud-refresh-token",
      accessExpiresAt: now + 600_000, refreshExpiresAt: now + 3_600_000,
      user: { id: "smoke-user", email: "smoke@example.test", emailVerified: true, displayName: "Smoke", createdAt: now }
    }
  });
  assert.equal(cloud.linked, true);
  const snapshot = await rpc("models.snapshot");
  const fast = snapshot.taskModels.find((entry) => entry.actualModelName === "agent-fast");
  const vision = snapshot.taskModels.find((entry) => entry.actualModelName === "agent-vision");
  assert.equal(fast.source, "official");
  assert.equal(vision.available, true);
  assert.deepEqual(vision.upstreamModelIds, ["deepseek-v4.1-flash"]);
  assert.ok(!JSON.stringify(snapshot).includes(cloudAccessToken));
  assert.equal(catalog.models.length, 14);
  for (const model of catalog.models) {
    const entry = snapshot.taskModels.find((option) => option.actualModelName === model.id);
    assert.equal(entry?.displayName, model.id);
    assert.deepEqual(entry.upstreamModelIds, [model.id]);
    assert.equal(entry.source, "official");
    assert.equal(entry.available, true);
  }
  const remote = await rpc("models.fetchRemoteModels", {
    providerType: "openai-compatible", baseUrl: baseUrl + "/v1", apiKey: ownKey
  });
  assert.equal(remote.ok, true);
  assert.deepEqual(remote.models, ["MiniMax-M3", "deepseek-v4.1-flash"]);
  const personal = await rpc("models.addPersonal", {
    displayName: "视觉 Agent", baseUrl: baseUrl + "/v1", actualModelName: "agent-vision", apiKey: ownKey, vision: true
  });
  const own = personal.taskModels.find((entry) => entry.source === "byok" && entry.actualModelName === "agent-vision");
  assert.notEqual(own.id, vision.id);

  const attachment = await rpc("attachment.upload", { name: "fixture.png", mimeType: "image/png", data: fixture });
  await assert.rejects(start("测试图片校验", modelChoice(fast.id), [attachment.id]), /无法读取图片/);
  await start("等待槽位", modelChoice(fast.id));
  const queued = await start("恢复队列中的图片任务", modelChoice(vision.id), [attachment.id]);
  assert.equal(queued.status, "queued");
  await stopDaemon();
  const beforeRestore = calls.length;
  await startDaemon();
  const restored = await completed(queued.taskId);
  assert.deepEqual(restored.modelChoice, modelChoice(vision.id));
  const restoredCalls = calls.slice(beforeRestore);
  assert.ok(restoredCalls.some((entry) => entry.image));
  assert.ok(restoredCalls.some((entry) => entry.toolResult));
  assert.ok(restoredCalls.every((entry) => entry.official && entry.model === "agent-vision"));

  const personalTask = await start("使用自带模型", modelChoice(own.id), [attachment.id]);
  const ownDone = await completed(personalTask.taskId);
  assert.equal(ownDone.modelSource, "byok");
  const beforeFollowUp = calls.length;
  await rpc("task.followUp", { taskId: ownDone.id, prompt: "继续使用同一配置" });
  const followed = await completed(ownDone.id);
  assert.deepEqual(followed.modelChoice, modelChoice(own.id));
  assert.ok(calls.slice(beforeFollowUp).every((entry) => !entry.official && entry.model === "agent-vision"));
  const auto = await rpc("task.followUp", { taskId: ownDone.id, prompt: "切换到 Auto", modelChoice: { mode: "auto" } });
  await completed(auto.taskId);
  assert.equal(calls.at(-1).official, true);
  assert.equal(calls.at(-1).model, "agent-fast");

  for (const [model, protocol] of [["gpt-6.2-sol", "responses"], ["gemini-4-argon", "gemini"], ["kimi-k3", "chat-completions"]]) {
    const before = calls.length;
    const selection = modelChoice(`ep-cloud-${model}`);
    const task = await start(`验证 ${model} 的平台供给`, selection, protocol === "gemini" ? [attachment.id] : undefined);
    const finished = await completed(task.taskId);
    const taskCalls = calls.slice(before);
    assert.equal(finished.modelSource, "official");
    assert.deepEqual(finished.modelChoice, selection);
    assert.ok(taskCalls.every((call) => call.protocol === protocol && call.model === model));
    if (protocol === "gemini") assert.ok(taskCalls.some((call) => call.stream && call.image));
    assert.ok(taskCalls.some((call) => !call.stream));
    assert.ok(taskCalls.some((call) => call.stream && call.toolResult && call.replayed));
    if (protocol === "gemini") assert.ok(taskCalls.some((call) => call.image));
  }

  console.log("任务模型冒烟通过：14 款目录、三种协议的规划和工具回传、视觉校验、重启恢复、续跑继承与 Auto 路由");
} finally {
  await stopDaemon();
  upstream.closeAllConnections();
  await new Promise((resolve) => upstream.close(resolve));
  fs.rmSync(home, { recursive: true, force: true });
}
