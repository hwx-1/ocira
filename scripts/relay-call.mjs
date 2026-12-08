// 通用中继 RPC 调用器（联调/运维辅助）
// 用法: node scripts/relay-call.mjs <method> ['<paramsJSON>']
// 依赖 /tmp/myagent-ios-session.json 与 /tmp/myagent-ios-device.json（ios-e2e-setup 前置产物）
import { createRequire } from "node:module";
import fs from "node:fs";
const require = createRequire("/Users/hhhwenxin/XORE/my-agent-platform/apps/cloud-relay/package.json");
const WebSocket = require("ws");

const sessionFile = "/tmp/myagent-ios-session.json";
const session = JSON.parse(fs.readFileSync(sessionFile, "utf8"));
const device = JSON.parse(fs.readFileSync("/tmp/myagent-ios-device.json", "utf8"));
const method = process.argv[2];
const params = process.argv[3] ? JSON.parse(process.argv[3]) : {};
if (!method) { console.error("缺少 method"); process.exit(1); }

// accessToken 临期/过期 → 先用 refreshToken 静默续期（与 iOS 端同策略）
async function freshToken() {
  if (session.accessExpiresAt - Date.now() > 60000) return session.accessToken;
  const res = await fetch("http://127.0.0.1:9600/v1/auth/refresh", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ refreshToken: session.refreshToken })
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json.error?.message || "刷新失败");
  fs.writeFileSync(sessionFile, JSON.stringify(json));
  return json.accessToken;
}

const token = await freshToken();
const ws = new WebSocket(`ws://127.0.0.1:9600/v1/relay/client?token=${token}`);
ws.on("open", () => {
  ws.send(JSON.stringify({ kind: "rpc", deviceId: device.device.id, request: { jsonrpc: "2.0", id: "cli_1", method, params } }));
});
ws.on("message", (raw) => {
  const msg = JSON.parse(raw.toString());
  if (msg.kind === "rpc.response") {
    console.log(JSON.stringify(msg.response.result ?? msg.response.error, null, 2));
    process.exit(0);
  }
  if (msg.kind === "error") { console.error(msg); process.exit(1); }
});
setTimeout(() => { console.error("超时"); process.exit(1); }, 60000);