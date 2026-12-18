import os from "node:os";
import type { ApprovalDecision } from "./approvals.js";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { tool } from "ai";
import { z } from "zod";
import { daemonConfig } from "../config.js";
import { engineSettings } from "../system/settings.js";
import { fullAccessAutoApproval } from "./policy.js";
import { isGuardianInspectionCommand } from "./approval-reviewer.js";
import { isSeatbeltAvailable, wrapWithSeatbelt } from "./seatbelt.js";
import { isLinuxSandboxAvailable, linuxSandboxEnv, wrapWithLinuxSandbox } from "./linux-sandbox.js";
import type { BackgroundJobManager } from "./background-jobs.js";

const nodeRequire = createRequire(import.meta.url);

/** runCommand 实际用到的最小进程接口，node-pty 与 child_process 回退都满足 */
interface SpawnedProcess {
  onData(cb: (data: string) => void): void;
  onExit(cb: (event: { exitCode: number }) => void): void;
  kill(): void;
}

// node-pty 是原生模块，在 Bun 单文件编译产物（/$bunfs/）中无法加载 pty.node，
// 顶层 import 会让整个 daemon 启动即崩溃。改为懒加载：
// 可用时走真 PTY；不可用时回退 child_process 管道（无 TTY，但命令执行、
// 输出捕获、Seatbelt 沙箱包装与审批策略均不受影响）。
let cachedPty: { spawn: typeof import("node-pty").spawn } | null | undefined;

function loadPty(): { spawn: typeof import("node-pty").spawn } | null {
  if (cachedPty !== undefined) return cachedPty;
  try {
    cachedPty = nodeRequire("node-pty");
  } catch {
    cachedPty = null;
    console.warn("[Sandbox] node-pty 不可用（如 Bun 单文件发行构建），终端命令回退到 child_process 管道模式");
  }
  return cachedPty ?? null;
}

function spawnWithPipes(file: string, args: string[], opts: { cwd: string; env: Record<string, string> }): SpawnedProcess {
  const ownGroup = process.platform !== "win32";
  const child = spawn(file, args, { cwd: opts.cwd, env: opts.env, detached: ownGroup });
  return {
    onData(cb) {
      child.stdout?.on("data", (d: Buffer) => cb(d.toString()));
      child.stderr?.on("data", (d: Buffer) => cb(d.toString()));
    },
    onExit(cb) {
      child.on("error", () => cb({ exitCode: -1 }));
      child.on("close", (code) => cb({ exitCode: code ?? -1 }));
    },
    kill() {
      if (ownGroup && child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); return; } catch { /* shell may already have exited */ }
      }
      child.kill("SIGKILL");
    }
  };
}

type StdoutBroadcaster = (taskId: string, chunk: string) => void;

type CommandApprovalRequester = (params: {
  taskId: string;
  riskLevel: "medium" | "high";
  actionType: "pty.execCommand";
  summary: string;
  payload: { command: string };
}, signal?: AbortSignal, shellConfined?: boolean, guardianTerminal?: boolean) => Promise<ApprovalDecision>;

/**
 * 传给子 shell 的环境变量白名单：
 * daemon 进程环境里持有模型 API Key 等敏感凭据，不能整体透传给任意命令。
 */
const ENV_WHITELIST = new Set([
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE",
  "TERM", "TMPDIR", "TZ", "PWD", "OLDPWD", "SHLVL", "_",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY",
  "http_proxy", "https_proxy", "no_proxy", "all_proxy",
  "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME",
  "npm_config_registry", "PNPM_HOME", "NVM_DIR", "VOLTA_HOME", "BUN_INSTALL"
]);

function buildChildEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string" && ENV_WHITELIST.has(key)) env[key] = value;
  }
  env.TERM = "xterm-color";
  return env;
}

export { buildChildEnv };

let sandboxFallbackWarned = false;

export class PtySandboxRunner {
  constructor(
    private broadcastStdout: StdoutBroadcaster,
    private requestApproval: CommandApprovalRequester
  ) {}

