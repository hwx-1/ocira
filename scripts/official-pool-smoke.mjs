/* 官方内置供给机制冒烟：出厂目录 / official-models.json 注入 / 官方通道保护 / official-cloud 校验 */
import { createRequire } from "node:module";
const require = createRequire(new URL("../packages/agent-daemon/package.json", import.meta.url));
const WebSocket = require("ws");

const WS_URL = process.env.SMOKE_WS_URL || "ws://127.0.0.1:19529";
let reqId = 1;
const pending = new Map();
const ws = new WebSocket(WS_URL);
ws.on("message", (raw) => {
  const d = JSON.parse(raw.toString());
  if (d.id && pending.has(d.id)) {
    const { resolve, reject } = pending.get(d.id);
    pending.delete(d.id);
    d.error ? reject(new Error(d.error.message)) : resolve(d.result);
  }
});
const call = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = reqId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    setTimeout(() => pending.has(id) && (pending.delete(id), reject(new Error("timeout " + method))), 10000);
  });
let passed = 0;
const ok = (name, cond) => { console.log(`${cond ? "✅" : "❌"} ${name}`); cond ? passed++ : (process.exitCode = 1); };

ws.on("open", async () => {
  try {
    const snap = await call("models.snapshot");
    const glm = snap.logicalModels.find((m) => m.id === "glm-flash");
    ok("出厂目录含 glm-flash（official + free + 简介）", Boolean(glm?.official && glm.priceTier === "free" && glm.description));
    ok("出厂目录含 kimi-k2 / qwen-coder", ["kimi-k2", "qwen-coder"].every((id) => snap.logicalModels.some((m) => m.id === id && m.official)));
    ok("旧内置条目升级为官方标记", snap.logicalModels.find((m) => m.id === "deepseek-coder")?.official === true);

    const officialEp = snap.endpoints.find((e) => e.endpointId === "ep-official-0");
    ok("official-models.json 通道注入并标记 official", Boolean(officialEp?.official));
    ok("env/ollama 通道标记 official", snap.endpoints.find((e) => e.endpointId === "ep-local-ollama")?.official === true);

    let delRejected = false;
    try { await call("models.deleteEndpoint", { endpointId: "ep-official-0" }); } catch (e) { delRejected = /官方/.test(e.message); }
    ok("官方通道删除被拒绝", delRejected);

    const toggled = await call("models.toggleEndpoint", { endpointId: "ep-official-0", enabled: false });
    ok("官方通道允许禁用", toggled.endpoints.find((e) => e.endpointId === "ep-official-0")?.enabled === false);
    await call("models.toggleEndpoint", { endpointId: "ep-official-0", enabled: true });

    let cloudRejected = false;
    try {
      await call("models.addEndpoint", { logicalModelId: "kimi-k2", providerType: "official-cloud", actualModelName: "kimi-k2", apiKey: "user-token" });
    } catch (e) { cloudRejected = /云网关/.test(e.message); }
    ok("official-cloud 缺 baseUrl 被拒绝", cloudRejected);

    const snap2 = await call("models.addEndpoint", {
      logicalModelId: "kimi-k2", providerType: "official-cloud",
      baseUrl: "https://gateway.example.com/v1", actualModelName: "kimi-k2-0905-preview", apiKey: "user-token-abc"
    });
    ok("official-cloud 通道（网关地址 + 用户 token）可添加", snap2.endpoints.some((e) => e.providerType === "official-cloud"));

    console.log(`\n通过 ${passed} 项断言`);
  } catch (e) {
    console.error("异常:", e);
    process.exitCode = 1;
  } finally {
    ws.close();
    process.exit(process.exitCode ?? 0);
  }
});
ws.on("error", (e) => { console.error("WS 失败:", e.message); process.exit(1); });