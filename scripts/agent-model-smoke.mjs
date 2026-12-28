// pnpm --filter @myagent/protocol-sdk build && node scripts/agent-model-smoke.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { createServer as createTcpServer } from "node:net";
import { createInterface } from "node:readline";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const daemonDir = fileURLToPath(new URL("../packages/agent-daemon/", import.meta.url));
const require = createRequire(path.join(daemonDir, "package.json"));
const WebSocket = require("ws");
// Optional compiled engine, using the same stdio transport as the Tauri host.
const sidecar = process.env.MYAGENT_SMOKE_SIDECAR ? path.resolve(process.env.MYAGENT_SMOKE_SIDECAR) : undefined;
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
let vectorTrace;
const turnRequests = [];
const interruptedSteps = new Set();
const failureRequests = { cancel: 0, auth: 0, unavailable: 0 };
const queuedCheck = "只读核对 memory.ts，报告结果。";
const interviewGoal = "请优化项目的记忆功能，改为自动总结";
const recommendation = "推荐方案 A 将 memory.ts 的 auto 设置为 true";
const interviewAnswer = "Q1 " + recommendation + "。\n" + "核对设置与约束。".repeat(130) + "请确认。";
const fixtureArguments = { filePath: "fixture.txt" };
const reasoningItem = { type: "reasoning", id: "rs_mock", encrypted_content: "opaque-reasoning", summary: [] };

