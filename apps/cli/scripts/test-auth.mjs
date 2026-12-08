/**
 * CLI 客户端鉴权集成测试：
 * 在隔离 MYAGENT_HOME 与独立端口拉起 daemon，用真实 CliRpcClient 验证
 * 开放接入 -> 桌面端设密后 -32001 拦截 -> 密码登录 -> Token 文件持久化 -> 重连免密。
 *
 * 运行：node scripts/test-auth.mjs（需先构建 protocol-sdk / daemon / cli）
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { WebSocket } = require("ws");

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const daemonEntry = path.resolve(scriptDir, "../../../packages/agent-daemon/dist/index.js");
const home = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-cli-auth-test-"));
// 随机端口：避免与本机残留实例或其他测试冲突（单实例保护会让新进程静默退出）
const port = 21000 + Math.floor(Math.random() * 20000);
const url = `ws://127.0.0.1:${port}`;
const PASSWORD = "cli-test-password-123";

// auth-storage 在模块加载时读取 MYAGENT_HOME，必须先设置再导入 CLI 产物
process.env.MYAGENT_HOME = home;
const { CliRpcClient } = await import("../dist/rpc-client.js");

let passed = 0;
let failed = 0;
function check(name, cond, extra = "") {
  if (cond) {
    passed++;
    console.log(`  ✅ ${name}`);
  } else {
    failed++;
    console.error(`  ❌ ${name} ${extra}`);
  }
}

function waitFor(handlerSubscribe, predicate, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("等待事件超时")), timeoutMs);
    const unsub = handlerSubscribe((val) => {
      if (predicate(val)) {
        clearTimeout(timer);
        unsub?.();
        resolve(val);
      }
    });
  });
}

const daemonEnv = {
  ...process.env,
  MYAGENT_HOME: home,
  DAEMON_DB_PATH: path.join(home, "agent-daemon.db"),
  EXPERTS_DIR: path.join(home, "experts"),
  DAEMON_HOST: "127.0.0.1",
  DAEMON_PORT: String(port)
};
const daemon = spawn(process.execPath, [daemonEntry], { env: daemonEnv, stdio: ["ignore", "ignore", "pipe"] });
daemon.stderr.on("data", (d) => process.stderr.write(`[daemon:err] ${d}`));
let daemonExited = false;
daemon.once("exit", () => {
  daemonExited = true;
});

async function waitDaemonReady(retries = 50) {
  for (let i = 0; i < retries; i++) {
    if (daemonExited) throw new Error("daemon 进程提前退出（端口可能被占用或启动失败）");
    try {
      await new Promise((resolve, reject) => {
        const ws = new WebSocket(url);
        ws.once("open", () => {
          ws.close();
          resolve();
        });
        ws.once("error", reject);
      });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  throw new Error("daemon 启动超时");
}

function rawRpc(method, params = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.on("open", () => ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })));
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.id === 1) {
        ws.close();
        resolve(msg);
      }
    });
    ws.on("error", reject);
  });
}

try {
  console.log(`\n🧪 CLI 鉴权集成测试 | 隔离数据目录: ${home}\n`);
  await waitDaemonReady();

  console.log("— 阶段 1：未设密码，CLI 开放接入");
  const client = new CliRpcClient(url);
  const authOpen = waitFor((fn) => client.onAuthChange(fn), (required) => required === false);
  client.connect();
  await authOpen;
  check("开放接入无需登录", client.getAuthRequired() === false);
  const experts = await client.listExperts();
  check("业务方法可直接调用", Array.isArray(experts));

  console.log("— 阶段 2：桌面端设置密码后，CLI 调用被拦截并进入登录态");
  const setup = await rawRpc("auth.setup", { password: PASSWORD, deviceName: "模拟桌面端" });
  check("模拟桌面端 setup 成功", typeof setup.result?.token === "string");
  const authRequiredEvt = waitFor((fn) => client.onAuthChange(fn), (required) => required === true);
  const blocked = await client.listExperts().then(() => null).catch((e) => e);
  check("业务调用返回 -32001", blocked?.code === -32001, JSON.stringify(blocked));
  await authRequiredEvt;
  check("客户端自动切换为待登录状态", client.getAuthRequired() === true);

  console.log("— 阶段 3：密码登录 + Token 文件持久化");
  const authOkEvt = waitFor((fn) => client.onAuthChange(fn), (required) => required === false);
  await client.login(PASSWORD);
  await authOkEvt;
  check("登录后回到可用状态", client.getAuthRequired() === false);
  const experts2 = await client.listExperts();
  check("登录后业务放行", Array.isArray(experts2));
  const sessionFile = path.join(home, "cli-session.json");
  check("会话文件已落盘", fs.existsSync(sessionFile));
  const mode = fs.statSync(sessionFile).mode & 0o777;
  check("会话文件权限为 600", mode === 0o600, `实际 ${mode.toString(8)}`);

  console.log("— 阶段 4：新 CLI 实例重连，凭 Token 免密进入");
  const client2 = new CliRpcClient(url);
  const authOk2 = waitFor((fn) => client2.onAuthChange(fn), (required) => required === false);
  client2.connect();
  await authOk2;
  check("重连自动续验成功（无需再输密码）", client2.getAuthRequired() === false);
  const experts3 = await client2.listExperts();
  check("免密会话业务放行", Array.isArray(experts3));
} catch (err) {
  failed++;
  console.error("测试执行异常:", err);
} finally {
  daemon.kill("SIGTERM");
  fs.rmSync(home, { recursive: true, force: true });
}

console.log(`\n结果: ${passed} 通过 / ${failed} 失败\n`);
process.exit(failed > 0 ? 1 : 0);