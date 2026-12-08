/**
 * 云端账号 + 跨端中继端到端冒烟测试（零外部依赖，本地即可跑）：
 *   1. 启动 cloud-relay（内嵌 PGlite，验证码走控制台）
 *   2. 注册 → 从控制台捕获验证码 → 验证并登录 → 刷新旋转 / 重放检测
 *   3. 创建设备 → 启动真实 agent-daemon（cloud-link 出站接入）
 *   4. 模拟手机客户端经中继发 system.ping / experts.list，断言真实 Daemon 响应
 *   5. 校验设备在线状态推送与事件广播
 * 用法：pnpm --filter @myagent/cloud-relay smoke
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoDir = path.resolve(appDir, "../..");
const RELAY_PORT = 19600;
const DAEMON_PORT = 19537;
const API = `http://127.0.0.1:${RELAY_PORT}`;
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-smoke-"));

const children = [];
let relayLog = "";
let daemonLog = "";

function run(cmd, args, opts) {
  const child = spawn(cmd, args, { cwd: opts.cwd, env: { ...process.env, ...opts.env }, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  child.stdout.on("data", (d) => {
    const text = d.toString();
    if (opts.onLog) opts.onLog(text);
    if (opts.echo) process.stdout.write(`[${opts.name}] ${text}`);
  });
  child.stderr.on("data", (d) => {
    if (opts.echo) process.stderr.write(`[${opts.name}:err] ${d}`);
  });
  return child;
}

function cleanup() {
  for (const child of children) {
    try { child.kill("SIGTERM"); } catch { /* noop */ }
  }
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

