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
const deviceToken = "smoke-device-token";
const ownKey = "smoke-own-key";
const capabilities = ["coding", "tool_use", "structured_output"];
const plan = {
  goalSummary: "读取测试文件",
  nodes: [{ id: "read", title: "读取测试文件", instruction: "读取项目内的 fixture.txt",
    expertId: "expert-fullstack-coder", dependsOn: [], isVerificationStep: false }]
};
fs.writeFileSync(path.join(home, "fixture.txt"), "private smoke fixture");

const calls = [];
const upstream = createServer(async (req, res) => {
  if (req.url === "/v1/ai/models") {
    if (req.headers.authorization !== "Bearer " + deviceToken) return res.writeHead(401).end();
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({
      data: [
        { id: "agent-fast", display_name: "日常 Agent", capabilities, price_tier: "low", pricing: { input_per_1k: 1, output_per_1k: 3 } },
        { id: "agent-vision", display_name: "视觉 Agent", capabilities: [...capabilities, "vision"], price_tier: "standard", pricing: { input_per_1k: 2, output_per_1k: 6 } },
        { id: "agent-premium", display_name: "旗舰 Agent", capabilities, price_tier: "premium", pricing: { input_per_1k: 0, output_per_1k: 0 } }
      ]
    }));
  }

  const official = req.url === "/v1/ai/chat/completions";
  if (req.method !== "POST" || (!official && req.url !== "/v1/chat/completions")) return res.writeHead(404).end();
  if (req.headers.authorization !== "Bearer " + (official ? deviceToken : ownKey)) return res.writeHead(401).end();
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  const image = body.messages.some((message) => Array.isArray(message.content) && message.content.some((part) => part.type === "image_url"));
  const toolResult = raw.includes("private smoke fixture");
  const names = (body.tools ?? []).map((tool) => tool.function.name);
  calls.push({ official, model: body.model, image, stream: Boolean(body.stream), toolResult });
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
      TASK_QUEUE_AUTO: "1", MAX_CONCURRENT_TASKS: "1", CLOUD_RELAY_URL: baseUrl, CLOUD_DEVICE_TOKEN: deviceToken,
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
  const snapshot = await rpc("models.snapshot");
  const fast = snapshot.taskModels.find((entry) => entry.actualModelName === "agent-fast");
  const vision = snapshot.taskModels.find((entry) => entry.actualModelName === "agent-vision");
  assert.equal(fast.source, "official");
  assert.equal(vision.available, true);
  assert.ok(!JSON.stringify(snapshot).includes(deviceToken));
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

  console.log("任务模型冒烟通过：目录同步、自带 Key 验证、视觉校验、重启恢复、续跑继承和 Auto 路由");
} finally {
  await stopDaemon();
  upstream.closeAllConnections();
  await new Promise((resolve) => upstream.close(resolve));
  fs.rmSync(home, { recursive: true, force: true });
}