const upstream = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/v1/auth/me" && req.headers.authorization === "Bearer " + cloudAccessToken) {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      id: "smoke-user", email: "smoke@example.test", emailVerified: true, displayName: "Smoke", createdAt: 1
    }));
    return;
  }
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
  if (vectorTrace) vectorTrace.push({ stream: !!body.stream, recalled: raw.includes("数据库备份") });
  const toolResult = raw.includes("private smoke fixture");
  const json = (value) => res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(value));
  const writeEvent = (value) => res.write(`data: ${JSON.stringify(value)}\n\n`);
  const reject = (message) => res.writeHead(400, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { message } }));
  const fault = raw.match(/SMOKE_FAILURE_(cancel|auth|unavailable)/)?.[1];
  if (fault && body.stream) {
    failureRequests[fault]++;
    if (fault === "unavailable") return res.destroy();
    return res.writeHead(fault === "cancel" ? 429 : 401, {
      "Content-Type": "application/json", "Retry-After": "30"
    }).end(JSON.stringify({ error: { message: "test failure" } }));
  }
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
  if (!body.stream && raw.includes("只读的上下文摘要器")) {
    return json({ id: "summary", model: body.model, usage, choices: [{ index: 0, finish_reason: "stop",
      message: { role: "assistant", content: "SMOKE_SUMMARY 已读取首个文件" } }] });
  }
  if (raw.includes("SMOKE_CHECK_RULE") && body.stream) {
    assert.ok(!raw.includes("SMOKE_EDIT_RULE") && !raw.includes("SMOKE_INTERVIEW_RULE"));
    assert.ok(names.includes("fs_readFile"));
    assert.ok(!names.some(name => ["fs_writeFile", "fs_editFile", "fs_writeAsset", "pty_execCommand"].includes(name)));
    const result = body.messages.find(m => m.role === "tool");
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const reply = (delta, finish_reason) => writeEvent({ id: "check", model: body.model,
      choices: [{ index: 0, delta, finish_reason }] });
    if (!result) {
      reply({ tool_calls: [{ index: 0, id: "read_check", type: "function",
        function: { name: "fs_readFile", arguments: JSON.stringify({ filePath: "memory.ts" }) } }] }, null);
      reply({}, "tool_calls");
    } else {
      assert.match(result.content, /auto = true/);
      reply({ content: "队列复核完成，开关已启用。" }, "stop");
    }
    return res.end("data: [DONE]\n\n");
  }
  if (raw.includes(interviewGoal) && !raw.includes("SMOKE_CHECK_RULE")) {
    // Reproduce the real project-task sequence through the daemon, its SQLite queue,
    // the SDK and the real approval-gated filesystem tools. Only the model is mocked.
    const question = raw.includes("SMOKE_INTERVIEW_RULE");
    const results = body.messages.filter((m) => m.role === "tool");
    const step = results.length;
    const interrupt = raw.includes("SMOKE_EDIT_RULE") && step > 0 && !interruptedSteps.has(step);
    if (interrupt) interruptedSteps.add(step);
    turnRequests.push({ question, names, messages: body.messages, stream: body.stream, interrupt });
    if (!body.stream) return reject("访谈和确认后的执行不应重新规划问题清单");
    if (interrupt && step === 1) {
      return res.writeHead(503, { "Content-Type": "application/json", "Retry-After": "1" })
        .end(JSON.stringify({ error: { message: "temporarily unavailable" } }));
    }
    // Reset the connection on the request carrying an already completed write.
    if (interrupt && step === 3) return res.destroy();
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const reply = (delta, finish_reason) => writeEvent({
      id: "turn", model: body.model, choices: [{ index: 0, delta, finish_reason }]
    });
    if (question) reply({ content: interviewAnswer }, "stop");
    else if (results.length < 4) {
      const write = results.length === 2;
      const args = {
        filePath: "memory.ts",
        ...(results.length === 0 ? { root: "invalid-subdirectory" } : {}),
        ...(write ? { newContent: "export const auto = true;", reason: recommendation } : {})
      };
      if (interrupt && write) reply({ content: "DISCARD_PARTIAL_RESPONSE" }, null);
      reply({ tool_calls: [{ index: 0, id: interrupt ? "discarded_write" : "turn_" + results.length, type: "function",
        function: { name: write ? "fs_writeFile" : "fs_readFile", arguments: JSON.stringify(args) } }] }, null);
      // JSON is valid, but there is no finish signal. No approval or write should happen yet.
      if (interrupt && write) { await sleep(60); return res.destroy(); }
      reply({}, "tool_calls");
    } else {
      if (interrupt) {
        reply({ content: "已修改并回读" }, null);
        return res.end(); // Clean EOF without a finish_reason.
      }
      reply({ content: "已修改并回读 memory.ts，确认自动总结开关为 true。" }, "stop");
    }
    return res.end("data: [DONE]\n\n");
  }
  if (!body.stream) {
    res.writeHead(200, { "Content-Type": "application/json" });
    const content = raw.includes("ready set to true") ? JSON.stringify({ ready: true })
      : raw.includes("SMOKE_CHECK_RULE") ? JSON.stringify({ ...plan, nodes: [{ ...plan.nodes[0], instruction: queuedCheck }] })
      : JSON.stringify(plan);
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
  if (raw.includes("SMOKE_COMPACTION")) {
    const read = body.messages.filter((m) => m.role === "tool").length;
    if (raw.includes("SMOKE_SUMMARY")) {
      chunk({ content: "三份文件均已核对。" }, "stop");
    } else if (read < 3) {
      chunk({ tool_calls: [{ index: 0, id: "compact_" + read, type: "function",
        function: { name: "fs_readFile", arguments: JSON.stringify({ filePath: "sample-" + read + ".txt" }) } }] });
      chunk({}, "tool_calls");
      if (read === 2) usage.prompt_tokens = 104_000;
    } else {
      chunk({ content: "未收到摘要" }, "stop");
    }
    writeEvent({ id: "chunk", model: body.model, choices: [], usage });
    return res.end("data: [DONE]\n\n");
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
  child = spawn(sidecar ?? process.execPath, sidecar ? [] : ["--import", "tsx", "src/index.ts"], {
    cwd: daemonDir,
    env: { ...process.env, MYAGENT_TRANSPORT: sidecar ? "stdio" : "ws", MYAGENT_HOME: home, DAEMON_DB_PATH: path.join(home, "agent.db"),
      DAEMON_PORT: String(daemonPort), DAEMON_HOST: "127.0.0.1", EXPERTS_DIR: path.join(daemonDir, "experts"),
      TASK_QUEUE_AUTO: "1", MAX_CONCURRENT_TASKS: "1", BOT_WEBHOOK_PORT: "0",
      OFFICIAL_MODELS_CONFIG: path.join(home, "absent.json"),
      OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "", DEEPSEEK_API_KEY: "", OLLAMA_BASE_URL: "" },
    stdio: [sidecar ? "pipe" : "ignore", "pipe", "pipe"]
  });
  child.stderr.on("data", (data) => { daemonLog += data; });
  if (sidecar) {
    createInterface({ input: child.stdout }).on("line", onMessage);
    await rpc("task.list");
    return;
  }
  child.stdout.on("data", (data) => { daemonLog += data; });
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
  socket.on("message", onMessage);
}

function onMessage(data) {
  const result = JSON.parse(data.toString());
  const request = pending.get(result.id);
  if (!request) return;
  pending.delete(result.id);
  clearTimeout(request.timer);
  if (result.error) request.reject(new Error(result.error.message));
  else request.resolve(result.result);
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
      reject(new Error(method + " 未响应\n" + daemonLog));
    }, 10_000);
    pending.set(requestId, { resolve, reject, timer });
    const frame = JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params });
    if (sidecar) child.stdin.write(frame + "\n");
    else socket.send(frame);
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

