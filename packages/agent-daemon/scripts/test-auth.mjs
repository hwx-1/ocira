/**
 * 鉴权链路端到端测试：
 * 在隔离的临时 MYAGENT_HOME 与独立端口上拉起 daemon，实测
 * 开放接入 -> 首次设置密码 -> 未登录拦截 -> 登录/验证/登出 -> 登录限流 全流程。
 *
 * 运行：node scripts/test-auth.mjs（需先 pnpm --filter @myagent/daemon build）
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
const entry = path.resolve(scriptDir, "../dist/index.js");
const home = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-auth-test-"));
// 随机端口：避免与本机残留实例或其他测试冲突（单实例保护会让新进程静默退出）
const port = 21000 + Math.floor(Math.random() * 20000);
const url = `ws://127.0.0.1:${port}`;
const PASSWORD = "test-password-123";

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

function connect() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

let nextId = 1;
function rpc(ws, method, params = {}) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", onMessage);
      reject(new Error(`${method} 超时`));
    }, 8000);
    function onMessage(raw) {
      const msg = JSON.parse(raw.toString());
      if (msg.id !== id) return;
      clearTimeout(timer);
      ws.off("message", onMessage);
      resolve(msg);
    }
    ws.on("message", onMessage);
    ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  });
}

const daemon = spawn(process.execPath, [entry], {
  env: {
    ...process.env,
    MYAGENT_HOME: home,
    DAEMON_DB_PATH: path.join(home, "agent-daemon.db"),
    EXPERTS_DIR: path.join(home, "experts"),
    DAEMON_HOST: "127.0.0.1",
    DAEMON_PORT: String(port)
  },
  stdio: ["ignore", "pipe", "pipe"]
});
daemon.stdout.on("data", (d) => process.stdout.write(`[daemon] ${d}`));
daemon.stderr.on("data", (d) => process.stderr.write(`[daemon:err] ${d}`));
let daemonExited = false;
daemon.once("exit", () => {
  daemonExited = true;
});

async function waitReady(retries = 50, exited = () => daemonExited) {
  for (let i = 0; i < retries; i++) {
    if (exited()) throw new Error("daemon 进程提前退出（端口可能被占用或启动失败）");
    try {
      const ws = await connect();
      return ws;
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  throw new Error("daemon 启动超时");
}

try {
  console.log(`\n🧪 鉴权端到端测试 | 隔离数据目录: ${home}\n`);
  const a = await waitReady();

  console.log("— 阶段 1：未设置密码（开放接入，兼容历史客户端）");
  const status0 = await rpc(a, "auth.status");
  check("auth.status 返回未初始化且开放接入", status0.result?.initialized === false && status0.result?.authenticated === true, JSON.stringify(status0));
  const openList = await rpc(a, "experts.list");
  check("未初始化时业务方法可直接调用", Array.isArray(openList.result), JSON.stringify(openList).slice(0, 120));

  console.log("— 阶段 2：首次设置访问密码（auth.setup）");
  const setup = await rpc(a, "auth.setup", { password: PASSWORD, deviceName: "测试端A" });
  check("setup 签发会话 Token", typeof setup.result?.token === "string" && setup.result.token.length >= 32, JSON.stringify(setup).slice(0, 120));
  check("会话有效期约 30 天", setup.result?.expiresAt > Date.now() + 29 * 24 * 3600_000);
  const dupSetup = await rpc(a, "auth.setup", { password: "another-password" });
  check("重复 setup 被拒绝 (-32002)", dupSetup.error?.code === -32002, JSON.stringify(dupSetup));
  const shortSetup = await rpc(a, "auth.login", { password: "x" });
  check("错误密码被拒绝 (-32003)", shortSetup.error?.code === -32003, JSON.stringify(shortSetup));

  console.log("— 阶段 3：新连接未登录被门禁拦截");
  const b = await connect();
  const statusB = await rpc(b, "auth.status");
  check("新连接状态为已初始化/未鉴权", statusB.result?.initialized === true && statusB.result?.authenticated === false, JSON.stringify(statusB));
  const blocked = await rpc(b, "experts.list");
  check("未登录调用业务方法返回 -32001", blocked.error?.code === -32001, JSON.stringify(blocked));
  const ping = await rpc(b, "system.ping");
  check("system.ping 无需登录", ping.result?.status === "alive" && ping.result?.auth?.initialized === true, JSON.stringify(ping).slice(0, 160));

  console.log("— 阶段 4：登录 / Token 验证 / 业务放行");
  const login = await rpc(b, "auth.login", { password: PASSWORD, deviceName: "测试端B" });
  check("正确密码登录成功", typeof login.result?.token === "string", JSON.stringify(login).slice(0, 120));
  const afterLogin = await rpc(b, "experts.list");
  check("登录后业务方法放行", Array.isArray(afterLogin.result), JSON.stringify(afterLogin).slice(0, 120));
  const verify = await rpc(b, "auth.verify", { token: login.result.token });
  check("auth.verify 校验 Token 有效", verify.result?.valid === true, JSON.stringify(verify));
  const verifyBad = await rpc(b, "auth.verify", { token: "f".repeat(64) });
  check("伪造 Token 校验失败", verifyBad.result?.valid === false, JSON.stringify(verifyBad));

  console.log("— 阶段 5：登出后立即失效");
  const logout = await rpc(b, "auth.logout", { token: login.result.token });
  check("logout 撤销会话", logout.result?.revoked === true, JSON.stringify(logout));
  const verifyAfter = await rpc(b, "auth.verify", { token: login.result.token });
  check("已登出 Token 校验失败", verifyAfter.result?.valid === false, JSON.stringify(verifyAfter));
  const blockedAfter = await rpc(b, "experts.list");
  check("登出后连接回到未鉴权状态", blockedAfter.error?.code === -32001, JSON.stringify(blockedAfter));

  console.log("— 阶段 6：连续失败触发登录限流");
  const c = await connect();
  let lastErr;
  for (let i = 0; i < 6; i++) {
    lastErr = await rpc(c, "auth.login", { password: "wrong-password-" + i });
  }
  check("第 6 次失败触发限流 (-32005)", lastErr.error?.code === -32005, JSON.stringify(lastErr));

  console.log("— 阶段 7：重启后凭证与会话持久化（SQLite）");
  const tokenA = setup.result.token;
  daemon.kill("SIGTERM");
  await new Promise((r) => daemon.once("exit", r));
  const daemon2 = spawn(process.execPath, [entry], { env: { ...process.env, MYAGENT_HOME: home, DAEMON_DB_PATH: path.join(home, "agent-daemon.db"), EXPERTS_DIR: path.join(home, "experts"), DAEMON_HOST: "127.0.0.1", DAEMON_PORT: String(port) }, stdio: ["ignore", "ignore", "pipe"] });
  daemon2.stderr.on("data", (d) => process.stderr.write(`[daemon2:err] ${d}`));
  let daemon2Exited = false;
  daemon2.once("exit", () => {
    daemon2Exited = true;
  });
  try {
    const d = await waitReady(50, () => daemon2Exited);
    const reVerify = await rpc(d, "auth.verify", { token: tokenA });
    check("重启后旧 Token 仍可验证（30 天免密）", reVerify.result?.valid === true, JSON.stringify(reVerify));
    const reList = await rpc(d, "experts.list");
    check("verify 通过后业务放行", Array.isArray(reList.result), JSON.stringify(reList).slice(0, 120));
    d.close();
  } finally {
    daemon2.kill("SIGTERM");
  }

  a.close();
  b.close();
  c.close();
} catch (err) {
  failed++;
  console.error("测试执行异常:", err);
} finally {
  daemon.kill("SIGTERM");
  fs.rmSync(home, { recursive: true, force: true });
}

console.log(`\n结果: ${passed} 通过 / ${failed} 失败\n`);
process.exit(failed > 0 ? 1 : 0);