import "./stdio-log.js";
import fs from "node:fs";
import path from "node:path";
import { daemonConfig } from "./config.js";
import { recoverInterruptedTaskEvents } from "./system/startup-recovery.js";
import { modelPool } from "./model-pool/gateway.js";
import { DaemonControlHub } from "./transport/ws-server.js";
import { remoteManager } from "./system/remote.js";
import { historySync } from "./system/history-sync.js";
import { pluginRuntime } from "./plugin-runtime/manager.js";
import { providerRegistry } from "./model-provider-runtime/global.js";

const pidFile = path.join(daemonConfig.homeDir, "daemon.pid");
const lockFile = path.join(daemonConfig.homeDir, "engine.lock");
/** stdio 模式 = 桌面端持有的子进程（零端口）；否则为独立服务（WS + 端口单实例守卫） */
const transport = process.env.MYAGENT_TRANSPORT === "stdio" ? "stdio" : "ws";

function writePidFile() {
  try {
    fs.writeFileSync(pidFile, String(process.pid), "utf8");
  } catch {
    // pid 文件仅作诊断用途，写入失败不影响运行（端口绑定/引擎锁才是单实例的权威判据）
  }
}

function cleanupPidFile() {
  try {
    if (fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8").trim() === String(process.pid)) {
      fs.unlinkSync(pidFile);
    }
  } catch {
    // ignore
  }
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * 引擎单实例锁：stdio 模式没有端口做守卫，两个引擎同时写同一个 SQLite 会重复执行队列任务。
 * 锁文件记录 pid；pid 已死则视为残留锁并覆盖。
 */
function acquireEngineLock(): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lockFile, String(process.pid), { flag: "wx" });
      return true;
    } catch {
      let holder = 0;
      try {
        holder = Number(fs.readFileSync(lockFile, "utf8").trim());
      } catch {
        // 锁文件读不到（可能刚被删除）：重试一次
      }
      if (pidAlive(holder)) {
        console.error(`[Daemon] ENGINE_LOCKED 本机已有引擎在运行（pid ${holder}），本进程退出`);
        return false;
      }
      try {
        fs.unlinkSync(lockFile);
      } catch {
        // ignore
      }
    }
  }
  return false;
}

function releaseEngineLock() {
  try {
    if (fs.existsSync(lockFile) && fs.readFileSync(lockFile, "utf8").trim() === String(process.pid)) {
      fs.unlinkSync(lockFile);
    }
  } catch {
    // ignore
  }
}

async function bootstrap() {
  if (!acquireEngineLock()) {
    process.exit(1);
  }

  // 上次进程非正常退出时遗留的挂起审批 / 运行中任务已无对应执行体，统一标记失效，
  // 避免客户端重连后看到永远无法被处理的“僵尸审批”。
  const recovered = recoverInterruptedTaskEvents();
  if (recovered.expiredApprovals > 0 || recovered.interruptedTasks > 0) {
    console.log(`[Daemon] 启动清理: ${recovered.expiredApprovals} 条遗留审批已过期, ${recovered.interruptedTasks} 个遗留任务标记为中断`);
  }

  const hub = new DaemonControlHub(transport);
  // 远程操作：把 hub 交给远程管理器（设置页开关打开时它才会连中继）
  remoteManager.attachHub(hub);
  const started = await hub.ready;
  if (!started) {
    // 端口已被占用：已有 daemon 实例在运行，本进程静默退出（单实例保护）
    releaseEngineLock();
    process.exit(0);
  }

  writePidFile();

  if (transport === "stdio") {
    hub.attachStdio();
  }

  // 云账号已登录时，把云网关官方模型目录同步进模型池（平台 Key 不落本地）
  void modelPool.syncCloudModels();
  // 历史上行仅在 Daemon 主进程显式启动；登录态由 cloudSession 提供，未登录时零网络请求。
  historySync.start();

  process.on("exit", () => {
    cleanupPidFile();
    releaseEngineLock();
  });
  let shuttingDown = false;
  const gracefulShutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    cleanupPidFile();
    releaseEngineLock();
    // 先终止 MCP/Provider 子进程，再退出；设置硬上限避免清理异常拖住 Daemon。
    const forceExit = setTimeout(() => process.exit(0), 2500);
    forceExit.unref();
    void Promise.allSettled([pluginRuntime.shutdown(), providerRegistry.shutdown()]).then(() => {
      clearTimeout(forceExit);
      process.exit(0);
    });
  };
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, gracefulShutdown);
  }
  if (transport === "stdio") {
    // 宿主崩溃或被强杀时 stdin 会立刻 EOF：子进程自动退出并释放 engine.lock，避免残留僵尸进程
    process.stdin.on("end", gracefulShutdown);
    process.stdin.on("close", gracefulShutdown);
  }
}

bootstrap();
