#!/usr/bin/env node
/**
 * Windows 服务化脚本：用「计划任务（schtasks）」把 Agent Daemon 注册为登录自启任务。
 * 无需管理员权限（当前用户级任务），卸载即删除任务，数据保留。
 *
 * 用法（在 packages/agent-daemon 下，Windows 上执行）：
 *   node scripts/service-win.mjs install [--bin C:\path\to\agent-daemon.exe] [--port 9527] [--host 127.0.0.1]
 *   node scripts/service-win.mjs uninstall | status | start | stop
 *
 * --bin 指向 Bun 编译的单文件 sidecar（发行模式）；不传则用 node + dist\index.js（需先 pnpm build）。
 * 环境变量通过 MYAGENT_HOME 下生成的 daemon-launcher.cmd 注入。
 *
 * 注意：本脚本在 macOS 上开发，Windows 实机验证待做；schtasks 参数按官方文档编写。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TASK_NAME = "MyAgentDaemon";
const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const homeDir = process.env.MYAGENT_HOME || path.join(os.homedir(), ".myagent");
const logsDir = path.join(homeDir, "logs");
const launcherPath = path.join(homeDir, "daemon-launcher.cmd");
const stopFlagPath = path.join(homeDir, "daemon.stop");

function argValue(flag, fallback) {
  const i = process.argv.indexOf(flag);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function schtasks(args, { allowFail = false } = {}) {
  try {
    return execFileSync("schtasks", args, { encoding: "utf8" }).trim();
  } catch (err) {
    if (allowFail) return "";
    throw err;
  }
}

function resolveProgram() {
  const bin = argValue("--bin", process.env.DAEMON_BIN);
  if (bin) {
    const abs = path.resolve(bin);
    if (!fs.existsSync(abs)) throw new Error(`--bin 指定的可执行文件不存在: ${abs}`);
    return { exe: abs, args: [], workingDir: homeDir };
  }
  const entry = path.join(pkgDir, "dist", "index.js");
  if (!fs.existsSync(entry)) {
    throw new Error("未找到 dist/index.js，请先执行 pnpm build，或用 --bin 指定编译好的 sidecar");
  }
  return { exe: process.execPath, args: [entry], workingDir: pkgDir };
}

function buildLauncher() {
  const { exe, args, workingDir } = resolveProgram();
  const port = argValue("--port", process.env.DAEMON_PORT || "9527");
  const host = argValue("--host", process.env.DAEMON_HOST || "127.0.0.1");
  const sandboxMode = argValue("--sandbox", process.env.SANDBOX_MODE || "workspace-write");
  const cmdLine = [`"${exe}"`, ...args.map((a) => `"${a}"`)].join(" ");

  // 循环重启：进程退出码非 0（崩溃）时 10 秒后拉起；正常退出(0)或存在停止标志则结束
  return [
    "@echo off",
    `set "MYAGENT_HOME=${homeDir}"`,
    `set "DAEMON_HOST=${host}"`,
    `set "DAEMON_PORT=${port}"`,
    `set "SANDBOX_MODE=${sandboxMode}"`,
    `cd /d "${workingDir}"`,
    `if exist "${stopFlagPath}" del "${stopFlagPath}"`,
    ":loop",
    `${cmdLine} >> "${path.join(logsDir, "daemon.out.log")}" 2>> "${path.join(logsDir, "daemon.err.log")}"`,
    "if %ERRORLEVEL%==0 goto end",
    `if exist "${stopFlagPath}" goto end`,
    "timeout /t 10 /nobreak >nul",
    "goto loop",
    ":end",
    ""
  ].join("\r\n");
}

function install() {
  fs.mkdirSync(logsDir, { recursive: true });

  const homeExperts = path.join(homeDir, "experts");
  const bundledExperts = path.join(pkgDir, "experts");
  if (!fs.existsSync(homeExperts) && fs.existsSync(bundledExperts)) {
    fs.cpSync(bundledExperts, homeExperts, { recursive: true });
    console.log(`已初始化专家目录: ${homeExperts}`);
  }

  fs.writeFileSync(launcherPath, buildLauncher(), "utf8");
  console.log(`已生成启动器: ${launcherPath}`);

  schtasks(["/Create", "/TN", TASK_NAME, "/TR", `"${launcherPath}"`, "/SC", "ONLOGON", "/F"]);
  schtasks(["/Run", "/TN", TASK_NAME]);
  console.log("✅ 计划任务已注册并启动（登录自启 + 崩溃循环拉起）");
  console.log(`   日志: ${logsDir}\\daemon.out.log / daemon.err.log`);
}

function uninstall() {
  schtasks(["/End", "/TN", TASK_NAME], { allowFail: true });
  schtasks(["/Delete", "/TN", TASK_NAME, "/F"], { allowFail: true });
  console.log(`✅ 计划任务已停止并删除（数据与日志保留在 ${homeDir}）`);
}

function status() {
  const out = schtasks(["/Query", "/TN", TASK_NAME, "/V", "/FO", "LIST"], { allowFail: true });
  console.log(out || "○ 任务未注册（执行 install 安装）");
}

function start() {
  schtasks(["/Run", "/TN", TASK_NAME]);
  console.log("✅ 已启动");
}

function stop() {
  // 写停止标志让 launcher 循环退出，再按 pid 文件结束 daemon 进程
  fs.writeFileSync(stopFlagPath, "stop", "utf8");
  const pidFile = path.join(homeDir, "daemon.pid");
  if (fs.existsSync(pidFile)) {
    const pid = fs.readFileSync(pidFile, "utf8").trim();
    if (/^\d+$/.test(pid)) {
      try { execFileSync("taskkill", ["/PID", pid, "/T"], { stdio: "ignore" }); } catch { /* 已退出 */ }
    }
  }
  schtasks(["/End", "/TN", TASK_NAME], { allowFail: true });
  console.log("✅ 已停止（start 可重新启动）");
}

const command = process.argv[2];
if (os.platform() !== "win32") {
  console.error("本脚本仅支持 Windows。macOS 请使用 scripts/service.mjs（launchd）。");
  process.exit(1);
}
switch (command) {
  case "install": install(); break;
  case "uninstall": uninstall(); break;
  case "status": status(); break;
  case "start": start(); break;
  case "stop": stop(); break;
  default:
    console.log("用法: node scripts/service-win.mjs install|uninstall|status|start|stop [--bin <path>] [--port <n>] [--host <ip>] [--sandbox <mode>]");
}