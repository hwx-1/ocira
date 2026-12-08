// iOS 联调辅助：经云端中继扫描并导入本机 CLI Agent 到模型池
// 用法: node scripts/ios-e2e-setup.mjs
import { createRequire } from "node:module";
import fs from "node:fs";
const require = createRequire("/Users/hhhwenxin/XORE/my-agent-platform/apps/cloud-relay/package.json");
const WebSocket = require("ws");

const sessionFile = "/tmp/myagent-ios-session.json";
const session = JSON.parse(fs.readFileSync(sessionFile, "utf8"));
const device = JSON.parse(fs.readFileSync("/tmp/myagent-ios-device.json", "utf8"));
const deviceId = device.device.id;

// accessToken 临期/过期 → 先静默续期
if (session.accessExpiresAt - Date.now() <= 60000) {
  const res = await fetch("http://127.0.0.1:9600/v1/auth/refresh", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ refreshToken: session.refreshToken })
  });
  const json = await res.json();
  if (!res.ok) { console.error("会话刷新失败:", json.error?.message); process.exit(1); }
  fs.writeFileSync(sessionFile, JSON.stringify(json));
  session.accessToken = json.accessToken;
}

const ws = new WebSocket(`ws://127.0.0.1:9600/v1/relay/client?token=${session.accessToken}`);
let nextId = 1;
const pending = new Map();

function call(method, params = {}) {
  const id = `setup_${nextId++}`;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ kind: "rpc", deviceId, request: { jsonrpc: "2.0", id, method, params } }));
    setTimeout(() => {
      if (pending.has(id)) { pending.delete(id); reject(new Error(`${method} 超时`)); }
    }, 60000);
  });
}

ws.on("message", (raw) => {
  const msg = JSON.parse(raw.toString());
  if (msg.kind === "rpc.response") {
    const res = msg.response;
    const p = pending.get(String(res.id));
    if (!p) return;
    pending.delete(String(res.id));
    if (res.error) p.reject(new Error(res.error.message));
    else p.resolve(res.result);
  }
});

ws.on("open", async () => {
  try {
    const scan = await call("local.scanAgents");
    const importable = scan.agents.filter((a) => a.importable && a.installed);
    console.log("可导入代理:", importable.map((a) => `${a.kind} @ ${a.binPath}`).join("\n"));
    // 优先 codex，其次 claude-code
    const pick = importable.find((a) => a.kind === "codex") || importable.find((a) => a.kind === "claude-code");
    if (!pick) { console.error("没有可导入的本机 CLI Agent"); process.exit(1); }
    const snap = await call("local.importAgent", { kind: pick.kind, binPath: pick.binPath });
    console.log("已导入:", pick.kind, "| 逻辑模型:", snap.logicalModels.map((m) => m.id).join(","));
    const ping = await call("system.ping");
    console.log("system.ping:", ping.status, ping.mode);
    process.exit(0);
  } catch (err) {
    console.error("失败:", err.message);
    process.exit(1);
  }
});