async function exerciseVectorRecall(modelId) {
  // This fixture must opt in just like a fresh desktop profile. First
  // verify that an old, cross-language fact is absent with semantics off.
  const semantic = enabled => rpc("settings.update", { patch: { personalization: {
    memoryEnabled: true, memoryAutoGenerate: false, memorySemanticSearch: enabled
  } } });
  await semantic(false);
  // No overlapping terms, and too old for either recent fallback bucket.
  const add = content => rpc("memory.add", { scope: "project", projectPath: home, content });
  const target = await add("数据库备份");
  const ids = [];
  for (let i = 0; i < 36; i++) ids.push((await add("水果采购单编号 " + i)).id);
  const run = async () => {
    vectorTrace = [];
    await completed((await start("Database backup", modelChoice(modelId))).taskId);
    const trace = vectorTrace;
    vectorTrace = undefined;
    return trace;
  };
  const disabled = await run();
  assert.ok(disabled.some(call => call.stream) && disabled.every(call => !call.recalled), "未开启语义检索时召回了跨语言记忆");
  await semantic(true);
  const first = await run();
  assert.ok(first.some(call => call.stream && call.recalled), "执行请求缺少跨语言向量召回的项目记忆");
  await rpc("memory.delete", { id: target.id });
  const second = await run();
  assert.ok(second.some(call => call.stream) && second.every(call => !call.recalled), "已删除的记忆仍被召回");
  for (const id of ids) await rpc("memory.delete", { id });
  await semantic(false);
  console.log("向量检索通过，跨语言旧记忆进入执行请求，删除后不再召回");
}

