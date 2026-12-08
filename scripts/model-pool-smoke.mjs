/* 模型池全链路 RPC 冒烟测试：逻辑模型 CRUD / 通道校验 / strict 语义 / chat 流事件 */
import { createRequire } from "node:module";
const require = createRequire(new URL("../packages/agent-daemon/package.json", import.meta.url));
const WebSocket = require("ws");

const WS_URL = process.env.SMOKE_WS_URL || "ws://127.0.0.1:19529";
let reqId = 1;
const pending = new Map();
const events = [];
const ws = new WebSocket(WS_URL);

ws.on("message", (raw) => {
  const data = JSON.parse(raw.toString());
  if (data.id && pending.has(data.id)) {
    const { resolve, reject } = pending.get(data.id);
    pending.delete(data.id);
    data.error ? reject(new Error(data.error.message)) : resolve(data.result);
  } else if (data.method === "daemon.event") {
    events.push(data.params);
  }
});

const call = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = reqId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error(`timeout: ${method}`));
      }
    }, 15000);
  });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
const ok = (name, cond) => {
  console.log(`${cond ? "✅" : "❌"} ${name}`);
  if (cond) passed++;
  else process.exitCode = 1;
};

ws.on("open", async () => {
  try {
    // 1. 快照与内置模型
    const snap = await call("models.snapshot");
    ok("models.snapshot 返回内置逻辑模型", snap.logicalModels.some((m) => m.id === "deepseek-coder" && m.builtIn));

    // 2. 新建自定义逻辑模型
    const snap2 = await call("models.createLogicalModel", {
      id: "kimi-k2-test",
      displayName: "Kimi K2 冒烟测试",
      capabilities: ["coding", "fast"],
      contextWindow: 128000,
      fallbackIds: ["local-ollama"]
    });
    ok("createLogicalModel 成功且出现在快照", snap2.logicalModels.some((m) => m.id === "kimi-k2-test" && !m.builtIn));

    // 3. 重复 ID 拒绝
    let dupRejected = false;
    try {
      await call("models.createLogicalModel", { id: "kimi-k2-test", displayName: "dup", capabilities: ["fast"] });
    } catch { dupRejected = true; }
    ok("重复逻辑模型 ID 被拒绝", dupRejected);

    // 4. 内置模型删除保护
    let builtinProtected = false;
    try { await call("models.deleteLogicalModel", { logicalModelId: "deepseek-coder" }); } catch { builtinProtected = true; }
    ok("内置逻辑模型不可删除", builtinProtected);

    // 5. 通道参数校验：bedrock 缺凭据应被拒绝
    let bedrockRejected = false;
    try {
      await call("models.addEndpoint", {
        logicalModelId: "kimi-k2-test", providerType: "bedrock", actualModelName: "anthropic.claude-3-5-haiku-20241022-v1:0"
      });
    } catch { bedrockRejected = true; }
    ok("Bedrock 缺 region/凭据被 zod 拒绝", bedrockRejected);

    // 6. azure 缺 resourceName/baseUrl 应被拒绝
    let azureRejected = false;
    try {
      await call("models.addEndpoint", {
        logicalModelId: "kimi-k2-test", providerType: "azure", actualModelName: "gpt-4o", apiKey: "test-key"
      });
    } catch { azureRejected = true; }
    ok("Azure 缺 resourceName/baseUrl 被拒绝", azureRejected);

    // 7. openai-compatible 通道正常添加（假 Key，仅测路由）
    const snap3 = await call("models.addEndpoint", {
      logicalModelId: "kimi-k2-test",
      providerType: "openai-compatible",
      baseUrl: "https://api.moonshot.cn/v1",
      actualModelName: "kimi-k2-0905-preview",
      apiKey: "sk-smoke-fake-key",
      weight: 10
    });
    const ep = snap3.endpoints.find((e) => e.logicalModelId === "kimi-k2-test");
    ok("通道添加成功且 Key 打码", Boolean(ep) && ep.maskedKey.includes("••••"));

    // 8. 挂有通道的逻辑模型不可删除
    let withEpProtected = false;
    try { await call("models.deleteLogicalModel", { logicalModelId: "kimi-k2-test" }); } catch { withEpProtected = true; }
    ok("挂有通道的逻辑模型不可删除", withEpProtected);

    // 9. strict 锁定：不存在的模型直接报错、不降级
    events.length = 0;
    const { chatId: c1 } = await call("chat.send", {
      messages: [{ role: "user", content: "hi" }],
      preferredModelId: "no-such-model",
      strict: true
    });
    await sleep(600);
    const err1 = events.find((e) => e.type === "chat.error" && e.chatId === c1);
    ok("strict 锁定未知模型 → chat.error 且不降级", Boolean(err1) && err1.message.includes("锁定"));

    // 10. strict 锁定存在的模型：只命中该模型通道（假 Key → 厂商 401 → chat.error，无降级 done）
    events.length = 0;
    const { chatId: c2 } = await call("chat.send", {
      messages: [{ role: "user", content: "hi" }],
      preferredModelId: "kimi-k2-test",
      strict: true
    });
    await sleep(25000);
    const done2 = events.find((e) => e.type === "chat.done" && e.chatId === c2);
    const err2 = events.find((e) => e.type === "chat.error" && e.chatId === c2);
    ok("strict 假 Key 通道失败 → 报错而非静默降级", Boolean(err2) && !done2);

    // 11. 非 strict：降级链展开（kimi 假 Key 失败后应尝试 local-ollama；无 ollama 则最终 error，但事件里应有尝试痕迹）
    events.length = 0;
    const { chatId: c3 } = await call("chat.send", {
      messages: [{ role: "user", content: "hi" }],
      preferredModelId: "kimi-k2-test",
      strict: false
    });
    await sleep(25000);
    const finished3 = events.find((e) => (e.type === "chat.done" || e.type === "chat.error") && e.chatId === c3);
    ok("非 strict 请求正常收敛（done 或 error）", Boolean(finished3));
    if (finished3?.type === "chat.done") {
      ok("非 strict 发生降级时 fellBack 标记正确", finished3.fellBack === true && finished3.logicalModelId !== "kimi-k2-test");
    }

    // 12. fetchRemoteModels：无 Key 拉取 moonshot 应返回 HTTP 401 友好信息
    const fm = await call("models.fetchRemoteModels", {
      providerType: "openai-compatible", baseUrl: "https://api.moonshot.cn/v1", apiKey: "sk-fake"
    });
    ok("fetchRemoteModels 容错返回", typeof fm.ok === "boolean" && typeof fm.message === "string");

    // 13. 删除通道后可删除逻辑模型
    await call("models.deleteEndpoint", { endpointId: ep.endpointId });
    const snap4 = await call("models.deleteLogicalModel", { logicalModelId: "kimi-k2-test" });
    ok("通道清空后逻辑模型可删除", !snap4.logicalModels.some((m) => m.id === "kimi-k2-test"));

    console.log(`\n通过 ${passed} 项断言`);
  } catch (err) {
    console.error("冒烟测试异常:", err);
    process.exitCode = 1;
  } finally {
    ws.close();
    process.exit(process.exitCode ?? 0);
  }
});

ws.on("error", (e) => {
  console.error("WS 连接失败:", e.message);
  process.exit(1);
});