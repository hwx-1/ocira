#!/usr/bin/env node
/**
 * macOS launchd 服务化管理脚本：把 Agent Daemon 注册为用户级 LaunchAgent，
 * 实现「登录即启动、崩溃自动拉起、关掉桌面端界面任务照跑」。
 *
 * 用法（在 packages/agent-daemon 下）：
 *   node scripts/service.mjs install [--bin /path/to/agent-daemon] [--port 9527] [--host 127.0.0.1]
 *   node scripts/service.mjs uninstall
 *   node scripts/service.mjs status
 *   node scripts/service.mjs start | stop | restart
 *
 * --bin 指向 Bun 编译的单文件 sidecar（发行模式）；
 * 不传则使用 node + dist/index.js（开发模式，需先 pnpm build）。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const LABEL = "com.myagent.daemon";
const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const homeDir = process.env.MYAGENT_HOME || path.join(os.homedir(), ".myagent");
const logsDir = path.join(homeDir, "logs");
const plistPath = path.join(os.homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
const guiDomain = `gui/${process.getuid()}`;

function argValue(flag, fallback) {
  const i = process.argv.indexOf(flag);
  return i !== -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function launchctl(args, { allowFail = false } = {}) {
  try {
    return execFileSync("launchctl", args, { encoding: "utf8" }).trim();
  } catch (err) {
    if (allowFail) return "";
    throw err;
  }
}

function xmlEscape(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function resolveProgram() {
  const bin = argValue("--bin", process.env.DAEMON_BIN);
  if (bin) {
    const abs = path.resolve(bin);
    if (!fs.existsSync(abs)) throw new Error(`--bin 指定的可执行文件不存在: ${abs}`);
    return { args: [abs], workingDir: homeDir };
  }
  // 开发模式：node + tsc 产物，工作目录设为包目录以沿用本地 experts/ 与 db
  const entry = path.join(pkgDir, "dist", "index.js");
  if (!fs.existsSync(entry)) {
    throw new Error("未找到 dist/index.js，请先在 packages/agent-daemon 下执行 pnpm build，或用 --bin 指定编译好的 sidecar");
  }
  return { args: [process.execPath, entry], workingDir: pkgDir };
}

function buildPlist() {
  const { args, workingDir } = resolveProgram();
  const port = argValue("--port", process.env.DAEMON_PORT || "9527");
  const host = argValue("--host", process.env.DAEMON_HOST || "127.0.0.1");
  const sandboxMode = argValue("--sandbox", process.env.SANDBOX_MODE || "workspace-write");

  const envEntries = {
    MYAGENT_HOME: homeDir,
    DAEMON_HOST: host,
    DAEMON_PORT: String(port),
    SANDBOX_MODE: sandboxMode,
    PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin"
  };
  const envXml = Object.entries(envEntries)
    .map(([k, v]) => `      <key>${xmlEscape(k)}</key>\n      <string>${xmlEscape(v)}</string>`)
    .join("\n");
  const argXml = args.map((a) => `    <string>${xmlEscape(a)}</string>`).join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${argXml}
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(workingDir)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${envXml}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>${xmlEscape(path.join(logsDir, "daemon.out.log"))}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(path.join(logsDir, "daemon.err.log"))}</string>
</dict>
</plist>
`;
}

function install() {
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(path.dirname(plistPath), { recursive: true });

  // 发行模式（--bin）下 cwd 不再是开发目录：把包内默认专家复制到 MYAGENT_HOME/experts
  const homeExperts = path.join(homeDir, "experts");
  const bundledExperts = path.join(pkgDir, "experts");
  if (!fs.existsSync(homeExperts) && fs.existsSync(bundledExperts)) {
    fs.cpSync(bundledExperts, homeExperts, { recursive: true });
    console.log(`已初始化专家目录: ${homeExperts}`);
  }

  const plist = buildPlist();
  fs.writeFileSync(plistPath, plist, "utf8");
  console.log(`已写入 LaunchAgent: ${plistPath}`);

  launchctl(["bootout", `${guiDomain}/${LABEL}`], { allowFail: true });
  launchctl(["bootstrap", guiDomain, plistPath]);
  console.log(`✅ 服务已注册并启动（登录自启 + 崩溃自动拉起）`);
  console.log(`   日志: ${logsDir}/daemon.out.log / daemon.err.log`);
  console.log(`   状态: node scripts/service.mjs status`);
}

function uninstall() {
  launchctl(["bootout", `${guiDomain}/${LABEL}`], { allowFail: true });
  if (fs.existsSync(plistPath)) fs.unlinkSync(plistPath);
  console.log("✅ 服务已停止并移除 LaunchAgent（数据与日志保留在 " + homeDir + "）");
}

function status() {
  const out = launchctl(["print", `${guiDomain}/${LABEL}`], { allowFail: true });
  if (!out) {
    console.log("○ 服务未注册（执行 install 安装）");
    return;
  }
  const pid = out.match(/pid = (\d+)/)?.[1];
  const state = out.match(/state = (\w+)/)?.[1];
  console.log(`● 服务已注册 | state: ${state || "unknown"}${pid ? ` | pid: ${pid}` : ""}`);
  console.log(`  日志: ${path.join(logsDir, "daemon.err.log")}`);
}

function start() {
  launchctl(["kickstart", `${guiDomain}/${LABEL}`]);
  console.log("✅ 已启动");
}

function stop() {
  // kill 当前进程；KeepAlive.SuccessfulExit=false 对 SIGTERM 正常退出(0)不会自动拉起
  launchctl(["kill", "SIGTERM", `${guiDomain}/${LABEL}`]);
  console.log("✅ 已发送停止信号");
}

const command = process.argv[2];
if (os.platform() !== "darwin") {
  console.error("本脚本仅支持 macOS（launchd）。Windows 请用计划任务/服务包装器注册 dist/index.js 或 sidecar 可执行文件。");
  process.exit(1);
}
switch (command) {
  case "install": install(); break;
  case "uninstall": uninstall(); break;
  case "status": status(); break;
  case "start": start(); break;
  case "stop": stop(); break;
  case "restart": stop(); setTimeout(start, 1500); break;
  default:
    console.log("用法: node scripts/service.mjs install|uninstall|status|start|stop|restart [--bin <path>] [--port <n>] [--host <ip>] [--sandbox <mode>]");
}