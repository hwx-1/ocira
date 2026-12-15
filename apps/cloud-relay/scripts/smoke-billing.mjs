/**
 * 商业化计费全链路冒烟测试（零外部依赖，本地即可跑）：
 *   1. mock 一个 OpenAI 兼容上游（非流式 + SSE 流式，均返回 usage）
 *   2. 启动 cloud-relay（PGlite + 管理端密钥 + 云网关模型供给指向 mock 上游）
 *   3. 注册登录 → 套餐目录 / 账单总览（免费档首发算力点）
 *   4. 管理端生成兑换码 → 兑换开通套餐 / 充值 / 重复兑换拦截 / 兑完拦截
 *   5. 云网关：accessToken 账号直连（无需任何设备接入）、非流式 / 流式计量扣减对账、
 *      免费模型不扣点、余额不足 402 拦截、未知模型 404
 *   6. 用 Daemon 同款 @ai-sdk/openai 适配器走云网关流式对话（official-cloud 通道等价验证）
 *   7. 订单预留位：下单 → 管理端人工确认收款 → 套餐权益发放
 * 用法：node scripts/smoke-billing.mjs（需先构建 protocol-sdk；relay 走 tsx 源码）
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoDir = path.resolve(appDir, "../..");
const RELAY_PORT = 21000 + Math.floor(Math.random() * 20000);
const UPSTREAM_PORT = 21000 + Math.floor(Math.random() * 20000);
const API = `http://127.0.0.1:${RELAY_PORT}`;
const UPSTREAM = `http://127.0.0.1:${UPSTREAM_PORT}/v1`;
const ADMIN_KEY = "smoke-admin-key";
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-billing-smoke-"));

const children = [];
let relayLog = "";

function cleanup() {
  for (const child of children) {
    try { child.kill("SIGTERM"); } catch { /* noop */ }
  }
  try { upstreamServer.close(); } catch { /* noop */ }
  try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* noop */ }
}
process.on("exit", cleanup);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs, label) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await fn().catch(() => null);
    if (value) return value;
    await sleep(300);
  }
  throw new Error(`等待超时: ${label}`);
}

let passed = 0;
function assert(cond, label, extra = "") {
  if (!cond) throw new Error(`断言失败: ${label} ${extra}`);
  passed++;
  console.log(`  ✅ ${label}`);
}

