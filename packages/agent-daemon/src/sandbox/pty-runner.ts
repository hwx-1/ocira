import os from "node:os";
import type { ApprovalDecision } from "./approvals.js";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { tool } from "ai";
import { z } from "zod";
import { engineSettings } from "../system/settings.js";
import { fullAccessAutoApproval } from "./policy.js";
import { isGuardianInspectionCommand } from "./approval-reviewer.js";
import { isLinuxSandboxAvailable } from "./linux-sandbox.js";
import { detectSandboxDenial, type SandboxDenialCategory } from "./denial-detector.js";
import { SandboxNetworkProxy } from "./network-proxy.js";
import { resolveEffectiveNetworkMode } from "./protected-subpaths.js";
import { sameTerminalProfile, terminalIsolation, terminalIsolationUnavailableMessage } from "./terminal-isolation.js";
import { prepareTerminalLaunch, type TerminalLaunch } from "./terminal-launch.js";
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

function spawnWithPipes(
  file: string,
  args: string[],
  opts: { cwd: string; env: Record<string, string>; extraFd?: number }
): SpawnedProcess {
  const ownGroup = process.platform !== "win32";
  const stdio = typeof opts.extraFd === "number"
    ? (["ignore", "pipe", "pipe", opts.extraFd] as const)
    : (["ignore", "pipe", "pipe"] as const);
  const child = spawn(file, args, { cwd: opts.cwd, env: opts.env, detached: ownGroup, stdio: [...stdio] });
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

export { buildChildEnv } from "./terminal-launch.js";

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
  ): Promise<{
    exitCode: number;
    output: string;
    sandboxDenied?: boolean;
    denialCategory?: SandboxDenialCategory;
    sandboxBackend?: string;
    sandboxHint?: string;
  }> {
    return (async () => {
      if (abortSignal?.aborted) {
        return { exitCode: -1, output: "[Cancelled] 任务已取消，命令未执行" };
      }
      const { sandbox, approval } = engineSettings.get();
      const networkMode = resolveEffectiveNetworkMode(sandbox);
      const isolation = terminalIsolation(sandbox);
      if (requireGuardian && (isolation !== "linux" || sandbox.mode !== "workspace-write" || sandbox.allowNetwork ||
          approval.policy !== "by-risk" || approval.reviewer !== "codex-guardian" || !isGuardianInspectionCommand(command, workspaceRoot))) {
        return { exitCode: -1, output: "[Security] Guardian 终端授权或断网隔离已失效，命令未执行" };
      }

      // networkMode="restricted" 时启动本地托管域名过滤代理（支持 HTTP / HTTPS CONNECT + SSRF 防护）
      let managedProxy: SandboxNetworkProxy | null = null;
      let managedProxyPort: number | undefined;
      let managedProxyUrl: string | undefined;
      if (sandbox.mode !== "full-access" && networkMode === "restricted" && isolation !== "unavailable") {
        try {
          managedProxy = new SandboxNetworkProxy({
            allowedDomains: sandbox.allowedDomains ?? [],
            blockedDomains: sandbox.blockedDomains ?? []
          });
          const started = await managedProxy.start();
          managedProxyPort = started.port;
          managedProxyUrl = started.proxyUrl;
        } catch (error) {
          return { exitCode: -1, output: `[Security] 受限网络托管代理启动失败，命令未执行：${String(error)}` };
        }
      }

      let launch: TerminalLaunch;
      try {
        launch = prepareTerminalLaunch(
          isolation,
          sandbox,
          workspaceRoot,
          extraRoots,
          command,
          requireConfinement,
          undefined,
          managedProxyPort !== undefined ? { managedProxyPort, managedProxyUrl } : undefined
        );
      } catch (error) {
        await managedProxy?.stop();
        return { exitCode: -1, output: String(error instanceof Error ? error.message : error) };
      }

      return new Promise((resolve) => {
        let output = "";
        const { file: spawnFile, args: spawnArgs, env } = launch;
        // Scoped POSIX commands get their own process group; node-pty's default
        // kill only signals the shell and can leave its writer children alive.
        const ptyMod = launch.pipeOnly || typeof launch.extraFd === "number" || (scopedChild && process.platform !== "win32") ? null : loadPty();
        let ptyProcess: SpawnedProcess;
        try {
          ptyProcess = ptyMod
            ? ptyMod.spawn(spawnFile, spawnArgs, { name: "xterm-color", cols: 120, rows: 30, cwd: workspaceRoot, env })
            : spawnWithPipes(spawnFile, spawnArgs, { cwd: workspaceRoot, env, extraFd: launch.extraFd });
        } catch (error) {
          // Some macOS installs ship node-pty's spawn-helper without its executable bit.
          // Only this pre-launch error can safely retry. Keep the exact sandbox wrapper.
          if (ptyMod && process.platform === "darwin" && error instanceof Error && error.message === "posix_spawnp failed.") {
            try {
              ptyProcess = spawnWithPipes(spawnFile, spawnArgs, { cwd: workspaceRoot, env, extraFd: launch.extraFd });
            } catch (pipeError) {
              launch.cleanup();
              void managedProxy?.stop();
              resolve({ exitCode: -1, output: `[Error] 终端启动失败：${String(pipeError)}` });
              return;
            }
          } else {
            launch.cleanup();
            void managedProxy?.stop();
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
        const finish = (result: {
          exitCode: number;
          output: string;
          sandboxDenied?: boolean;
          denialCategory?: SandboxDenialCategory;
          sandboxBackend?: string;
          sandboxHint?: string;
        }) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          abortSignal?.removeEventListener("abort", onAbort);
          launch.cleanup();
          void managedProxy?.stop();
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
          const finalExit = termination ? -1 : exitCode;
          const backend = launch.backend ?? (
            isolation === "linux"
              ? "linux-bwrap"
              : isolation === "windows"
                ? "windows-restricted-token"
                : isolation === "seatbelt"
                  ? "seatbelt"
                  : "none"
          );
          const denial = termination
            ? { denied: false as const }
            : detectSandboxDenial({ exitCode: finalExit, output: trimmed, backend, mode: sandbox.mode, networkMode });
          const denialNotice = denial.denied
            ? `\n[SandboxDenied:${denial.category}] ${denial.reason}。${denial.hint}`
            : "";
          finish({
            exitCode: finalExit,
            output: trimmed + suffix + denialNotice,
            ...(denial.denied
              ? {
                  sandboxDenied: true,
                  denialCategory: denial.category,
                  sandboxBackend: backend,
                  sandboxHint: denial.hint
                }
              : {})
          });
        });
      });
    })();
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
        reason: z.string().optional().default("执行终端命令").describe("执行该命令的目的（可选）"),
        background: z.boolean().optional().describe("长命令请设为 true：后台运行，立即返回 jobId，不受前台超时限制"),
        timeoutSec: z.number().optional().describe("前台命令超时秒数，默认 60，最大 600；background=true 时忽略")
      }),
      execute: async ({ command, reason: rawReason, background, timeoutSec }) => {
        const reason = rawReason?.trim() || "执行终端命令";
        if (abortSignal?.aborted) {
          return { exitCode: -1, status: "cancelled", output: "任务已取消，命令未执行" };
        }
        if (background && !allowDetached) return { error: "子任务不能启动脱离当前执行的后台命令" };
        // 是否需要人工确认由审批策略（设置页「构成」）统一判定：只读白名单 / 免审前缀自动放行并留审计
        const settings = engineSettings.get();
        const isolation = terminalIsolation(settings.sandbox);
        if (isolation === "unavailable") {
          return { exitCode: -1, status: "rejected", output: terminalIsolationUnavailableMessage(settings.sandbox) };
        }
        const confined = isolation !== "unrestricted";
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
            output: decision.blockedByPolicy
              ? `[Security] ${decision.feedback ?? "当前权限策略拒绝执行此终端命令"}`
              : decision.feedback
              ? `用户拒绝执行此终端命令，并给出以下审阅意见：\n${decision.feedback}`
              : "用户拒绝执行此终端命令"
          };
        }
        // Cancellation may occur while a command is waiting for human approval.
        if (abortSignal?.aborted) {
          return { exitCode: -1, status: "cancelled", output: "任务已取消，命令未执行" };
        }
        const live = engineSettings.get();
        if (!sameTerminalProfile(settings.sandbox, live.sandbox) ||
            settings.approval.policy !== live.approval.policy && !decision.autoLocal ||
            decision.autoLocal && !fullAccessAutoApproval(live)) {
          return { exitCode: -1, status: "rejected", output: "[Security] 等待审批期间权限已变化，请在当前档位重新发起命令" };
        }
        if (decision.reviewedConfinedTerminal && (!guardianTerminal || background)) {
          return { exitCode: -1, status: "rejected", output: "[Security] Guardian 终端授权与此次请求不匹配" };
        }
        if (background) {
          if (!jobManager) return { error: "当前环境未启用后台 job 系统" };
          try {
            const { jobId, pid } = jobManager.start(workspaceRoot, taskId, command, extraRoots, confined);
            return { status: "running", jobId, pid, hint: isolation === "linux" || isolation === "windows"
              ? "用 job.status / job.output 查看进度；也可用 job.kill 请求停止。"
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