async function exerciseInterview(modelId, withQueue) {
  const workspace = path.join(home, withQueue ? "queued-project" : "project");
  const file = path.join(workspace, "memory.ts");
  const skillDir = path.join(workspace, ".agents", "skills", "smoke-interview");
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, "SKILL.md"),
    "---\nname: smoke-interview\ndescription: Interview test\n---\nInterview the user. Wait for the user's answers. SMOKE_INTERVIEW_RULE");
  const extraSkill = path.join(workspace, ".agents", "skills", "smoke-edit");
  fs.mkdirSync(extraSkill, { recursive: true });
  fs.writeFileSync(path.join(extraSkill, "SKILL.md"), "---\nname: smoke-edit\ndescription: Edit test\n---\nSMOKE_EDIT_RULE");
  const checkSkill = path.join(workspace, ".agents", "skills", "smoke-check");
  fs.mkdirSync(checkSkill, { recursive: true });
  fs.writeFileSync(path.join(checkSkill, "SKILL.md"), "---\nname: smoke-check\ndescription: Read test\n---\nSMOKE_CHECK_RULE");
  fs.writeFileSync(file, "export const auto = false;");
  const startIndex = turnRequests.length;
  const { taskId } = await rpc("task.start", {
    prompt: interviewGoal, workspace, skillIds: ["smoke-interview"], modelChoice: modelChoice(modelId),
    requirePlanApproval: withQueue
  });
  const approval = (type) => until(async () =>
    (await rpc("approval.list")).find((item) => item.taskId === taskId && item.actionType === type),
    "未收到审批：" + type);
  const allow = async (item) => {
    const { resolved } = await rpc("approval.resolve", { approvalId: item.approvalId, approved: true });
    assert.equal(resolved, true);
  };
  const confirmation = withQueue ? "根据你的推荐来修改" : "全部按推荐";
  if (withQueue) {
    const initialReview = await approval("plan.review");
    const queued = await rpc("task.followUp", { taskId, prompt: queuedCheck, skillIds: ["smoke-check"] });
    assert.equal(queued.queued, true);
    const queue = await rpc("task.followUp.list", { taskId });
    assert.equal(queue.items[0].prompt, queuedCheck);
    assert.ok(!JSON.stringify(queue).includes("SMOKE_CHECK_RULE"));
    await allow(initialReview);
  }
  // A queued instruction cannot answer a question that has not been asked yet.
  const waiting = await until(async () => (await rpc("task.events", { taskId })).events
    .map(item => item.event).find(event => event.type === "task.finished"), "访谈未等待回答");
  assert.equal(waiting.status, "waiting_input", waiting.error);
  assert.equal(waiting.input.round, 1);
  assert.equal(waiting.input.sections[0].questions[0].question, interviewAnswer);
  if (withQueue) assert.equal((await rpc("task.followUp.list", { taskId })).items[0].prompt, queuedCheck);
  await rpc("task.followUp", { taskId, prompt: confirmation, skillIds: withQueue ? ["smoke-edit"] : [] });
  if (withQueue) {
    const review = await approval("plan.review");
    assert.match(review.payload.plan.nodes[0].title, /修改并验证/);
    await allow(review);
  }

  const write = await approval("fs.writeFile");
  assert.equal(write.payload.filePath, "memory.ts");
  assert.equal(fs.readFileSync(file, "utf8"), "export const auto = false;");
  await allow(write);
  if (withQueue) await allow(await approval("plan.review"));
  const finalTask = await completed(taskId);
  assert.equal(finalTask.round, withQueue ? 3 : 2);
  assert.equal(fs.readFileSync(file, "utf8"), "export const auto = true;");
  const [interview, ...attempts] = turnRequests.slice(startIndex);
  const execution = attempts.filter((step) => !step.interrupt);
  for (const [index, step] of attempts.entries()) {
    if (step.interrupt) assert.deepEqual(attempts[index + 1]?.messages, step.messages, "重连必须保留完整的工具回传和用户输入");
  }
  assert.equal(interview.question, true);
  assert.ok(!interview.names.includes("fs_writeFile") && !interview.names.includes("pty_execCommand"));
  assert.equal(execution.length, 5);
  for (const step of execution) {
    assert.ok(!step.question && step.names.includes("fs_writeFile") && step.names.includes("fs_editFile"));
    const users = step.messages.filter((m) => m.role === "user");
    const assistants = step.messages.filter((m) => m.role === "assistant");
    assert.ok(!JSON.stringify(assistants).includes("DISCARD_PARTIAL_RESPONSE"), "中断的答复不能进入工具回传");
    assert.equal(users.length, 2, "多轮对话应保持真实 user/assistant 角色分离，且每次工具返回后不能伪造用户消息");
    assert.equal(JSON.stringify(users).includes("SMOKE_EDIT_RULE"), withQueue);
    assert.ok(JSON.stringify(assistants).includes(recommendation), "上一轮助手的推荐内容应作为 assistant 角色保留");
    assert.ok(JSON.stringify(users.at(-1)).includes(confirmation), "本轮用户确认指令应位于最新 user 消息");
  }
  const results = execution.at(-1).messages.filter((m) => m.role === "tool");
  assert.deepEqual(results.map((m) => m.tool_call_id), ["turn_0", "turn_1", "turn_2", "turn_3"]);
  assert.match(results[0].content, /未知的根目录/);
  assert.match(results[1].content, /auto = false/);
  assert.match(results[2].content, /applied/);
  assert.match(results[3].content, /auto = true/);
  const events = (await rpc("task.events", { taskId })).events.map((r) => r.event);
  const retries = events.filter((e) => e.chunkKind === "status" && e.outputChunk?.includes("自动重试"));
  assert.equal(retries.length, withQueue ? 4 : 0, JSON.stringify(retries));
  if (withQueue) {
    assert.equal(events.filter(e => e.toolCallId === "read_check" && e.toolStatus === "completed").length, 1);
    assert.ok(retries.every((e) => e.modelRetry?.attempt === 1 && e.modelRetry?.delayMs > 0));
    assert.ok(events.some((e) => e.textCorrection?.text === "" && e.textCorrection?.removeChars > 0));
    assert.match(retries[0].outputChunk, /HTTP 503.*1\.0 秒/);
    assert.ok(retries.every((e) => e.status === "running" && !e.outputChunk.includes(ownKey)));
    assert.equal(events.filter((e) => e.toolCallId === "turn_2" && e.toolStatus === "completed").length, 1);
    assert.ok(!events.some((e) => e.toolCallId === "discarded_write"));
    const text = events.filter((e) => e.chunkKind === "text").map((e) => e.outputChunk).join("");
    assert.equal(text.split("已修改并回读").length, 2, "重连不能重复输出已显示的文字");
  }
  assert.deepEqual(events.filter((e) => e.type === "task.finished").map((e) => e.status), ["waiting_input", "completed"]);
  assert.ok(!events.some((e) => e.outputChunk?.includes("本段达到模型限制")));
  assert.deepEqual(events.filter((e) => e.type === "task.follow_up").map((e) => e.prompt), withQueue ? [confirmation, queuedCheck] : [confirmation]);
  assert.equal(events.filter((e) => e.toolStatus === "failed").length, 1);
}