async function api(pathname, { method = "GET", body, token, adminKey } = {}) {
  const res = await fetch(`${API}${pathname}`, {
    method: body ? "POST" : method,
    headers: {
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(adminKey ? { "x-admin-key": adminKey } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { status: res.status, data, retryAfter: res.headers.get("Retry-After") };
}

// ---------- mock 官方模型上游 ----------
const USAGE = { prompt_tokens: 1200, completion_tokens: 800, total_tokens: 2000 };
const attempts = [];
let releaseSlot;
const slot = new Promise((resolve) => { releaseSlot = resolve; });
const upstreamServer = createServer(async (req, res) => {
  if (req.method !== "POST") return res.writeHead(404).end();
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const send = (output) => res.write(`data: ${JSON.stringify(output)}\n\n`);
  if (req.url === "/v1/responses") {
    if (req.headers.authorization !== "Bearer mock-primary-key" || body.model !== "mock-responses") {
      return res.writeHead(400).end();
    }
    if (body.input === "无模型权限") return res.writeHead(403).end();
    const reply = {
      output: [{ type: "message", content: [{ type: "output_text", text: "Responses 结果" }] }],
      usage: { input_tokens: USAGE.prompt_tokens, output_tokens: USAGE.completion_tokens }
    };
    if (!body.stream) return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(reply));
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    send({ type: "response.output_text.delta", delta: "Responses 结果" });
    send({ type: "response.completed", response: reply });
    return res.end();
  }
  if (req.url.startsWith("/v1/models/mock-gemini:")) {
    if (req.headers["x-goog-api-key"] !== "mock-primary-key" || req.headers.authorization || !body.contents) {
      return res.writeHead(400).end();
    }
    if (body.contents[0]?.parts?.[0]?.text === "共享限流") {
      return res.writeHead(429, { "Retry-After": "90" }).end('{"error":{"message":"private detail"}}');
    }
    const candidate = { content: { parts: [{ text: "Gemini 结果" }] } };
    const usageMetadata = { promptTokenCount: 1200, candidatesTokenCount: 600, thoughtsTokenCount: 200 };
    if (req.url.endsWith(":generateContent")) {
      return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
        candidates: [{ ...candidate, finishReason: "STOP" }], usageMetadata
      }));
    }
    if (!req.url.endsWith(":streamGenerateContent?alt=sse")) return res.writeHead(400).end();
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    send({ candidates: [candidate] });
    send({ candidates: [{ finishReason: "STOP" }] });
    send({ usageMetadata });
    return res.end();
  }
  if (!req.url.endsWith("/chat/completions")) return res.writeHead(404).end();
  const prompt = body.messages?.[0]?.content;
  const primary = req.headers.authorization === "Bearer mock-primary-key";
  if (prompt === "占用并发槽") {
    attempts.push({ prompt });
    await slot;
  }
  if (prompt === "暂时故障") return res.writeHead(503).end();
  if (prompt === "备用限流") return res.writeHead(429).end();
  if (prompt === "测试首包前切换" || prompt === "测试首包后中断") {
    attempts.push({ prompt, primary, model: body.model });
    if (primary && body.stream) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const delta = prompt === "测试首包后中断" ? { content: "已输出" } : { role: "assistant" };
      res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: null }] })}\n\n`);
      return;
    }
  }
  if (body.stream) {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const chunkBase = { id: "chatcmpl-mock", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: body.model };
    res.write(`data: ${JSON.stringify({ ...chunkBase, choices: [{ index: 0, delta: { role: "assistant", content: "你好，" }, finish_reason: null }] })}\n\n`);
    await sleep(20);
    res.write(`data: ${JSON.stringify({ ...chunkBase, choices: [{ index: 0, delta: { content: "世界" }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ ...chunkBase, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ ...chunkBase, choices: [], usage: USAGE })}\n\n`);
    res.write("data: [DONE]\n\n");
    res.end();
  } else {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      id: "chatcmpl-mock",
      object: "chat.completion",
      model: body.model,
      choices: [{ message: { role: "assistant", content: "你好，世界" }, finish_reason: "stop" }],
      usage: USAGE
    }));
  }
});
await new Promise((r) => upstreamServer.listen(UPSTREAM_PORT, "127.0.0.1", r));

// ---------- 云网关模型供给配置 ----------
const modelsConfig = path.join(tmpHome, "official-models.json");
fs.writeFileSync(modelsConfig, JSON.stringify({
  models: [
    {
      id: "test-paid", displayName: "计量测试模型", capabilities: ["tool_use", "structured_output", "vision"],
      priceTier: "low", inputPer1k: 2, outputPer1k: 8,
      channels: [
        { id: "primary", baseUrl: UPSTREAM, apiKey: "mock-primary-key", upstreamModel: "mock-upstream" },
        { id: "backup", baseUrl: UPSTREAM, apiKey: "mock-backup-key", upstreamModel: "mock-upstream" }
      ]
    },
    { id: "test-free", displayName: "免费测试模型", inputPer1k: 0, outputPer1k: 0,
      channels: [{ baseUrl: UPSTREAM, apiKey: "mock-platform-key", upstreamModel: "mock-upstream", maxConcurrent: 1 }] },
    ...["responses", "gemini"].map((protocol) => ({
      id: `test-${protocol}`, displayName: protocol, protocol,
      baseUrl: UPSTREAM, apiKey: "mock-primary-key", upstreamModel: `mock-${protocol}`,
      inputPer1k: 2, outputPer1k: 8
    }))
  ]
}));

async function registerUser(tag) {
  const email = `billing-${tag}-${Date.now()}@example.com`;
  const password = "billing-pass-123";
  const reg = await api("/v1/auth/register", { body: { email, password, displayName: `计费冒烟${tag}` } });
  if (reg.status !== 200) throw new Error(`注册失败: ${JSON.stringify(reg.data)}`);
  const code = await waitFor(async () => {
    const match = relayLog.match(new RegExp(`${email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: (\\d{6})`));
    return match?.[1];
  }, 10_000, "控制台验证码");
  const verified = await api("/v1/auth/verify-email", { body: { email, code } });
  if (!verified.data.accessToken) throw new Error(`激活失败: ${JSON.stringify(verified.data)}`);
  return verified.data;
}

async function overview(token) {
  const res = await api("/v1/billing/overview", { token });
  if (res.status !== 200) throw new Error(`overview 失败: ${JSON.stringify(res.data)}`);
  return res.data;
}

async function main() {
  console.log("▶ 启动 cloud-relay（PGlite + 云网关 + 管理端）...");
  const relay = spawn("node", ["--import", "tsx", "src/index.ts"], {
    cwd: appDir,
    env: {
      ...process.env,
      CLOUD_RELAY_PORT: String(RELAY_PORT),
      CLOUD_RELAY_HOME: path.join(tmpHome, "relay"),
      WEB_APP_URL: "http://localhost:3000",
      DATABASE_URL: "",
      MYAGENT_ENFORCE_CREDITS: "1",
      ADMIN_API_KEY: ADMIN_KEY,
      OFFICIAL_MODELS_CONFIG: modelsConfig
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  children.push(relay);
  relay.stdout.on("data", (d) => { relayLog += d.toString(); });
  relay.stderr.on("data", (d) => process.stderr.write(`[relay:err] ${d}`));
  let relayExited = false;
  relay.once("exit", () => { relayExited = true; });
  await waitFor(async () => {
    if (relayExited) throw new Error("relay 进程提前退出");
    return (await fetch(`${API}/healthz`)).ok;
  }, 60_000, "cloud-relay 就绪");
  console.log("  ✅ cloud-relay 就绪");

  console.log("— 阶段 1：账号与免费档初始化");
  const session = await registerUser("a");
  const token = session.accessToken;
  const plans = await api("/v1/billing/plans");
  assert(plans.data.plans?.length === 3, "套餐目录返回 free/pro/team");
  const [ov0, concurrentOverview] = await Promise.all([overview(token), overview(token)]);
  assert(ov0.plan.id === "free" && ov0.balance === 100_000 && concurrentOverview.balance === 100_000,
    "并发开户只发放一次免费档算力点", JSON.stringify(ov0));
  assert(ov0.pricing.length === 4 && ov0.pricing.find((p) => p.modelId === "test-free")?.free === true, "模型费率公示（含免费档）");

  console.log("— 阶段 2：管理端与兑换码");
  const noAdmin = await api("/v1/admin/redeem-codes", { body: { kind: "credits", credits: 100 } });
  assert(noAdmin.status === 401, "无管理密钥拒绝");
  const badAdmin = await api("/v1/admin/redeem-codes", { body: { kind: "credits", credits: 100 }, adminKey: "wrong" });
  assert(badAdmin.status === 401, "错误管理密钥拒绝");
  const proCodes = await api("/v1/admin/redeem-codes", { body: { kind: "plan", planId: "pro", durationDays: 30 }, adminKey: ADMIN_KEY });
  assert(proCodes.status === 200 && proCodes.data.codes?.length === 1, "生成专业版套餐兑换码");
  const creditCodes = await api("/v1/admin/redeem-codes", { body: { kind: "credits", credits: 50_000, maxRedemptions: 2 }, adminKey: ADMIN_KEY });
  assert(creditCodes.status === 200, "生成多人可用的算力点兑换码");

  const redeemed = await api("/v1/billing/redeem", { body: { code: proCodes.data.codes[0] }, token });
  assert(redeemed.status === 200 && redeemed.data.kind === "plan" && redeemed.data.balance === 2_100_000, "兑换开通专业版并发放 200 万点", JSON.stringify(redeemed.data));
  const ov1 = await overview(token);
  assert(ov1.plan.id === "pro" && ov1.planExpiresAt > Date.now(), "套餐生效且有到期时间");
  const dup = await api("/v1/billing/redeem", { body: { code: proCodes.data.codes[0] }, token });
  assert(dup.data.error?.code === -33015, "同账号重复兑换拦截");
  const badCode = await api("/v1/billing/redeem", { body: { code: "MYA-0000-0000-0000" }, token });
  assert(badCode.data.error?.code === -33013, "无效兑换码拦截");

  console.log("— 阶段 3：云网关计量扣减（账号 accessToken 直连，无需设备）");
  const models = await api("/v1/ai/models", { token });
  assert(models.status === 200 && models.data.data?.length === 4, "accessToken 拉取模型目录");
  assert(models.data.data.find((model) => model.id === "test-paid")?.upstream_model_ids?.join(",") === "mock-upstream",
    "目录保留请求 ID 并去重展示完整上游型号");
  const noAuth = await api("/v1/ai/models");
  assert(noAuth.status === 401, "无凭证拒绝");

  const chat1 = await api("/v1/ai/chat/completions", { body: { model: "test-paid", messages: [{ role: "user", content: "hi" }] }, token });
  assert(chat1.status === 200 && chat1.data.usage?.total_tokens === 2000, "非流式对话透传（含 usage）");
  const ov2 = await overview(token);
  // 1200/1000*2 + 800/1000*8 = 8.8 → ceil 9
  assert(ov2.balance === 2_100_000 - 9, "按费率精确扣减 9 算力点", `balance=${ov2.balance}`);
  assert(ov2.usage30d.requests === 1 && ov2.usage30d.credits === 9, "30 天用量统计对账");

  const streamRes = await fetch(`${API}/v1/ai/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ model: "test-paid", stream: true, messages: [{ role: "user", content: "hi" }] })
  });
  const sseText = await streamRes.text();
  assert(/^ocira-prep;dur=\d+, ocira-first;dur=\d+, ocira-attempts;desc="1"$/.test(streamRes.headers.get("Server-Timing") ?? ""),
    "SSE 流响应只携带时长和尝试计数");
  assert(streamRes.status === 200 && sseText.includes("[DONE]") && sseText.includes("你好"), "流式对话 SSE 透传");
  const ov3 = await overview(token);
  assert(ov3.balance === 2_100_000 - 18, "流式请求按 usage  chunk 计量扣减", `balance=${ov3.balance}`);

  const freeChat = await api("/v1/ai/chat/completions", { body: { model: "test-free", messages: [{ role: "user", content: "hi" }] }, token });
  const ov4 = await overview(token);
  assert(freeChat.status === 200 && ov4.balance === ov3.balance, "免费模型不扣点");
  const unknown = await api("/v1/ai/chat/completions", { body: { model: "not-exist", messages: [] }, token });
  assert(unknown.status === 404 && unknown.data.error?.code === -33012, "未知模型 404");

  console.log("— 阶段 4：Daemon 同款 AI SDK 适配器（official-cloud 通道等价验证）");
  const daemonRequire = createRequire(path.join(repoDir, "packages/agent-daemon/package.json"));
  const { createOpenAI } = daemonRequire("@ai-sdk/openai");
  const { streamText } = daemonRequire("ai");
  const provider = createOpenAI({ apiKey: token, baseURL: `${API}/v1/ai`, compatibility: "compatible" });
  const result = streamText({ model: provider("test-paid"), messages: [{ role: "user", content: "用一句话打招呼" }] });
  let text = "";
  for await (const delta of result.textStream) text += delta;
  assert(text.includes("你好"), "AI SDK 经云网关流式对话成功", text);
  const ov5 = await overview(token);
  assert(ov5.balance === 2_100_000 - 27, "AI SDK 请求同样精确计量扣减", `balance=${ov5.balance}`);

  console.log("— 阶段 5：余额不足拦截与充值恢复");
  const adjust = await api(`/v1/admin/users/${session.user.id}/balance`, { body: { amount: 5 - ov5.balance, note: "冒烟调账" }, adminKey: ADMIN_KEY });
  assert(adjust.status === 200 && adjust.data.balance === 5, "管理端调账到 5 点");
  const overdraft = await api("/v1/ai/chat/completions", { body: { model: "test-paid", messages: [{ role: "user", content: "hi" }] }, token });
  assert(overdraft.status === 200, "余额为正时放行（事后扣减允许小幅透支）");
  const blocked = await api("/v1/ai/chat/completions", { body: { model: "test-paid", messages: [{ role: "user", content: "hi" }] }, token });
  assert(blocked.status === 402 && blocked.data.error?.code === -33011, "透支后下一次请求 402 拦截");
  const freeStill = await api("/v1/ai/chat/completions", { body: { model: "test-free", messages: [{ role: "user", content: "hi" }] }, token });
  assert(freeStill.status === 200, "余额不足不影响免费模型");

  const creditCode = creditCodes.data.codes[0];
  const topUp = await api("/v1/billing/redeem", { body: { code: creditCode }, token });
  assert(topUp.status === 200 && topUp.data.credits === 50_000, "算力点兑换码充值成功");
  const sessionB = await registerUser("b");
  const useB = await api("/v1/billing/redeem", { body: { code: creditCode }, token: sessionB.accessToken });
  assert(useB.status === 200, "第二个账号可用（maxRedemptions=2）");
  const sessionC = await registerUser("c");
  const useC = await api("/v1/billing/redeem", { body: { code: creditCode }, token: sessionC.accessToken });
  assert(useC.data.error?.code === -33014, "兑完后第三个账号拦截");

  console.log("— 阶段 6：订单预留位与人工确认收款");
  const order = await api("/v1/billing/orders", { body: { productId: "pro" }, token });
  assert(order.status === 200 && order.data.order?.status === "pending" && order.data.paymentEnabled === false, "下单成功（支付渠道预留）");
  const complete = await api(`/v1/admin/orders/${order.data.order.id}/complete`, { body: {}, adminKey: ADMIN_KEY });
  assert(complete.status === 200 && complete.data.planId === "pro", "人工确认收款发放套餐权益");
  const orders = await api("/v1/billing/orders", { token });
  assert(orders.data.orders?.[0]?.status === "paid", "订单状态流转为已支付");

  const ledger = await api("/v1/billing/ledger?limit=100", { token });
  const kinds = new Set(ledger.data.ledger.map((l) => l.kind));
  assert(["grant", "redeem", "usage", "adjust"].every((k) => kinds.has(k)), "账本四类流水齐全（发放/兑换/扣减/调账）");

  console.log("— 阶段 7：首包前的同模型通道切换");
  const chatStream = (content) => api("/v1/ai/chat/completions", {
    token, body: { model: "test-paid", stream: true, messages: [{ role: "user", content }] }
  });
  const beforeFallback = await overview(token);
  const fallback = await chatStream("测试首包前切换");
  const fallbackAttempts = attempts.filter((attempt) => attempt.prompt === "测试首包前切换");
  assert(fallback.retryAfter === null && fallback.data.raw.includes("你好") && fallback.data.raw.includes("[DONE]")
    && fallbackAttempts.length === 2 && fallbackAttempts[0].primary && !fallbackAttempts[1].primary
    && fallbackAttempts.every((attempt) => attempt.model === "mock-upstream"), "首个有效 SSE 事件前切换至同型号备用通道");
  const afterFallback = await overview(token);
  assert(afterFallback.balance === beforeFallback.balance - 9
    && afterFallback.usage30d.requests === beforeFallback.usage30d.requests + 1, "通道切换只记一笔用量和扣点");

  await sleep(5100); // 主通道冷却结束，再单独模拟已发送内容后的断流。
  const broken = await chatStream("测试首包后中断");
  assert(broken.data.raw.includes("已输出") && broken.data.raw.includes("myagent_gateway_error")
    && attempts.filter((attempt) => attempt.prompt === "测试首包后中断").length === 1,
  "首包已发送时返回流式错误，避免重放");

  console.log("— 阶段 8：Responses 与 Gemini 路由、流式计量和权限隔离");
  const protocolListPath = "/v1/ai/models?protocols=responses,gemini";
  const supported = await api(protocolListPath, { token });
  assert(supported.data.data.filter((model) => model.protocol !== "chat-completions").every((model) => model.available)
    && models.data.data.filter((model) => model.protocol !== "chat-completions").every((model) => !model.available),
  "目录按客户端协议标记可用性，旧客户端仍可使用 Chat 模型");
  const wrongProtocol = await api("/v1/ai/chat/completions", { token, body: { model: "test-responses", messages: [] } });
  assert(wrongProtocol.status === 404, "模型仅可通过目录声明的协议调用");
  const beforeProtocols = await overview(token);
  const responseParams = { model: "test-responses", input: "测试" };
  const plainResponse = await api("/v1/ai/responses", { token, body: responseParams });
  assert(plainResponse.status === 200 && plainResponse.data.output?.[0]?.content?.[0]?.text === "Responses 结果", "Responses 非流式转发");
  const streamingResponse = await api("/v1/ai/responses", { token, body: { ...responseParams, stream: true } });
  assert(streamingResponse.status === 200 && streamingResponse.data.raw?.includes("response.completed"), "Responses SSE 终止事件透传");
  const geminiPath = "/v1/ai/gemini/models/test-gemini";
  const geminiBody = { contents: [{ role: "user", parts: [{ text: "测试" }] }] };
  const plainGemini = await api(`${geminiPath}:generateContent`, { token, body: geminiBody });
  assert(plainGemini.status === 200 && plainGemini.data.candidates?.[0]?.content?.parts?.[0]?.text === "Gemini 结果", "Gemini 原生非流式转发");
  const streamingGemini = await api(`${geminiPath}:streamGenerateContent?alt=sse`, { token, body: geminiBody });
  assert(streamingGemini.status === 200 && streamingGemini.data.raw?.includes("thoughtsTokenCount"), "Gemini 保留结束之后的用量事件");
  const afterProtocols = await overview(token);
  assert(afterProtocols.balance === beforeProtocols.balance - 36, "两种协议各两次请求按上游精确扣点（含 Gemini 推理 tokens）");
  const restricted = await api("/v1/ai/responses", { token, body: { ...responseParams, input: "无模型权限" } });
  const isolated = await api(protocolListPath, { token });
  assert(restricted.status === 503 && restricted.retryAfter === null && isolated.data.data.find((model) => model.id === "test-responses")?.available === false
    && isolated.data.data.find((model) => model.id === "test-gemini")?.available === true, "单型号 403 不停用共享密钥的其他模型");

  console.log("— 阶段 9：通道冷却与重试提示");
  const freeRequest = (content) => api("/v1/ai/chat/completions", {
    token, body: { model: "test-free", stream: true, messages: [{ role: "user", content }] }
  });
  const held = freeRequest("占用并发槽");
  try {
    await waitFor(async () => attempts.some((item) => item.prompt === "占用并发槽"), 5000, "等待并发槽");
    const busy = await freeRequest("满载");
    assert(busy.status === 503 && busy.retryAfter === null, "仅并发满载时不猜测恢复时间");
  } finally {
    releaseSlot();
    await held;
  }
  const failed = await freeRequest("暂时故障");
  const cooling = await freeRequest("冷却中");
  assert(failed.status === 502 && Number(failed.retryAfter) > 0 && Number(failed.retryAfter) <= 5
    && cooling.status === 503 && Number(cooling.retryAfter) > 0 && Number(cooling.retryAfter) <= Number(failed.retryAfter),
  "首个失败和后续无可用通道均提示剩余冷却秒数");
  const limited = await api(`${geminiPath}:generateContent`, {
    token, body: { contents: [{ role: "user", parts: [{ text: "共享限流" }] }] }
  });
  assert(limited.status === 503 && Number(limited.retryAfter) > 60 && Number(limited.retryAfter) <= 90
    && !JSON.stringify(limited.data).includes("private detail"), "保留超过客户端自动等待上限的提示，不透传错误正文");
  const alternate = await chatStream("其他账号可用");
  assert(alternate.status === 200 && alternate.retryAfter === null, "共享密钥限流时仍可立即走另一账号");
  const allLimited = await chatStream("备用限流");
  assert(allLimited.status === 503 && Number(allLimited.retryAfter) > 5 && Number(allLimited.retryAfter) <= 15,
    "共享账号和备用账号均限流时，采用最早可恢复的账号冷却时间");

  console.log(`\n🎉 计费全链路冒烟通过：${passed} 项断言全绿\n`);
}

try {
  await main();
  process.exit(0);
} catch (err) {
  console.error("\n❌ 冒烟失败:", err.message);
  process.exit(1);
}
