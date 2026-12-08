import fs from "node:fs";
import path from "node:path";
import { daemonConfig } from "./config.js";
import { daemonDb } from "./db/sqlite.js";
import { DaemonControlHub } from "./transport/ws-server.js";
import { CloudLink } from "./transport/cloud-link.js";

const pidFile = path.join(daemonConfig.homeDir, "daemon.pid");

function writePidFile() {
  try {
    fs.writeFileSync(pidFile, String(process.pid), "utf8");
  } catch {
    // pid 文件仅作诊断用途，写入失败不影响运行（端口绑定才是单实例的权威判据）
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

async function bootstrap() {
  // 上次进程非正常退出时遗留的挂起审批 / 运行中任务已无对应执行体，统一标记失效，
  // 避免客户端重连后看到永远无法被处理的“僵尸审批”。
  const expired = daemonDb.expireStaleApprovals();
  const interrupted = daemonDb.markRunningTasksInterrupted();
  if (expired > 0 || interrupted > 0) {
    console.log(`[Daemon] 启动清理: ${expired} 条遗留审批已过期, ${interrupted} 个遗留任务标记为中断`);
  }

  const hub = new DaemonControlHub();
  const started = await hub.ready;
  if (!started) {
    // 端口已被占用：已有 daemon 实例在运行，本进程静默退出（单实例保护）
    process.exit(0);
  }

  writePidFile();

  // 商业化云端链路：配置 CLOUD_RELAY_URL + CLOUD_DEVICE_TOKEN 后自动出站接入
  const cloudLink = new CloudLink();
  cloudLink.start();

  process.on("exit", cleanupPidFile);
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      cloudLink.stop();
      cleanupPidFile();
      process.exit(0);
    });
  }
}

bootstrap();