async function exerciseNetworkFailure(modelId, fault) {
  const { taskId } = await start("说明测试结果 SMOKE_FAILURE_" + fault, modelChoice(modelId));
  const events = async () => (await rpc("task.events", { taskId })).events.map((r) => r.event);
  if (fault === "cancel") {
    await until(async () => (await events()).some((e) => e.outputChunk?.includes("30.0 秒后重连")), "没有按上游限流时间等待");
    await rpc("task.cancel", { taskId });
  }
  const final = await until(async () => (await events()).find((e) => e.type === "task.finished"),
    "故障后任务未收敛", fault === "unavailable" ? 15_000 : 3_000);
  assert.equal(final.status, fault === "cancel" ? "cancelled" : "failed");
  const log = await events();
  const expectedRetries = { cancel: 1, auth: 0, unavailable: 4 }[fault];
  assert.equal(log.filter((e) => e.outputChunk?.includes("自动重试")).length, expectedRetries);
  assert.equal(failureRequests[fault], fault === "unavailable" ? 5 : 1);
  if (fault === "unavailable") {
    assert.ok(log.some((e) => e.title === "模型连接失败" && e.outputChunk?.includes("已重试 4 次")));
    assert.ok(!log.some((e) => e.title === "编排器异常"));
  }
}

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
    const task = await rpc("task.start", {
      prompt: `验证 ${model} 的平台供给`,
      workspace: home,
      modelChoice: selection,
      attachmentIds: protocol === "gemini" ? [attachment.id] : undefined,
      requirePlanApproval: true
    });
    const planApproval = await until(async () =>
      (await rpc("approval.list")).find((item) => item.taskId === task.taskId && item.actionType === "plan.review"),
      `未收到 ${model} 的计划审批`
    );
    await rpc("approval.resolve", { approvalId: planApproval.approvalId, approved: true });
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

  for (let i = 0; i < 3; i++) fs.writeFileSync(path.join(home, "sample-" + i + ".txt"), "test-" + i);
  const compactTask = await start("请核对三份文件 SMOKE_COMPACTION", modelChoice(own.id));
  await completed(compactTask.taskId);
  const compactLog = (await rpc("task.events", { taskId: compactTask.taskId })).events.map((item) => item.event);
  const changes = compactLog.filter((event) => event.contextCompacting !== undefined);
  assert.deepEqual(changes.map((event) => event.contextCompacting), [true, false]);
  assert.ok(changes.every((event) => !event.outputChunk && !event.phase && event.status === "running"));
  assert.equal(compactLog.filter((event) => event.toolStatus === "completed").length, 3);
  assert.equal(compactLog.filter((event) => event.chunkKind === "text").map((event) => event.outputChunk).join(""), "三份文件均已核对。");
  assert.ok(!compactLog.some((event) => /上下文已压缩|本段达到模型限制|正在压缩|SMOKE_SUMMARY/.test(event.outputChunk ?? "")));
  console.log("压缩显示通过：一次开始和结束，三次工具调用，摘要与计数不进入回答");

  const editTask = await start("旧指令 SMOKE_EDIT", modelChoice(own.id));
  await completed(editTask.taskId);
  await rpc("task.editTurn", {
    taskId: editTask.taskId, round: 1, expectedRound: 1,
    lastSeq: (await rpc("task.events", { taskId: editTask.taskId, tail: 1 })).events.at(-1).seq, prompt: "覆盖后的新指令 SMOKE_EDIT", attachmentIds: []
  });
  const edited = await until(async () => {
    const task = (await rpc("task.list")).find((entry) => entry.id === editTask.taskId);
    if (task?.status === "failed") throw new Error("编辑后任务失败\n" + daemonLog);
    if (task?.status !== "completed") return null;
    const events = (await rpc("task.events", { taskId: editTask.taskId })).events.map((item) => item.event);
    return events.filter((event) => event.type === "task.finished").length === 1 ? { task, events } : null;
  }, "编辑后重新执行超时");
  assert.equal(edited.task.round, 1);
  assert.equal(edited.task.prompt, "覆盖后的新指令 SMOKE_EDIT");
  assert.ok(!edited.events.some((event) => event.prompt === "旧指令 SMOKE_EDIT"));
  assert.equal(edited.events.filter((event) => event.type === "task.follow_up").length, 0);
  assert.equal(edited.events.filter((event) => event.type === "dag.plan_created").length, 1);
  assert.equal(edited.events.filter((event) => event.type === "task.finished").length, 1);
  console.log("消息覆盖通过：编辑首轮后旧事件清空，同一轮按新内容重跑");
  await exerciseVectorRecall(own.id);

  await rpc("settings.update", { patch: { approval: { policy: "always" }, followUp: { mode: "queue" } } });
  await exerciseInterview(own.id, false);
  await exerciseInterview(own.id, true);
  console.log("网络恢复通过：503 退避、工具调用流中断、写入后断连、文本流提前结束，审批写入仅一次");
  for (const fault of ["cancel", "auth", "unavailable"]) await exerciseNetworkFailure(own.id, fault);
  console.log("故障收敛通过：429 等待时可取消，401 立即停止，持续断连重试 4 次后结束");
  console.log("交互任务通过，访谈等待回答、审批、真实读写和排队复核均正常");
  console.log("任务模型冒烟通过：14 款目录、三种协议的规划和工具回传、视觉校验、重启恢复、续跑继承与 Auto 路由");
} finally {
  await stopDaemon();
  upstream.closeAllConnections();
  await new Promise((resolve) => upstream.close(resolve));
  fs.rmSync(home, { recursive: true, force: true });
}
