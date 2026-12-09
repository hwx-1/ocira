/**
 * 云端账号端到端冒烟测试（零外部依赖，本地即可跑）：
 *   1. 启动 cloud-relay（内嵌 PGlite，验证码走控制台）
 *   2. 注册 → 从控制台捕获验证码 → 验证并登录 → 刷新旋转 / 重放检测
 *   3. 邮箱验证码免密登录（主入口）
 *   4. 找回密码 → 重置 → 旧密码与旧会话全部失效
 *   5. 一个账号通三端：accessToken 直连云网关目录，无需任何设备接入
 * 用法：pnpm --filter @myagent/cloud-relay smoke
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RELAY_PORT = 19600;
const API = `http://127.0.0.1:${RELAY_PORT}`;
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-smoke-"));

const children = [];
let relayLog = "";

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

/** 从 relay 控制台抓取最新验证码（开发模式发信降级为打印） */
function captureCode(email) {
  return waitFor(async () => {
    const match = relayLog.match(new RegExp(`${email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}: (\\d{6})`));
    return match?.[1];
  }, 10_000, "控制台验证码");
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

  const code = await captureCode(email);
  const verified = await api("/v1/auth/verify-email", { body: { email, code } });
  assert(verified.status === 200 && verified.data.accessToken, "验证码激活并自动登录");

  const login = await api("/v1/auth/login", { body: { email, password, deviceName: "smoke-web" } });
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

  // ---------- 邮箱验证码免密登录（主入口，未注册邮箱自动建号） ----------
  const codeEmail = `smoke-code-${Date.now()}@example.com`;
  relayLog = "";
  const sent = await api("/v1/auth/email-code/send", { body: { email: codeEmail } });
  assert(sent.status === 200 && sent.data.sent, "发送登录验证码");
  const loginCode = await captureCode(codeEmail);
  const codeLogin = await api("/v1/auth/email-code/login", { body: { email: codeEmail, code: loginCode, deviceName: "smoke-phone" } });
  assert(codeLogin.status === 200 && codeLogin.data.user.email === codeEmail, "验证码免密登录（自动注册）");
  const reused = await api("/v1/auth/email-code/login", { body: { email: codeEmail, code: loginCode } });
  assert(reused.status === 400, "验证码单次消费，重复使用被拒");

  // ---------- 找回密码 ----------
  relayLog = "";
  const forgot = await api("/v1/auth/forgot-password", { body: { email } });
  assert(forgot.status === 200, "发送重置验证码");
  const resetCode = await captureCode(email);
  const newPassword = "smoke-newpass-456";
  const reset = await api("/v1/auth/reset-password", { body: { email, code: resetCode, newPassword } });
  assert(reset.status === 200 && reset.data.reset, "验证码核验并重置密码");
  const oldLogin = await api("/v1/auth/login", { body: { email, password } });
  assert(oldLogin.status === 401, "旧密码已失效");
  const oldRefresh = await api("/v1/auth/refresh", { body: { refreshToken: active.refreshToken } });
  assert(oldRefresh.status === 401, "重置后旧会话全部吊销");
  const newLogin = await api("/v1/auth/login", { body: { email, password: newPassword, deviceName: "smoke-web" } });
  assert(newLogin.status === 200, "新密码登录成功");
  active = newLogin.data;

  // ---------- 一个账号通三端：无需设备接入即可用云网关 ----------
  const noAuth = await api("/v1/ai/models");
  assert(noAuth.status === 401, "云网关无凭证拒绝");
  const models = await api("/v1/ai/models", { token: active.accessToken });
  assert(models.status === 200 && Array.isArray(models.data.data), "accessToken 直连云网关模型目录（未配置供给时为空列表）");

  const badToken = await api("/v1/ai/models", { token: "not-a-real-token" });
  assert(badToken.status === 401, "伪造 token 被拒");

  console.log("\n🎉 冒烟测试全部通过：注册登录 / 会话安全 / 验证码免密登录 / 找回密码 / 云网关账号直连");
  cleanup();
  process.exit(0);
}

main().catch((err) => {
  console.error("\n❌ 冒烟测试失败:", err.message);
  console.error("--- relay 日志 ---\n" + relayLog.slice(-3000));
  cleanup();
  process.exit(1);
});