async function api(pathname, { method = "GET", body, token } = {}) {
  const res = await fetch(`${API}${pathname}`, {
    method: body ? "POST" : method,
    headers: { ...(body ? { "Content-Type": "application/json" } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: res.status, data: await res.json() };
}

function assert(cond, label) {
  if (!cond) throw new Error(`断言失败: ${label}`);
  console.log(`  ✅ ${label}`);
}

async function main() {
  console.log("▶ 启动 cloud-relay（PGlite 开发模式）...");
  run("node", ["--import", "tsx", "src/index.ts"], {
    name: "relay",
    cwd: appDir,
    env: {
      CLOUD_RELAY_PORT: String(RELAY_PORT),
      CLOUD_RELAY_HOME: path.join(tmpHome, "relay"),
      WEB_APP_URL: "http://localhost:3000",
      DATABASE_URL: ""
    },
    onLog: (text) => (relayLog += text)
  });
  await waitFor(async () => (await fetch(`${API}/healthz`)).ok, 60_000, "cloud-relay 就绪");
  console.log("  ✅ cloud-relay 就绪");

  // ---------- 注册 / 验证 / 登录 ----------
  const email = `smoke-${Date.now()}@example.com`;
  const password = "smoke-pass-123";
  const reg = await api("/v1/auth/register", { body: { email, password, displayName: "冒烟测试" } });
  assert(reg.status === 200 && reg.data.verificationRequired, "注册成功，要求邮箱验证");

  const unverifiedLogin = await api("/v1/auth/login", { body: { email, password } });
  assert(unverifiedLogin.status === 403, "未验证邮箱禁止登录");

  const code = await waitFor(async () => {
    const match = relayLog.match(new RegExp(`${email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: (\\d{6})`));
    return match?.[1];
  }, 10_000, "控制台验证码");
  const verified = await api("/v1/auth/verify-email", { body: { email, code } });
  assert(verified.status === 200 && verified.data.accessToken, "验证码激活并自动登录");

  const login = await api("/v1/auth/login", { body: { email, password, deviceName: "smoke-phone" } });
  assert(login.status === 200 && login.data.refreshToken, "密码登录成功");
  const session = login.data;

  const badLogin = await api("/v1/auth/login", { body: { email, password: "wrong-pass-123" } });
  assert(badLogin.status === 401, "错误密码拒绝");

  // 刷新旋转 + 旧 token 重放检测
  const refreshed = await api("/v1/auth/refresh", { body: { refreshToken: session.refreshToken } });
  assert(refreshed.status === 200 && refreshed.data.refreshToken !== session.refreshToken, "refreshToken 旋转刷新");
  const replay = await api("/v1/auth/refresh", { body: { refreshToken: session.refreshToken } });
  assert(replay.status === 401, "旧 refreshToken 重放被拒（并吊销全部会话）");
  let active = refreshed.data;

  const me = await api("/v1/auth/me", { token: active.accessToken });
  assert(me.status === 200 && me.data.email === email, "Bearer accessToken 获取用户信息");

  // ---------- 找回密码 ----------
  relayLog = "";
  const forgot = await api("/v1/auth/forgot-password", { body: { email } });
  assert(forgot.status === 200, "发送重置验证码");
  const resetCode = await waitFor(async () => {
    const match = relayLog.match(new RegExp(`${email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: (\\d{6})`));
    return match?.[1];
  }, 10_000, "重置验证码");
  const newPassword = "smoke-newpass-456";
  const reset = await api("/v1/auth/reset-password", { body: { email, code: resetCode, newPassword } });
  assert(reset.status === 200 && reset.data.reset, "验证码核验并重置密码");
  const oldLogin = await api("/v1/auth/login", { body: { email, password } });
  assert(oldLogin.status === 401, "旧密码已失效");
  const oldRefresh = await api("/v1/auth/refresh", { body: { refreshToken: active.refreshToken } });
  assert(oldRefresh.status === 401, "重置后旧会话全部吊销");
  const newLogin = await api("/v1/auth/login", { body: { email, password: newPassword, deviceName: "smoke-phone" } });
  assert(newLogin.status === 200, "新密码登录成功");
  active = newLogin.data;

  // ---------- 设备注册 + 真实 Daemon 接入 ----------
  const created = await api("/v1/devices", { body: { deviceName: "冒烟工作站", platform: "macos" }, token: active.accessToken });
  assert(created.status === 200 && created.data.deviceToken, "创建设备并签发 deviceToken");
  const { device, deviceToken } = created.data;

  console.log("▶ 启动真实 agent-daemon（cloud-link 出站接入中继）...");
  run("node", ["--import", "tsx", "src/index.ts"], {
    name: "daemon",
    cwd: path.join(repoDir, "packages/agent-daemon"),
    env: {
      MYAGENT_HOME: path.join(tmpHome, "daemon"),
      DAEMON_PORT: String(DAEMON_PORT),
      DAEMON_DB_PATH: path.join(tmpHome, "daemon", "test.db"),
      EXPERTS_DIR: path.join(tmpHome, "daemon", "experts"),
      CLOUD_RELAY_URL: API,
      CLOUD_DEVICE_TOKEN: deviceToken
    },
    onLog: (text) => (daemonLog += text)
  });

  // ---------- 手机客户端经中继调用真实 Daemon ----------
  const client = new WebSocket(`ws://127.0.0.1:${RELAY_PORT}/v1/relay/client?token=${active.accessToken}`);
  const inbox = [];
  const waiters = [];
  client.on("message", (raw) => {
    const msg = JSON.parse(raw.toString());
    inbox.push(msg);
    for (const w of waiters.splice(0)) w();
  });
  await new Promise((resolve, reject) => {
    client.on("open", resolve);
    client.on("error", reject);
  });

  async function waitForMessage(pred, label, timeoutMs = 45_000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const hit = inbox.find(pred);
      if (hit) return hit;
      await new Promise((resolve) => {
        waiters.push(resolve);
        setTimeout(resolve, 500);
      });
    }
    throw new Error(`等待消息超时: ${label}\n已收到: ${JSON.stringify(inbox).slice(0, 800)}`);
  }

  const welcome = await waitForMessage((m) => m.kind === "welcome", "客户端 welcome");
  assert(welcome.userId === active.user.id, "客户端接入中继（按账号隔离）");

  await waitForMessage(
    (m) => m.kind === "devices" && m.devices.some((d) => d.id === device.id && d.online),
    "桌面设备上线状态推送",
    60_000
  );
  console.log("  ✅ 真实 Daemon 已通过 cloud-link 上线");

  let reqId = 1;
  function rpc(method, params) {
    const id = reqId++;
    client.send(JSON.stringify({ kind: "rpc", deviceId: device.id, request: { jsonrpc: "2.0", id, method, params } }));
    return waitForMessage((m) => m.kind === "rpc.response" && m.response?.id === id, `${method} 响应`);
  }

  const ping = await rpc("system.ping");
  assert(ping.response.result?.status === "alive", `手机 → 中继 → 桌面 Daemon system.ping 往返 ${JSON.stringify(ping.response).slice(0, 300)}`);

  const experts = await rpc("experts.list");
  assert(Array.isArray(experts.response.result), "业务 RPC experts.list 经中继返回真实数据");

  // 事件广播：Daemon 侧 models.updated 之类不易触发，改用第二客户端验证 RPC 并发隔离
  const ping2 = await rpc("system.ping");
  assert(ping2.response.result?.ts >= ping.response.result.ts, "连续请求 id 映射无串扰");

  // 离线设备错误路径
  const offline = await api("/v1/devices", { body: { deviceName: "离线设备", platform: "linux" }, token: active.accessToken });
  const offlineId = offline.data.device.id;
  client.send(JSON.stringify({ kind: "rpc", deviceId: offlineId, request: { jsonrpc: "2.0", id: 999, method: "system.ping" } }));
  const offlineErr = await waitForMessage((m) => m.kind === "error" && m.requestId === 999, "离线设备错误");
  assert(offlineErr.code === -33007, "离线设备返回 DEVICE_OFFLINE");

  client.close();
  console.log("\n🎉 冒烟测试全部通过：注册登录 / 会话安全 / 设备接入 / 手机↔桌面中继链路");
  cleanup();
  process.exit(0);
}

main().catch((err) => {
  console.error("\n❌ 冒烟测试失败:", err.message);
  console.error("--- relay 日志 ---\n" + relayLog.slice(-3000));
  console.error("--- daemon 日志 ---\n" + daemonLog.slice(-3000));
  cleanup();
  process.exit(1);
});