import "./stdio-log.js";
import fs from "node:fs";
import path from "node:path";
import { configureMacGitPath } from "./git/macos-path.js";
import { engineLockState } from "./system/engine-lock-state.js";
import { setStartupTracing, startupPhase, startupStep, StartupFailure, type StartupStage } from "./system/startup-diagnostic.js";

let pidFile: string;
let lockFile: string;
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

/** Stdio uses a per-profile process lock; never signal an unowned process. */
function acquireEngineLock(): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lockFile, String(process.pid), { flag: "wx" });
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        console.error(`[Daemon] ENGINE_LOCK_UNAVAILABLE 无法创建引擎锁（${code ?? "unknown"}）`);
        return false;
      }
      try {
        const before = fs.lstatSync(lockFile);
        const raw = before.isFile() && before.size <= 64 ? fs.readFileSync(lockFile, "utf8") : "";
        if (engineLockState(raw) !== "stale") {
          console.error("[Daemon] ENGINE_LOCKED 数据目录已被占用或无法安全确认锁归属");
          return false;
        }
        const current = fs.lstatSync(lockFile);
        if (before.ino !== current.ino || before.dev !== current.dev || before.mtimeMs !== current.mtimeMs ||
            fs.readFileSync(lockFile, "utf8") !== raw) continue;
        fs.unlinkSync(lockFile);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") continue;
        console.error(`[Daemon] ENGINE_LOCK_UNAVAILABLE 无法核验引擎锁（${code ?? "unknown"}）`);
        return false;
      }
    }
  }
  console.error("[Daemon] ENGINE_LOCKED 数据目录当前不可用");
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

async function load<T>(stage: StartupStage, start: () => Promise<T>) {
  const phase = startupPhase(stage, stage === "startup.database" ? "sqlite" : "daemon");
  try {
    const loaded = await start();
    phase.ok();
    return loaded;
  } catch (error) {
    throw phase.fail(error);
  }
}

async function bootstrap() {
  setStartupTracing(true);
  configureMacGitPath();
  const { daemonConfig } = await load("startup.config", () => import("./config.js"));
  pidFile = path.join(daemonConfig.homeDir, "daemon.pid");
  lockFile = path.join(daemonConfig.homeDir, "engine.lock");
  if (!acquireEngineLock()) process.exit(1);
  process.on("exit", () => {
    cleanupPidFile();
    releaseEngineLock();
  });

  // The SQLite singleton runs migrations during module evaluation. Never
  // evaluate it (including via transitive runtime imports) before taking the
  // lock. Capture early failures without printing SQLite or command details.
  await load("startup.database", () => import("./db/sqlite.js"));
  const { recoverInterruptedTaskEvents, DaemonControlHub, modelPool, remoteManager, historySync, pluginRuntime, providerRegistry, distributedQueueWorker }
    = await load("startup.runtime", () => import("./startup-runtime.js"));

  // 上次进程非正常退出时遗留的挂起审批 / 运行中任务已无对应执行体，统一标记失效，
  // 避免客户端重连后看到永远无法被处理的“僵尸审批”。
  const recovered = startupStep("startup.recovery", "daemon", recoverInterruptedTaskEvents);
  if (recovered.expiredApprovals > 0 || recovered.interruptedTasks > 0) {
    console.log(`[Daemon] 启动清理: ${recovered.expiredApprovals} 条遗留审批已过期, ${recovered.interruptedTasks} 个遗留任务标记为中断`);
  }

  await load("startup.ready", async () => {
    const hub = new DaemonControlHub(transport);
    remoteManager.attachHub(hub);
    if (!(await hub.ready)) process.exit(0);
    writePidFile();
    if (transport === "stdio") hub.attachStdio();
  });
  setStartupTracing(false);

  // 云账号已登录时，把云网关官方模型目录同步进模型池（平台 Key 不落本地）
  void modelPool.syncCloudModels();
  // Restore only in the local desktop engine. Never hold up the startup handshake.
  if (transport === "stdio") void modelPool.platform.restore();
  // 历史上行仅在 Daemon 主进程显式启动；登录态由 cloudSession 提供，未登录时零网络请求。
  historySync.start();

  let shuttingDown = false;
  const gracefulShutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    cleanupPidFile();
    releaseEngineLock();
    // 先终止 MCP/Provider 子进程，再退出；设置硬上限避免清理异常拖住 Daemon。
    const forceExit = setTimeout(() => process.exit(0), 2500);
    forceExit.unref();
    void Promise.allSettled([
      distributedQueueWorker.releaseAllOnShutdown(),
      pluginRuntime.shutdown(),
      providerRegistry.shutdown()
    ]).then(() => {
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

bootstrap().catch((error: unknown) => {
  // The parent uses reserved pre-handshake exit codes as a fallback even if
  // its last stderr frame is lost. Never forward a command, stack or path.
  if (error instanceof StartupFailure && error.diagnostic.stage.startsWith("backup.")) process.exit(73);
  if (!(error instanceof StartupFailure)) startupPhase("startup.runtime", "daemon").fail(error);
  process.exit(78);
});