  public runCommand(
    workspaceRoot: string,
    taskId: string,
    command: string,
    timeoutMs = 60_000,
    abortSignal?: AbortSignal,
    extraRoots: string[] = [],
    scopedChild = false,
    requireConfinement = false,
    requireGuardian = false
  ): Promise<{ exitCode: number; output: string }> {
    return new Promise((resolve) => {
      if (abortSignal?.aborted) {
        resolve({ exitCode: -1, output: "[Cancelled] 任务已取消，命令未执行" });
        return;
      }
      const shell = os.platform() === "win32" ? "powershell.exe" : process.env.SHELL || "/bin/zsh";
      const shellArgs = os.platform() === "win32" ? ["-Command", command] : ["-lc", command];

      // OS 级沙箱：macOS Seatbelt 包装；其他平台回退到策略层（白名单 + 审批）
      // 档位每次执行都读设置：设置页切换后立即对后续命令生效
      const { sandbox, approval } = engineSettings.get();
      const linuxPreset = process.platform === "linux" && sandbox.mode === "workspace-write" && approval.policy === "workspace-auto";
      if (requireGuardian && (process.platform !== "linux" || sandbox.mode !== "workspace-write" || sandbox.allowNetwork ||
          approval.policy !== "by-risk" || approval.reviewer !== "codex-guardian" || !isGuardianInspectionCommand(command, workspaceRoot))) {
        resolve({ exitCode: -1, output: "[Security] Guardian 终端授权已失效，命令未执行" });
        return;
      }
      const useLinux = (linuxPreset || requireGuardian) && isLinuxSandboxAvailable(sandbox.allowNetwork);
      if (requireGuardian && !useLinux) {
        resolve({ exitCode: -1, output: "[Security] Guardian 所需的断网隔离不可用，命令未执行" });
        return;
      }
      if (requireConfinement && (sandbox.mode !== "workspace-write" || (!isSeatbeltAvailable() && !useLinux))) {
        resolve({ exitCode: -1, output: "[Security] 工作区终端隔离不可用或权限已变化，命令未执行" });
        return;
      }
      let sandboxed: ReturnType<typeof wrapWithSeatbelt>;
      try {
        sandboxed = useLinux ? wrapWithLinuxSandbox(command, {
          workspaceRoot, extraRoots, mode: "workspace-write", allowNetwork: sandbox.allowNetwork,
          protectedRoots: [daemonConfig.homeDir, daemonConfig.dbPath]
        }) : wrapWithSeatbelt(shell, shellArgs, {
          workspaceRoot, extraRoots, mode: sandbox.mode, allowNetwork: sandbox.allowNetwork
        });
      } catch (error) {
        resolve({ exitCode: -1, output: `[Security] 终端隔离配置失败，命令未执行：${String(error)}` });
        return;
      }
      if ((requireConfinement || linuxPreset) && !sandboxed) {
        resolve({ exitCode: -1, output: "[Security] 工作区终端隔离未启动，命令未执行" });
        return;
      }
      if (!sandboxed && sandbox.mode !== "full-access" && !isSeatbeltAvailable() && !sandboxFallbackWarned) {
        sandboxFallbackWarned = true;
        console.warn(`[Sandbox] 当前平台（${os.platform()}）暂不支持 OS 级沙箱，已回退到策略层审批防护`);
      }

      let output = "";
      const spawnFile = sandboxed ? sandboxed.file : shell;
      const spawnArgs = sandboxed ? sandboxed.args : shellArgs;
      // Scoped POSIX commands get their own process group; node-pty's default
      // kill only signals the shell and can leave its writer children alive.
      const env = useLinux ? linuxSandboxEnv() : buildChildEnv();
      const ptyMod = useLinux || scopedChild && process.platform !== "win32" ? null : loadPty();
      let ptyProcess: SpawnedProcess;
      try {
        ptyProcess = ptyMod
          ? ptyMod.spawn(spawnFile, spawnArgs, { name: "xterm-color", cols: 120, rows: 30, cwd: workspaceRoot, env })
          : spawnWithPipes(spawnFile, spawnArgs, { cwd: workspaceRoot, env });
      } catch (error) {
        // Some macOS installs ship node-pty's spawn-helper without its executable bit.
        // Only this pre-launch error can safely retry. Keep the exact sandbox wrapper.
        if (ptyMod && process.platform === "darwin" && error instanceof Error && error.message === "posix_spawnp failed.") {
          ptyProcess = spawnWithPipes(spawnFile, spawnArgs, { cwd: workspaceRoot, env });
        } else {
          sandboxed?.cleanup();
          resolve({ exitCode: -1, output: `[Error] 终端启动失败：${String(error)}` });
          return;
        }
      }

      let settled = false;
      let termination: "cancelled" | "timeout" | undefined;
      // Sending a kill is not an exit receipt. The caller keeps its write claim
      // until the process adapter confirms exit (or a spawn failure).
      const terminate = (reason: "cancelled" | "timeout") => {
        if (settled || termination) return;
        termination = reason;
        try { ptyProcess.kill(); } catch { /* continue waiting for exit */ }
      };
      const onAbort = () => terminate("cancelled");
      const finish = (result: { exitCode: number; output: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        abortSignal?.removeEventListener("abort", onAbort);
        sandboxed?.cleanup();
        resolve(result);
      };
      abortSignal?.addEventListener("abort", onAbort, { once: true });

      const timer = setTimeout(() => terminate("timeout"), timeoutMs);

      ptyProcess.onData((data) => {
        output += data;
        this.broadcastStdout(taskId, data);
      });

      ptyProcess.onExit(({ exitCode }) => {
        const limit = 24_000;
        const trimmed = output.length <= limit
          ? output
          : `${output.slice(0, 8_000)}\n…[输出过长，已省略中间 ${output.length - limit} 字符]…\n${output.slice(-16_000)}`;
        const suffix = termination === "cancelled" ? "\n[Cancelled] 任务已取消，命令已退出"
          : termination === "timeout" ? "\n[Timeout] 命令执行超时，进程已退出" : "";
        finish({ exitCode: termination ? -1 : exitCode, output: trimmed + suffix });
      });
    });
  }

  public createExecTool(
    workspaceRoot: string,
    taskId: string,
    jobManager?: BackgroundJobManager,
    abortSignal?: AbortSignal,
    extraRoots: string[] = [],
    allowDetached = true
  ) {
    return tool({
      description:
        "在项目目录下执行 Shell 终端命令（用于运行测试、构建、安装依赖或检查环境）。" +
        (allowDetached ? "长命令可传 background=true，返回 jobId 供 job.status / job.output / job.kill 使用。"
          : "子任务只允许前台命令；请用 timeoutSec 设置所需的超时时间。"),
      parameters: z.object({
        command: z.string().describe("要执行的完整 Shell 命令"),
        reason: z.string().describe("执行该命令的目的"),
        background: z.boolean().optional().describe("长命令请设为 true：后台运行，立即返回 jobId，不受前台超时限制"),
        timeoutSec: z.number().optional().describe("前台命令超时秒数，默认 60，最大 600；background=true 时忽略")
      }),
      execute: async ({ command, reason, background, timeoutSec }) => {
        if (abortSignal?.aborted) {
          return { exitCode: -1, status: "cancelled", output: "任务已取消，命令未执行" };
        }
        if (background && !allowDetached) return { error: "子任务不能启动脱离当前执行的后台命令" };
        // 是否需要人工确认由审批策略（设置页「构成」）统一判定：只读白名单 / 免审前缀自动放行并留审计
        const settings = engineSettings.get();
        const workspacePreset = settings.sandbox.mode === "workspace-write" && settings.approval.policy === "workspace-auto";
        const linuxConfined = workspacePreset && process.platform === "linux" && isLinuxSandboxAvailable(settings.sandbox.allowNetwork);
        if (workspacePreset && process.platform === "linux" && !linuxConfined) {
          return { exitCode: -1, status: "rejected", output: "[Security] Linux 工作区需要可用的 bubblewrap 隔离；没有执行命令。" };
        }
        const confined = workspacePreset && (linuxConfined || !background && isSeatbeltAvailable());
        const guardianTerminal = !background && allowDetached && process.platform === "linux" &&
          settings.sandbox.mode === "workspace-write" && !settings.sandbox.allowNetwork &&
          settings.approval.policy === "by-risk" && settings.approval.reviewer === "codex-guardian" &&
          extraRoots.length === 0 && isGuardianInspectionCommand(command, workspaceRoot) && isLinuxSandboxAvailable(false);
        const decision = await this.requestApproval({
          taskId,
          riskLevel: "high",
          actionType: "pty.execCommand",
          summary: `${background ? "后台执行" : "执行"}终端命令: ${command} (${reason})`,
          payload: { command }
        }, abortSignal, confined, guardianTerminal);
        if (!decision.approved) {
          return {
            exitCode: -1,
            status: "rejected",
            output: decision.feedback
              ? `用户拒绝执行此终端命令，并给出以下审阅意见：\n${decision.feedback}`
              : "用户拒绝执行此终端命令"
          };
        }
        // Cancellation may occur while a command is waiting for human approval.
        if (abortSignal?.aborted) {
          return { exitCode: -1, status: "cancelled", output: "任务已取消，命令未执行" };
        }
        const live = engineSettings.get();
        if (decision.autoLocal ? !fullAccessAutoApproval(live) :
            workspacePreset && (live.sandbox.mode !== "workspace-write" || live.approval.policy !== "workspace-auto" ||
              !confined && !decision.humanReviewed)) {
          return { exitCode: -1, status: "rejected", output: "[Security] 未获得当前权限档位所需的终端隔离或单次审批，命令未执行" };
        }
        if (decision.reviewedConfinedTerminal && (!guardianTerminal || background)) {
          return { exitCode: -1, status: "rejected", output: "[Security] Guardian 终端授权与此次请求不匹配" };
        }
        if (background) {
          if (!jobManager) return { error: "当前环境未启用后台 job 系统" };
          try {
            const { jobId, pid } = jobManager.start(workspaceRoot, taskId, command, extraRoots, linuxConfined);
            return { status: "running", jobId, pid, hint: linuxConfined
              ? "用 job.status / job.output 查看进度；关闭引擎会终止隔离作业，也可用 job.kill 停止。"
              : "使用 job.status / job.output 查询进度与输出；注意：后台 job 独立于任务生命周期，任务取消后仍继续运行，可用 job.kill 终止" };
          } catch {
            return { exitCode: -1, status: "rejected", output: "[Security] 无法在当前权限下启动后台作业，命令未执行" };
          }
        }
        const timeoutMs = Math.min(Math.max((timeoutSec ?? 60) * 1000, 1000), 600_000);
        const res = await this.runCommand(workspaceRoot, taskId, command, timeoutMs, abortSignal, extraRoots, !allowDetached, confined, decision.reviewedConfinedTerminal === true);
        return res;
      }
    });
  }
}
